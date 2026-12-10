/**
 * Unit test: THE GROUP'S MEMORY OF ITS EGRESSES, AND THE COMPLETION RULE.
 *
 * WHAT IS REAL: the application, SQLite (migrations 1–21), the session manager, the proxy component and the stored
 * rows. WHAT IS A SEAM: the browser — a child is marked "running" by answering as a running session does, and its
 * `start`/`stop` are stubs, so nothing is launched.
 *
 * It pins the two rules this hotfix adds:
 *
 *   1. PER-SESSION ROTATION, WITH THE GROUP AS A BOUND. A rotation is the payload's ask for ONE child: it excludes
 *      that child's own egresses AND every egress any child of the same group has already used, and that history is
 *      a table row — it survives a restart, it is scoped to one group, and it is not the same thing as a
 *      reservation (a spent proxy may be free and still excluded).
 *   2. ONE WINNER. A child whose whole workflow finished successfully claims the group atomically, its siblings are
 *      stopped concurrently, and nothing partial, stopped, failed or merely success-shaped can qualify.
 *
 * Run with: node test/unit/session-group-completion.test.js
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-group-completion-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'group-completion.db');

const { isCompleteSuccess } = await import('../../src/session/progress.js');
const store = await import('../../src/session/store.js');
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

/** Answer as a RUNNING session does, so the manager's reading of the group sees it open. */
const asRunning = (session) => {
  const real = session.status.bind(session);
  session.status = () => ({ ...real(), state: 'OPEN', open: true });
  return () => {
    session.status = real;
  };
};

/** The progress a payload sends at the end of a whole workflow. */
const COMPLETE = {
  status: 'success',
  message: 'OTP',
  current: 3,
  total: 3,
  steps: [
    { name: 'AUTH', status: 'success' },
    { name: 'BOOK', status: 'success' },
    { name: 'OTP', status: 'success' }
  ]
};

try {
  // ---------------------------------------------------------------- [1] the definition
  section(1, 'a completion is the recorded result — not a success-shaped message');

  check(isCompleteSuccess({ ...COMPLETE, outcome: 'success' }) === true, 'explicit success + every step + the total → completed');
  check(isCompleteSuccess({ ...COMPLETE, outcome: 'success', current: 2 }) === false, 'a success at step 2 of 3 is NOT the end');
  check(isCompleteSuccess({ ...COMPLETE, outcome: 'fail' }) === false, 'a last report of `fail` is not a completion');
  check(isCompleteSuccess({ ...COMPLETE, outcome: 'success', stopped: true }) === false, 'a stopped run is not a completion');
  check(
    isCompleteSuccess({
      ...COMPLETE,
      outcome: 'success',
      steps: [
        { name: 'AUTH', status: 'success' },
        { name: 'BOOK', status: 'fail' },
        { name: 'OTP', status: 'success' }
      ]
    }) === false,
    'one failed step means the workflow did not complete'
  );
  check(
    isCompleteSuccess({
      ...COMPLETE,
      outcome: 'success',
      steps: [
        { name: 'AUTH', status: 'success' },
        { name: 'BOOK', status: 'skip' },
        { name: 'OTP', status: 'success' }
      ]
    }) === false,
    'and neither does a skipped one'
  );
  check(isCompleteSuccess({ status: 'success', message: 'all good', outcome: 'success' }) === false, 'a claim with NO steps is a claim');
  check(isCompleteSuccess(null) === false && isCompleteSuccess(undefined) === false, 'nothing is not a completion');

  // ---------------------------------------------------------------- [2] setup
  section(2, 'a group with proxies, created through the one creation path');

  const profile = (await call('POST', '/api/profiles', { label: 'Completion', gmail: 'completion@gmail.com' }))
    .body?.profile;
  check(Boolean(profile?.id), 'a local profile exists', String(profile?.id));

  const proxies = [];
  for (const port of [9701, 9702, 9703, 9704]) {
    const added = await call('POST', '/api/proxies', { url: `http://127.0.0.1:${port}`, label: `Egress ${port}` });
    proxies.push(added.body?.proxy);
  }
  check(proxies.every(Boolean), 'four proxies are stored', JSON.stringify(proxies.map((proxy) => proxy?.id)));

  const batch = await app.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'egress history',
    includeProxy: true,
    count: 2
  });
  check(batch.ok === true, 'a proxied group of two is created', String(batch.error ?? ''));
  const groupId = batch.group.id;
  const [childA, childB] = (batch.created ?? []).map((session) => session.id);

  check(
    store.groupProxyHistory(groupId).length === 2,
    'the proxies the children were created on are in the group’s history',
    JSON.stringify(store.groupProxyHistory(groupId))
  );
  check(
    store.groupProxyHistory(groupId).includes(app.sessions.get(childA)?.proxyId) &&
      store.groupProxyHistory(groupId).includes(app.sessions.get(childB)?.proxyId),
    'and they are the ones each child holds'
  );

  // ---------------------------------------------------------------- [3] rotation excludes the group
  section(3, 'a rotation of ONE child never comes out through an egress the group has used');

  const restoreA = asRunning(app.sessions.get(childA));
  app.sessions.get(childA).stop = async () => ({ ok: true, sessionId: childA });
  const firstRotation = await app.sessions.rotateProxy(childA);
  check(firstRotation.ok === true, 'the payload can rotate one child on demand', JSON.stringify(firstRotation.error ?? ''));
  const third = firstRotation.proxyId;
  check(Boolean(third) && !batch.proxyIds.includes(third), 'onto an egress the group had not used', String(third));
  check(
    store.groupProxyHistory(groupId).includes(third),
    'which the group now remembers',
    JSON.stringify(store.groupProxyHistory(groupId))
  );

  const restoreB = asRunning(app.sessions.get(childB));
  app.sessions.get(childB).stop = async () => ({ ok: true, sessionId: childB });
  const secondRotation = await app.sessions.rotateProxy(childB);
  check(secondRotation.ok === true, 'the other child rotates too', JSON.stringify(secondRotation.error ?? ''));
  check(secondRotation.proxyId !== third, 'onto a DIFFERENT egress', `${secondRotation.proxyId} vs ${third}`);
  check(
    store.groupProxyHistory(groupId).length === 4,
    'and the group has now spent all four',
    JSON.stringify(store.groupProxyHistory(groupId))
  );

  // ---------------------------------------------------------------- [4] nothing left
  section(4, 'with every eligible egress spent, the group answers `no_available_proxy`');

  const exhausted = await app.sessions.rotateProxy(childA, { requestedBy: 'payload' });
  check(exhausted.ok !== true, 'the rotation is refused', JSON.stringify(exhausted.ok));
  check(exhausted.error === 'no_available_proxy', 'with the structured code', String(exhausted.error));
  check(/already used every eligible egress/.test(exhausted.message ?? ''), 'and a sentence that says why', String(exhausted.message));
  check(exhausted.used === 4, 'the count of spent egresses is reported', String(exhausted.used));

  // ---------------------------------------------------------------- [5] it survives a restart
  section(5, 'the history is a row: it survives a restart, and a delete takes it away');

  const historyBeforeRestart = store.groupProxyHistory(groupId);
  await app.shutdown();
  const db = await import('../../src/sqlite/index.js');
  db.close();

  const restarted = createApplication({ sessionRecoveryMs: 0, serverApi: authorizedApi() });
  await authorize(restarted, { profileId: null });
  check(
    JSON.stringify(store.groupProxyHistory(groupId)) === JSON.stringify(historyBeforeRestart),
    'the same history is there after the restart',
    JSON.stringify(store.groupProxyHistory(groupId))
  );
  check(
    (restarted.sessions.group(groupId)?.proxies?.used ?? []).length === 4,
    'and the group snapshot reports it',
    JSON.stringify(restarted.sessions.group(groupId)?.proxies)
  );

  const removedGroup = await restarted.sessions.deleteGroup(groupId);
  check(removedGroup.ok === true, 'the group can be deleted after a restart', JSON.stringify(removedGroup.error ?? ''));
  check(store.getGroup(groupId) === null, 'the parent row is gone');

  // ---------------------------------------------------------------- [6] the completion rule
  section(6, 'one child finishes the whole workflow: it wins, and its siblings are stopped');

  const race = await restarted.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'race',
    count: 3,
    includeProxy: false
  });
  check(race.ok === true, 'a group of three is created', String(race.error ?? ''));
  const raceIds = (race.created ?? []).map((session) => session.id);
  const raceGroup = race.group.id;

  const stops = [];
  const restores = [];
  for (const childId of raceIds) {
    const session = restarted.sessions.get(childId);
    restores.push(asRunning(session));
    session.stop = async ({ reason } = {}) => {
      stops.push({ childId, reason });
      return { ok: true, sessionId: childId };
    };
  }

  const events = [];
  const unsubscribe = restarted.sessions.subscribe((event) => events.push(event.type));

  restarted.sessions.get(raceIds[0]).setProgress({ ...COMPLETE, outcome: 'success' });
  await new Promise((resolve) => setTimeout(resolve, 80));

  check(events.includes('session.group.completed'), 'the completion is announced', events.join(','));
  check(events.includes('session.group.result'), 'and so is what it did to the siblings', events.join(','));
  check(
    store.groupWinner(raceGroup)?.sessionId === raceIds[0],
    'the first child is the recorded winner',
    JSON.stringify(store.groupWinner(raceGroup))
  );
  check(
    restarted.sessions.group(raceGroup)?.winner?.sessionId === raceIds[0],
    'and the group snapshot names it',
    JSON.stringify(restarted.sessions.group(raceGroup)?.winner)
  );
  check(
    stops.length === 2 && stops.every((entry) => entry.childId !== raceIds[0]),
    'the two siblings were stopped, and the winner was not',
    JSON.stringify(stops)
  );
  check(
    stops.every((entry) => entry.reason === 'group_completed'),
    'with the group’s own reason',
    JSON.stringify(stops.map((entry) => entry.reason))
  );

  // A SECOND child that also finishes cannot take the group.
  restarted.sessions.get(raceIds[1]).setProgress({ ...COMPLETE, outcome: 'success' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  check(store.groupWinner(raceGroup)?.sessionId === raceIds[0], 'a second winner is impossible: the first stands');
  check(stops.length === 2, 'and no second sibling-stop round ran', String(stops.length));
  check(
    events.filter((type) => type === 'session.group.completed').length === 1,
    'the completion was announced exactly once',
    String(events.filter((type) => type === 'session.group.completed').length)
  );

  // NOTHING MAY START BEHIND A DECIDED GROUP.
  const refusedStart = await restarted.sessions.start(raceIds[2]);
  check(
    refusedStart.ok !== true && refusedStart.error === 'group_completed',
    'a sibling can no longer be started',
    String(refusedStart.error)
  );
  const refusedGroupStart = await restarted.sessions.startGroup(raceGroup, { wait: false });
  check(
    refusedGroupStart.ok !== true && refusedGroupStart.error === 'group_completed',
    'and neither can the parent be restarted',
    String(refusedGroupStart.error)
  );

  for (const restore of restores) restore();
  unsubscribe();

  // ---------------------------------------------------------------- [7] nothing else qualifies
  section(7, 'a partial, failed or stopped run never decides a group');

  const quiet = await restarted.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'quiet',
    count: 3,
    includeProxy: false
  });
  const quietIds = (quiet.created ?? []).map((session) => session.id);
  const quietGroup = quiet.group.id;
  const quietStops = [];
  const quietRestores = [];
  for (const childId of quietIds) {
    const session = restarted.sessions.get(childId);
    quietRestores.push(asRunning(session));
    session.stop = async ({ reason } = {}) => {
      quietStops.push({ childId, reason });
      return { ok: true, sessionId: childId };
    };
  }

  // 1. a STEP failed, and the last report says so;
  restarted.sessions.get(quietIds[0]).setProgress({
    status: 'fail',
    message: 'OTP',
    current: 3,
    total: 3,
    steps: [
      { name: 'AUTH', status: 'success' },
      { name: 'BOOK', status: 'success' },
      { name: 'OTP', status: 'fail' }
    ]
  });
  // 2. the last report is a success but the workflow stopped short;
  restarted.sessions.get(quietIds[1]).setProgress({
    status: 'success',
    message: 'BOOK',
    current: 2,
    total: 3,
    steps: [
      { name: 'AUTH', status: 'success' },
      { name: 'BOOK', status: 'success' }
    ]
  });
  // 3. the payload reports a stop (the remaining steps become skips).
  restarted.sessions.get(quietIds[2]).setProgress({ status: 'stop', message: 'cancelled' });
  await new Promise((resolve) => setTimeout(resolve, 60));

  check(store.groupWinner(quietGroup) === null, 'no winner was recorded', JSON.stringify(store.groupWinner(quietGroup)));
  check(quietStops.length === 0, 'and no sibling was stopped', String(quietStops.length));

  for (const restore of quietRestores) restore();

  await restarted.shutdown();
} finally {
  try {
    await new Promise((resolve) => listener.close(resolve));
  } catch {
    // Already closed.
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // A temporary directory that Windows still holds must not fail a suite whose assertions passed.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
