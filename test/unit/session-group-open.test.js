/**
 * Unit test: THE `Open` ACTION — which child's browser is shown, and what is (not) changed by showing it.
 *
 * WHAT IS REAL: the application, SQLite (migrations 1–21), the session manager, the group rows and the persisted
 * winner. WHAT IS A SEAM: the browser — `session.reveal()` is stubbed for the manager's contract, and the session's
 * own guards are exercised with a fake runtime in section [5] (the REAL browser handoff is covered by
 * `test/integration/browser-reveal-live.test.js`, which launches Chrome).
 *
 * The rules pinned here are the ones a caller could otherwise get wrong: the child is resolved from the PARENT's own
 * children, only an explicit successful completion qualifies (never STOP, never OPEN, never an error), several
 * historical completions resolve to the EARLIEST one deterministically, and the operation changes no state, progress,
 * proxy or completion record.
 *
 * Run with: node test/unit/session-group-open.test.js
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const scratch = mkdtempSync(join(tmpdir(), 'ify-group-open-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'group-open.db');

const store = await import('../../src/session/store.js');
const db = await import('../../src/sqlite/index.js');
const { createApplication } = await import('../../src/app.js');
const { createLocalServer } = await import('../../src/server.js');
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');

const app = createApplication({ sessionRecoveryMs: 0, serverApi: authorizedApi() });
await authorize(app, { profileId: null });

const listener = createLocalServer({ app, port: 0 }).listen(0, '127.0.0.1');
await new Promise((resolve) => listener.once('listening', resolve));
const base = `http://127.0.0.1:${listener.address().port}`;

const call = async (method, path, body = undefined) => {
  const answer = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: answer.status, body: await answer.json().catch(() => null) };
};

/** The progress a payload sends at the end of a whole workflow. */
const COMPLETE = {
  status: 'success',
  message: 'OTP',
  current: 3,
  total: 3,
  outcome: 'success',
  steps: [
    { name: 'AUTH', status: 'success' },
    { name: 'BOOK', status: 'success' },
    { name: 'OTP', status: 'success' }
  ]
};

/** Marks a child as RUNNING, as the manager reads it (its `status()` is the snapshot everything derives from). */
const asRunning = (session) => {
  const real = session.status.bind(session);
  session.status = () => ({ ...real(), state: 'OPEN', open: true });
  return () => {
    session.status = real;
  };
};

/** A reveal stub that records the call and answers as the real one does. */
const stubReveal = (session, answer = null) => {
  const calls = [];
  session.reveal = async () => {
    calls.push({ at: Date.now() });
    if (typeof answer === 'function') return answer();
    return (
      answer ?? {
        ok: true,
        sessionId: session.id,
        visibility: 'headful',
        headless: false,
        alreadyVisible: false,
        handoff: true,
        url: null,
        completed: session.status().completed === true
      }
    );
  };
  return calls;
};

/** Clears the persisted winner, to reproduce the LEGACY shape (completed children, no winner record). */
const clearWinner = (groupId) => {
  db.get()
    .prepare('UPDATE session_groups SET winner_session_id = NULL, completed_at = NULL WHERE id = ?')
    .run(groupId);
};

try {
  const profile = (await call('POST', '/api/profiles', { label: 'Open', gmail: 'open@gmail.com' })).body?.profile;
  check(Boolean(profile?.id), 'a local profile exists', String(profile?.id));

  // ---------------------------------------------------------------- [1] one completed child
  section(1, 'with ONE completed child, Open shows THAT child’s browser');

  const group = await app.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'open-one',
    count: 2,
    includeProxy: false
  });
  check(group.ok === true, 'a group of two is created', String(group.error ?? ''));
  const groupId = group.group.id;
  const [first, second] = (group.created ?? []).map((session) => session.id);

  const restores = [asRunning(app.sessions.get(first)), asRunning(app.sessions.get(second))];
  const firstReveals = stubReveal(app.sessions.get(first));
  const secondReveals = stubReveal(app.sessions.get(second));

  // A COMPLETED WORKFLOW, through the trusted path, which also claims the group's winner.
  app.sessions.get(first).setProgress(COMPLETE);
  await new Promise((resolve) => setTimeout(resolve, 40));
  check(store.groupWinner(groupId)?.sessionId === first, 'the first child is the group’s recorded winner');

  const opened = await app.sessions.openWinner(groupId);
  check(opened.ok === true, 'Open succeeds', JSON.stringify(opened.error ?? ''));
  check(opened.sessionId === first, 'on the completed child', String(opened.sessionId));
  check(
    (group.created ?? []).some((session) => session.id === opened.sessionId),
    'and ONLY ever on a child of that parent',
    JSON.stringify((group.created ?? []).map((session) => session.id))
  );
  check(opened.visibility === 'headful', 'reporting a windowed browser', String(opened.visibility));
  check(opened.alreadyVisible === false && opened.handoff === true, 'as a handoff that really happened', JSON.stringify(opened));
  check(firstReveals.length === 1, 'the completed child’s reveal was asked for exactly once', String(firstReveals.length));
  check(secondReveals.length === 0, 'and no sibling was touched', String(secondReveals.length));
  check(opened.source === 'winner', 'the persisted winner is the authority', String(opened.source));
  check(opened.completed === true, 'and the answer says the child completed', String(opened.completed));

  // NOTHING IS CHANGED BY LOOKING.
  const afterFirst = app.sessions.get(first).status();
  check(afterFirst.state === 'OPEN', 'the child is still OPEN (not stopped)', String(afterFirst.state));
  check(afterFirst.completed === true, 'still completed', String(afterFirst.completed));
  check(
    afterFirst.progress?.current === 3 && afterFirst.progress?.steps?.length === 3,
    'its progress is intact',
    JSON.stringify(afterFirst.progress?.current)
  );
  check(store.groupWinner(groupId)?.sessionId === first, 'the group still records the same winner');
  check(app.sessions.groupStatus(groupId)?.children?.length === 2, 'and it still has both children');

  // ---------------------------------------------------------------- [2] the selection rules
  section(2, 'several historical completions resolve to the EARLIEST, deterministically');

  // A LEGACY SHAPE: two completed children and NO winner record (what historical data can look like).
  clearWinner(groupId);
  app.sessions.get(second).setProgress(COMPLETE);
  await new Promise((resolve) => setTimeout(resolve, 30));
  // The completion flow claims a winner again, so it is cleared once more to keep the legacy shape.
  clearWinner(groupId);
  check(store.groupWinner(groupId) === null, 'the group has no winner record (legacy shape)', JSON.stringify(store.groupWinner(groupId)));

  const legacy = await app.sessions.openWinner(groupId);
  check(legacy.ok === true, 'Open still resolves a child', JSON.stringify(legacy.error ?? ''));
  check(legacy.source === 'earliest-completion', 'by EARLIEST COMPLETION', String(legacy.source));
  check(legacy.sessionId === first, 'which is the first child to finish', String(legacy.sessionId));

  // THE SAME ANSWER EVERY TIME, whatever order the children happen to be listed in.
  const again = await app.sessions.openWinner(groupId);
  check(again.sessionId === legacy.sessionId, 'asking again picks the same child', `${again.sessionId} vs ${legacy.sessionId}`);
  const reversed = [...(app.sessions.groupStatus(groupId)?.children ?? [])].reverse();
  const byOrder = reversed
    .filter((child) => child.completed === true)
    .sort((left, right) => {
      const leftAt = Date.parse(left.progress?.at ?? left.updatedAt ?? 0);
      const rightAt = Date.parse(right.progress?.at ?? right.updatedAt ?? 0);
      if (leftAt !== rightAt) return leftAt - rightAt;
      return String(left.id).localeCompare(String(right.id));
    });
  check(
    byOrder[0]?.id === legacy.sessionId,
    'and the ordering is the documented one, not the list order',
    JSON.stringify(byOrder.map((child) => child.id))
  );

  // A RECORDED WINNER WINS EVEN WHEN ANOTHER CHILD COMPLETED FIRST.
  db.get()
    .prepare('UPDATE session_groups SET winner_session_id = ?, completed_at = ? WHERE id = ?')
    .run(second, new Date().toISOString(), groupId);
  const byRecord = await app.sessions.openWinner(groupId);
  check(
    byRecord.sessionId === second && byRecord.source === 'winner',
    'a recorded winner is preferred',
    JSON.stringify({ id: byRecord.sessionId, source: byRecord.source })
  );

  // A RECORDED WINNER THAT IS NOT COMPLETED IS NOT SUCCESS.
  db.get()
    .prepare('UPDATE session_groups SET winner_session_id = ?, completed_at = ? WHERE id = ?')
    .run(first, new Date().toISOString(), groupId);
  const firstStatus = app.sessions.get(first).status.bind(app.sessions.get(first));
  app.sessions.get(first).status = () => ({ ...firstStatus(), completed: false });
  const notCompleted = await app.sessions.openWinner(groupId);
  check(
    notCompleted.ok === false && notCompleted.error === 'winner_not_completed',
    'a winner without a completion is refused',
    String(notCompleted.error)
  );
  app.sessions.get(first).status = firstStatus;

  // ---------------------------------------------------------------- [3] nothing qualifies
  section(3, 'no completed child means no Open — a STOP, an OPEN or an error is never success');

  const quiet = await app.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'open-none',
    count: 2,
    includeProxy: false
  });
  const quietGroup = quiet.group.id;
  const [stopped, running] = (quiet.created ?? []).map((session) => session.id);
  restores.push(asRunning(app.sessions.get(running)));
  // One child carries an ERROR and the other is merely OPEN: neither is a completion.
  app.sessions.get(stopped).noteError({ code: 'proxy_unavailable', message: 'the egress refused the connection' });

  const none = await app.sessions.openWinner(quietGroup);
  check(none.ok === false, 'Open is refused', String(none.ok));
  check(none.error === 'no_completed_session', 'with `no_completed_session`', String(none.error));
  check(
    /completed its workflow successfully/i.test(String(none.message)),
    'and a sentence that explains it',
    String(none.message)
  );

  // A PARTIAL RUN IS NOT A COMPLETION EITHER.
  app.sessions.get(running).setProgress({
    status: 'success',
    message: 'BOOK',
    current: 2,
    total: 3,
    outcome: 'success',
    steps: [
      { name: 'AUTH', status: 'success' },
      { name: 'BOOK', status: 'success' }
    ]
  });
  const partial = await app.sessions.openWinner(quietGroup);
  check(partial.ok === false && partial.error === 'no_completed_session', 'a partial workflow is not eligible', String(partial.error));
  check(store.groupWinner(quietGroup) === null, 'and no winner was invented for it', JSON.stringify(store.groupWinner(quietGroup)));

  // ---------------------------------------------------------------- [4] duplicates and ownership
  section(4, 'one Open at a time, and never a child of another parent');

  // A slow reveal: the second request must be refused while the first is still replacing the browser.
  const slowCalls = stubReveal(app.sessions.get(second), async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    return {
      ok: true,
      sessionId: second,
      visibility: 'headful',
      headless: false,
      alreadyVisible: false,
      handoff: true,
      completed: true
    };
  });
  db.get()
    .prepare('UPDATE session_groups SET winner_session_id = ?, completed_at = ? WHERE id = ?')
    .run(second, new Date().toISOString(), groupId);
  const inFlight = app.sessions.openWinner(groupId);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const secondClick = await app.sessions.openWinner(groupId);
  const settled = await inFlight;
  check(settled.ok === true, 'the first Open completes', JSON.stringify(settled.error ?? ''));
  check(secondClick.ok === false && secondClick.error === 'group_busy', 'a second one during it is refused', String(secondClick.error));
  check(slowCalls.length === 1, 'and only one reveal was started', String(slowCalls.length));

  const unknownGroup = await app.sessions.openWinner('GROUP-NOT-A-GROUP');
  check(unknownGroup.ok === false && unknownGroup.error === 'unknown_group', 'an unknown parent is refused', String(unknownGroup.error));

  for (const restore of restores) restore();

  // ---------------------------------------------------------------- [5] after a restart
  section(5, 'after a restart the completed child is a ROW, not a browser — and Open says so');

  const winnerBeforeRestart = store.groupWinner(groupId)?.sessionId ?? null;
  check(winnerBeforeRestart === second, 'the winner is recorded before the restart', String(winnerBeforeRestart));

  await app.shutdown();
  db.close();
  const restarted = createApplication({ sessionRecoveryMs: 0, serverApi: authorizedApi() });
  await authorize(restarted, { profileId: null });
  check(Boolean(restarted.sessions.group(groupId)?.winner), 'the group still knows its winner afterwards');

  const afterRestart = await restarted.sessions.openWinner(groupId);
  check(afterRestart.ok === false, 'Open cannot show it', String(afterRestart.ok));
  check(
    afterRestart.error === 'session_not_loaded',
    'because this process holds no browser for that child',
    String(afterRestart.error)
  );
  check(
    /start it first/i.test(String(afterRestart.message)),
    'and the message says what to do',
    String(afterRestart.message)
  );
  check(store.groupWinner(groupId)?.sessionId === second, 'the completed record is untouched by the refusal');

  // ---------------------------------------------------------------- [6] the session's own guards
  section(6, 'the session shows its browser only when it HAS one, and changes nothing by showing it');

  const { AutomationSession } = await import('../../src/session/session.js');
  const { createProxyController } = await import('../../src/proxy/index.js');
  const { createSessionObserver } = await import('../../src/session/observer.js');
  const quietLog = { info() {}, warn() {}, problem() {}, error() {} };
  const proxy = createProxyController({ probe: async () => ({ ok: true }), log: quietLog });
  const observed = [];
  const observer = createSessionObserver({ onError: () => {} });
  observer.subscribe((event) => observed.push(event.type));

  const fakeRuntime = () => ({
    reveals: 0,
    open(entry) {
      this.lastOpen = entry;
    },
    async applyProxy() {
      return { ok: true, applied: 'PRX-1', scope: 'chrome-profile' };
    },
    async clearProxy() {
      return { ok: true };
    },
    async close() {
      return { ok: true };
    },
    async reveal() {
      this.reveals += 1;
      return { ok: true, sessionId: 'SESSION-OPENTEST', alreadyVisible: false, handoff: true, headless: false, url: 'https://example.test/' };
    },
    status() {
      return { browser: { open: true, headless: false, running: true } };
    }
  });
  const fakeControls = () => ({
    async start({ url }) {
      return { ok: true, url, state: 'completed', skipped: false };
    },
    stop() {
      return { ok: true, stopped: 0 };
    },
    status() {
      return { counts: {}, sessions: [], skips: [] };
    }
  });
  const makeSession = (runtime) =>
    new AutomationSession({
      id: 'SESSION-OPENTEST',
      tabId: 1,
      mode: 'headless',
      label: 'open probe',
      browser: runtime,
      controls: fakeControls(),
      proxy,
      observer,
      defaultTarget: () => 'https://example.test/',
      log: quietLog
    });

  const idleRuntime = fakeRuntime();
  const idle = makeSession(idleRuntime);
  const idleRefusal = await idle.reveal();
  check(
    idleRefusal.ok === false && idleRefusal.error === 'session_not_open',
    'an IDLE session has nothing to show',
    String(idleRefusal.error)
  );
  check(idleRuntime.reveals === 0, 'and no reveal was attempted', String(idleRuntime.reveals));

  const runtime = fakeRuntime();
  const session = makeSession(runtime);
  const started = await session.start();
  check(started.ok === true && session.isOpen === true, 'a running session, for the happy path', String(started.error ?? ''));
  session.setProgress(COMPLETE);
  const before = session.status();
  check(before.completed === true, 'which has completed its workflow', String(before.completed));

  const shown = await session.reveal();
  check(shown.ok === true, 'reveal succeeds', JSON.stringify(shown.error ?? ''));
  check(shown.visibility === 'headful' && shown.headless === false, 'and reports a window', JSON.stringify(shown.visibility));
  check(runtime.reveals === 1, 'through the runtime, once', String(runtime.reveals));

  const after = session.status();
  check(after.state === 'OPEN', 'the session is still OPEN', String(after.state));
  check(after.completed === true, 'still completed', String(after.completed));
  check(after.progress?.current === 3, 'its progress is untouched', String(after.progress?.current));
  check(after.proxyId === before.proxyId, 'its proxy is untouched', String(after.proxyId));
  check(after.stoppedAt === before.stoppedAt, 'no stop time was invented', String(after.stoppedAt));
  check(
    observed.filter((type) => type === 'session.updated').length >= 1,
    'and the change was ANNOUNCED (a surface updates in place)',
    observed.join(',')
  );

  // A RUNTIME THAT CANNOT SHOW THE BROWSER IS REPORTED AS SUCH, NOT AS SUCCESS.
  const failingRuntime = fakeRuntime();
  failingRuntime.reveal = async () => ({ ok: false, error: 'launch_failed', message: 'the browser could not start' });
  const failing = makeSession(failingRuntime);
  await failing.start();
  const failed = await failing.reveal();
  check(failed.ok === false && failed.error === 'launch_failed', 'a failed handoff is a refusal', String(failed.error));
  check(/could not start/.test(String(failed.message)), 'carrying the browser’s own reason', String(failed.message));
  check(failing.status().state === 'OPEN', 'and the session is not marked stopped by it', failing.status().state);

  /**
   * A SESSION THAT SAYS IT IS OPEN BUT HAS NO BROWSER CAN BE STARTED AGAIN — the recovery path for a refused handoff
   * (or a browser that died). The lifecycle state is respected only while a browser really is behind it.
   */
  const recoveryRuntime = fakeRuntime();
  recoveryRuntime.isOpen = true;
  const recovery = makeSession(recoveryRuntime);
  await recovery.start();
  check(recovery.isOpen === true, 'a session that is running and has a browser', String(recovery.isOpen));
  const startAgain = await recovery.start();
  check(startAgain.alreadyOpen === true, 'is answered with "already open", not started twice', JSON.stringify(startAgain));

  // The browser is gone (a refused handoff, a crash): the same call must now launch one.
  recoveryRuntime.isOpen = false;
  const recovered = await recovery.start();
  check(
    recovered.ok === true && recovered.alreadyOpen !== true,
    'but one with NO browser behind it is started again',
    JSON.stringify(recovered)
  );
} finally {
  try {
    await app.shutdown();
  } catch {
    // Already shut down (section [5] restarts it).
  }
  try {
    await new Promise((resolve) => listener.close(resolve));
  } catch {
    // Already closed.
  }
  try {
    db.close();
  } catch {
    // Already closed.
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  } catch {
    // A locked temporary directory must never fail a suite whose assertions passed.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
