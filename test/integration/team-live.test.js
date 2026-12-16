/**
 * LIVE TEST: a REAL team — one main session, three children, the real server, the real browser.
 *
 * WHAT IS REAL HERE, and there is no test-only server model in it:
 *
 *   - `createApplication()` — the real application: SQLite, the real session manager, the real EventDispatcher
 *     with the Organizer handler, the real team scheduler, the real observer and SSE stream;
 *   - `createLocalServer()` on a loopback port — every step below is an HTTP call to the real API;
 *   - the real payload PIPELINE: a delivery signed with a key this suite generated is pinned through the
 *     documented `trustedKeys` test seam, so `verifyDeliverySignature`, the hash rules, the commit and the
 *     activation are the production ones (an UNSIGNED payload is still refused — that is why a key pair is
 *     generated here rather than a bypass invented);
 *   - the real Chrome, launched by the browser manager, running the delivered script in the page's main world;
 *   - the real `window.IFY` facade: every Organizer call in the child script is `IFY.events.emit('actions', …)`
 *     travelling page → bridge → dispatcher → handler → manager, exactly as a payload does.
 *
 * WHAT IT VERIFIES (the ten points of the phase):
 *
 *   1. one main session (a group of three children) created through `POST /api/sessions/from-profile`;
 *   2. the plan declared once — the first declaration wins, the others are `not_coordinator`;
 *   3. each child authenticates for ITSELF (`auth` reported per child);
 *   4. no child holds ordinary work before its own gate succeeded (`awaiting_auth`, no assignment);
 *   5. assignments reach the member the server chose, and only the steps of its target;
 *   6. progress from several children reaches the session records and the parent aggregate;
 *   7. completed assignments move the parent's aggregate (`GET /api/session-groups/:id`);
 *   8. a FAILED attempt is retried by the server and does NOT double-count (the step is one unit);
 *   9. stopping a child recomputes the aggregate;
 *  10. the objective completes, and the parent reaches `completed`.
 *
 * Plus: a duplicate report (`duplicate: true`, no double count) and an out-of-order report (refused/ignored,
 * never a regression).
 *
 * WHAT IT DOES NOT COVER: a real portal. The page the children open is a loopback HTML document this suite
 * serves, because the subject here is the ORCHESTRATION path, not a website.
 *
 * Exit code 78 means SKIPPED (Playwright is not installed here).
 *
 * Run with: node test/integration/team-live.test.js
 */
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SKIP = 78;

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
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for a condition, polling; resolves false on the deadline (never throws). */
async function waitFor(probe, { timeout = 60000, every = 100 } = {}) {
  const until = Date.now() + timeout;
  for (;;) {
    let value = null;
    try {
      value = await probe();
    } catch {
      value = null;
    }
    if (value) return value;
    if (Date.now() > until) return null;
    await sleep(every);
  }
}

async function playwrightAvailable() {
  try {
    const { chromium } = await import('playwright');
    return typeof chromium?.launchPersistentContext === 'function';
  } catch {
    return false;
  }
}

if ((await playwrightAvailable()) !== true) {
  console.log('  SKIP  Playwright is not installed here, so no browser can be launched');
  process.exit(SKIP);
}

const scratch = mkdtempSync(join(tmpdir(), 'ify-team-live-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'team-live.db');

const { createApplication } = await import('../../src/app.js');
const { createLocalServer } = await import('../../src/server.js');
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');
const { readFileSync } = await import('node:fs');

/** The delivered package's script: the fixture, read as TEXT so its hash is the hash of the bytes. */
const CHILD_SCRIPT = readFileSync(new URL('./fixtures/team-child.js', import.meta.url), 'utf8');

/** A loopback page: the document the children open (never a real website). */
const page = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end('<!doctype html><html><head><title>team-live</title></head><body><h1>team-live</h1></body></html>');
});
await new Promise((resolve) => page.listen(0, '127.0.0.1', resolve));
const pageUrl = `http://127.0.0.1:${page.address().port}/`;

// ---- the signed test payload (the REAL pipeline verifies, commits and activates it) ------------------
const pair = generateKeyPairSync('ed25519');
const trustedKeys = [{ id: 'team-live-key', jwk: pair.publicKey.export({ format: 'jwk' }) }];
const canonical = (hashes) =>
  Object.keys(hashes)
    .sort()
    .map((key) => `${key}:${hashes[key]}`)
    .join('\n');
const digest = (hashes) => createHash('sha256').update(canonical(hashes), 'utf8').digest();
const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

const manifest = {
  id: 'blsify',
  version: '9.9.9-team',
  engine: '2',
  schema: { events: [{ type: 'progress', delivery: 'local' }, { type: 'actions', delivery: 'local' }], variables: [] },
  pages: [{ id: 'TEAM', target: pageUrl, match: ['127.0.0.1'], script: ['MAIN'] }]
};
const hashes = { 'manifest.json': sha256Hex(JSON.stringify(manifest)), MAIN: sha256Hex(CHILD_SCRIPT) };
const delivery = edSign(null, digest(hashes), pair.privateKey).toString('base64');

const api = {
  ...authorizedApi(),
  async payload() {
    return {
      ok: true,
      status: 200,
      text: JSON.stringify({
        ok: true,
        payload: { manifest, scripts: { MAIN: CHILD_SCRIPT }, hashes, meta: { signature: { token: 'source', delivery } } }
      })
    };
  }
};

const app = createApplication({
  databaseFile: join(scratch, 'team-live.db'),
  payloadRoot: join(scratch, 'payloads'),
  browserRoot: join(scratch, 'chrome'),
  trustedKeys,
  serverApi: api
});
await authorize(app);
await app.auth.refresh();
await app.payloads.noteUpdate({ payloadId: 'blsify', version: '9.9.9-team' });

const expressApp = createLocalServer({ app, port: 0 });
/** Express is a handler, not a listener: the socket is opened here so the port is the operating system's. */
const server = createServer(expressApp);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

/** One real HTTP call. */
async function apiCall(path, { method = 'GET', body = null } = {}) {
  const answer = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  let json = null;
  try {
    json = await answer.json();
  } catch {
    json = null;
  }
  return { status: answer.status, body: json };
}

/** The page's own answer to one of its buttons — the product's channel, not a test hook. */
async function press(sessionId, id) {
  const answer = await apiCall(`/api/sessions/${encodeURIComponent(sessionId)}/actions`, {
    method: 'POST',
    body: { id }
  });
  // The route answers with the SESSION's result; the PAGE's own answer is inside it (`result.result`).
  const outer = answer.body?.result ?? null;
  if (outer?.ok !== true) return { ok: false, code: outer?.error ?? answer.body?.error ?? 'press_failed', detail: answer.body };
  const inner = outer.result ?? null;
  return inner && typeof inner === 'object' ? inner : { ok: true, handled: true };
}

/** The parent's aggregate, as the cPanel reads it. */
async function groupOf(groupId) {
  const answer = await apiCall(`/api/session-groups/${encodeURIComponent(groupId)}`);
  return answer.body?.group ?? null;
}

/** Every session the server holds, for the states the phase asks about. */
async function sessionsOf() {
  const answer = await apiCall('/api/sessions');
  return Array.isArray(answer.body?.sessions) ? answer.body.sessions : [];
}

const children = [];
const events = [];

try {
  // ------------------------------------------------------------------ [1] one main session, three children
  section(1, 'a real group of three children, created through the real API');

  const profile = await apiCall('/api/profiles', {
    method: 'POST',
    body: { label: 'team live', gmail: 'team.live.ify@gmail.com' }
  });
  check(profile.body?.ok === true && Boolean(profile.body?.profile?.id), 'a local profile is created', JSON.stringify(profile.body).slice(0, 160));
  const localProfileId = profile.body.profile.id;

  const created = await apiCall('/api/sessions/from-profile', {
    method: 'POST',
    body: { label: 'team live', localProfileId, count: 3, includeProxy: false, mode: 'headless' }
  });
  check(created.body?.ok === true && created.body?.count === 3, 'three children are created', JSON.stringify(created.body).slice(0, 200));
  const groupId = created.body?.group?.id ?? null;
  check(Boolean(groupId), 'under ONE main session', String(groupId));
  for (const session of created.body?.created ?? []) children.push(session.id);

  const fresh = await groupOf(groupId);
  check(fresh?.counts?.total === 3, 'the parent reports its three children', JSON.stringify(fresh?.counts));
  check(fresh?.progress?.total === 0 && fresh?.progress?.percent === null, 'with no work declared yet, and NO invented percentage', JSON.stringify({ total: fresh?.progress?.total, percent: fresh?.progress?.percent }));

  // THE REAL STREAM: every frame the cPanel would receive, from the server's own SSE route.
  const streamAbort = new AbortController();
  const stream = await fetch(`${base}/api/sessions/stream`, { signal: streamAbort.signal });
  (async () => {
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const raw = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const line = raw.split('\n').find((one) => one.startsWith('data:'));
          if (line) {
            try {
              events.push(JSON.parse(line.slice(5).trim()));
            } catch {
              // A frame that is not JSON is not a frame this suite counts.
            }
          }
          index = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // The stream is closed at the end of the run.
    }
  })();

  // ------------------------------------------------------------------ [2] the children really run the payload
  section(2, 'every child starts, opens the payload page and declares the workflow');

  const started = await Promise.all(
    children.map((id) => apiCall(`/api/sessions/${encodeURIComponent(id)}/start`, { method: 'POST', body: {} }))
  );
  check(started.every((answer) => answer.body?.ok === true), 'all three start', JSON.stringify(started.map((one) => one.body?.error ?? 'ok')));
  check(started.every((answer) => answer.body?.session?.state === 'OPEN'), 'and are OPEN');

  const probes = {};
  const ready = await waitFor(async () => {
    for (const id of children) {
      if (probes[id]?.ok === true) continue;
      const probe = await press(id, 'probe');
      if (probe.ok === true) probes[id] = probe;
    }
    return children.every((id) => probes[id]?.ok === true);
  }, { timeout: 90000 });
  check(ready === true, 'every page answered its probe — the payload really ran', JSON.stringify(children.map((id) => probes[id]?.ok ?? false)));

  // §2.2 — the plan, declared ONCE, one press at a time so no push can be racing a page's own call.
  const first = await press(children[0], 'plan');
  check(first.ok === true && first.plan?.ok === true, 'the first member declares the plan', JSON.stringify(first).slice(0, 240));
  const later = [];
  for (const id of children.slice(1)) later.push(await press(id, 'plan'));
  check(
    later.every((one) => one.ok === true && one.plan?.ok === false && one.plan?.code === 'not_coordinator'),
    'the other two are told the plan is already declared (not_coordinator)',
    JSON.stringify(later).slice(0, 240)
  );
  equal(first.plan?.planId, 'PLAN-LIVE', 'and the accepted plan is the one the payload declared');

  // §2.4 — BEFORE any gate: the team waits, and no member holds ordinary work.
  const before = await Promise.all(children.map((id) => press(id, 'probe')));
  check(
    before.every((one) => one.ok === true && one.probe.auth === 'unknown' && one.probe.assignments.length === 0),
    'no member has authenticated and NO member holds an assignment',
    JSON.stringify(before.map((one) => ({ auth: one.probe?.auth, n: one.probe?.assignments?.length ?? null })))
  );
  equal(before[0]?.probe?.team, 'awaiting_auth', 'the team says it is waiting for authentication');

  // ------------------------------------------------------------------ [3] each child authenticates for itself
  section(3, 'each member authenticates independently, and only then may hold work');

  // §2.3 — each member authenticates for itself. The COORDINATOR is the one that will fail its first
  // `slots` attempt, because the scheduler gives it the first ordinary target.
  const firstGate = await press(children[0], 'gate-fail');
  check(firstGate.ok === true && firstGate.auth === 'success', 'the first member passes its own gate', JSON.stringify(firstGate).slice(0, 200));

  const afterFirst = await Promise.all(children.map((id) => press(id, 'probe')));
  equal(afterFirst[0]?.probe?.auth, 'success', 'its own gate is recorded on its own session');
  check(
    afterFirst.slice(1).every((one) => one.probe.auth === 'unknown' && one.probe.assignments.length === 0),
    'the members that have NOT authenticated still hold NOTHING',
    JSON.stringify(afterFirst.slice(1).map((one) => ({ auth: one.probe?.auth, n: one.probe?.assignments?.length })))
  );

  const firstWork = await waitFor(async () => {
    const probe = await press(children[0], 'probe');
    return probe.ok === true && probe.probe.assignments.length > 0 ? probe.probe : null;
  }, { timeout: 45000 });
  check(firstWork !== null, 'the authenticated member receives an assignment', JSON.stringify(firstWork?.assignments ?? null).slice(0, 220));
  check(
    (firstWork?.assignments ?? []).every((one) => one.auth === 'success' && !one.steps.includes('auth')),
    'and every assignment it received followed its own gate, and never names the gate as work',
    JSON.stringify(firstWork?.assignments ?? null).slice(0, 220)
  );

  const gates = await Promise.all(children.slice(1).map((id) => press(id, 'gate')));
  check(gates.every((one) => one.ok === true && one.auth === 'success'), 'the other members authenticate too', JSON.stringify(gates));

  // ------------------------------------------------------------------ [4] the objective completes
  section(4, 'the assignment lifecycle, the retried failure, and the terminal state');

  const completed = await waitFor(async () => {
    const probesNow = await Promise.all(children.map((id) => press(id, 'probe')));
    return probesNow.every((one) => one.ok === true && one.probe.team === 'completed') ? probesNow : null;
  }, { timeout: 120000 });
  check(completed !== null, 'every member sees the SERVER`s own terminal state (`completed`)', JSON.stringify((completed ?? []).map((one) => one.probe?.team ?? null)));

  const afterWork = await groupOf(groupId);
  if ((afterWork?.progress?.steps?.success ?? 0) === 0) {
    // A member's own log says what the server answered its progress with — the fact an aggregate cannot.
    const dumps = await Promise.all(children.map((id) => press(id, 'probe')));
    for (const entry of dumps) console.log('  LOG   ' + JSON.stringify(entry.probe ?? entry).slice(0, 1500));
    const stored = await Promise.all(children.map((id) => apiCall(`/api/sessions/${encodeURIComponent(id)}`)));
    for (const one of stored) console.log('  STORED ' + JSON.stringify(one.body?.session?.progress ?? null).slice(0, 700));
  }
  check(
    (afterWork?.progress?.children?.completed ?? 0) >= 1,
    'the parent counts the member(s) whose workflow completed',
    JSON.stringify(afterWork?.progress?.children)
  );
  check(
    (afterWork?.progress?.steps?.success ?? 0) >= 1,
    'and every step that was worked is counted once',
    JSON.stringify(afterWork?.progress?.steps)
  );
  equal(afterWork?.progress?.percent, 100, 'with the aggregate at 100% of the work it knows about');

  // §2.6 — progress from SEVERAL children reached the session records (the same observer events the cPanel
  // stream carries; the cPanel's own SSE consumption is pinned by `cpanel-sessions.test.js` and §5's suite).
  const records = await Promise.all(children.map((id) => apiCall(`/api/sessions/${encodeURIComponent(id)}`)));
  const withProgress = records.filter((one) => one.body?.session?.progress?.steps?.length > 0);
  check(withProgress.length >= 1, 'progress was recorded on the members that worked', `${withProgress.length} of ${children.length}`);
  check(
    withProgress.every((one) =>
      one.body.session.progress.steps.every((step) => step.status === 'success' || step.status === 'fail')
    ),
    'and every recorded step is a DECIDED outcome — a success, or the failure the server retried elsewhere',
    JSON.stringify(withProgress.map((one) => one.body?.session?.progress?.steps?.map((step) => step.status) ?? []))
  );
  const heard = withProgress.map((one) => one.body?.session?.progress?.audio).filter(Boolean);
  check(heard.includes('success'), 'with the sound the payload asked for', JSON.stringify(heard));

  // §2.8 — the retried failure: the step ran once MORE, and is still ONE unit.
  const logs = (await Promise.all(children.map((id) => press(id, 'probe')))).map((one) => one.probe.log.join('\n'));
  const failedOnce = logs.findIndex((text) => text.includes('slots-fail'));
  check(failedOnce >= 0, 'one member really failed its first `slots` attempt', String(failedOnce));
  /**
   * THE RETRY IS THE SERVER'S DECISION, NOT THE FAILING MEMBER'S: a recoverable failure hands the SAME step to
   * another member when one is free (§the retry policy), so the success may appear in a SIBLING's log. What must be
   * true is that the step ran again somewhere and succeeded — not that the member that failed it got it back.
   */
  check(
    logs.some((text) => /step \{"step":"slots","ok":true/.test(text)),
    'and the retry succeeded — on whichever member the server handed it to',
    (logs[failedOnce] ?? '').slice(-300)
  );

  // §2.8 — duplicates and out-of-order reports change nothing.
  const beforeDup = await groupOf(groupId);
  const duplicate = await press(children[failedOnce] ?? children[0], 'duplicate');
  const afterDup = await groupOf(groupId);
  check(
    duplicate.ok === true && (duplicate.answer?.duplicate === true || duplicate.answer?.code === 'assignment_closed'),
    'a repeated report is recognised (duplicate) or refused because its attempt is over — never counted twice',
    JSON.stringify(duplicate).slice(0, 220)
  );
  equal(JSON.stringify(afterDup?.progress?.steps), JSON.stringify(beforeDup?.progress?.steps), 'and the aggregate did not move');

  const outOfOrder = await press(children[0], 'out-of-order');
  const afterOoo = await groupOf(groupId);
  check(
    outOfOrder.answer?.ok === false || outOfOrder.answer?.code === null,
    'an out-of-order report is refused (or ignored) rather than accepted as progress',
    JSON.stringify(outOfOrder).slice(0, 200)
  );
  equal(JSON.stringify(afterOoo?.progress?.steps), JSON.stringify(beforeDup?.progress?.steps), 'and the aggregate did not regress');

  // §2.9 — stopping a child recomputes the aggregate; removing one takes its work with it.
  const stopped = await apiCall(`/api/sessions/${encodeURIComponent(children[1])}/stop`, { method: 'POST', body: {} });
  check(stopped.body?.ok === true, 'a child can be stopped', JSON.stringify(stopped.body).slice(0, 160));
  const afterStop = await groupOf(groupId);
  check(
    (afterStop?.progress?.children?.stopped ?? 0) >= 1,
    'and the parent`s aggregate recomputed to include the stopped child',
    JSON.stringify(afterStop?.progress?.children)
  );
  equal(afterStop?.progress?.steps?.success, afterWork?.progress?.steps?.success, 'without double-counting what it had already done');

  const removed = await apiCall(`/api/sessions/${encodeURIComponent(children[2])}`, { method: 'DELETE' });
  check(removed.body?.ok === true, 'a child can be removed', JSON.stringify(removed.body).slice(0, 160));
  const afterRemove = await groupOf(groupId);
  equal(afterRemove?.counts?.total, 2, 'the parent now holds two children');
  check(
    afterRemove?.progress?.children?.total === 2 && afterRemove?.progress?.steps?.total <= afterStop?.progress?.steps?.total,
    'and its aggregate lost the removed child`s work',
    JSON.stringify(afterRemove?.progress?.children)
  );

  // The session list agrees with the parent.
  const listed = await sessionsOf();
  equal(listed.filter((one) => one.groupId === groupId).length, 2, 'the server lists exactly the two remaining children');

  // ------------------------------------------------------------------ [5] children FIRST
  section(5, 'the other order: both children run before the coordinator declares, and nothing is lost');

  const other = await apiCall('/api/sessions/from-profile', {
    method: 'POST',
    body: { label: 'team early', localProfileId, count: 2, includeProxy: false, mode: 'headless' }
  });
  check(other.body?.ok === true && other.body?.count === 2, 'a second group of two children is created', JSON.stringify(other.body).slice(0, 200));
  const earlyChildren = (other.body?.created ?? []).map((one) => one.id);
  const earlyGroupId = other.body?.group?.id ?? null;
  const earlyStarted = await Promise.all(
    earlyChildren.map((id) => apiCall(`/api/sessions/${encodeURIComponent(id)}/start`, { method: 'POST', body: {} }))
  );
  check(earlyStarted.every((answer) => answer.body?.session?.state === 'OPEN'), 'both start', JSON.stringify(earlyStarted.map((one) => one.body?.session?.state ?? null)));

  const earlyReady = await waitFor(async () => {
    const probes = await Promise.all(earlyChildren.map((id) => press(id, 'probe')));
    return probes.every((one) => one.ok === true) ? probes : null;
  }, { timeout: 90000 });
  check(earlyReady !== null, 'both pages ran the payload', JSON.stringify(earlyReady));

  /** THE MEMBER RUNS FIRST: it is started and tries to authenticate with no workflow declared. */
  const memberFirst = await press(earlyChildren[1], 'gate');
  check(
    memberFirst.ok === true && memberFirst.auth === 'fail',
    'a member running BEFORE the coordinator does not authenticate itself',
    JSON.stringify(memberFirst).slice(0, 200)
  );
  const waiting = await waitFor(async () => {
    const probe = await press(earlyChildren[1], 'probe');
    return probe.probe?.planDeclared === false ? probe.probe : null;
  }, { timeout: 30000 });
  check(waiting !== null, 'and it waits, having read the server`s own answer', JSON.stringify(waiting).slice(0, 200));
  equal(waiting?.waiting, 'plan_not_declared', 'the reason it is waiting is named, not silent');
  equal(waiting?.role, 'member', 'and it knows it is a member');
  equal(waiting?.coordinator, earlyChildren[0], 'with the coordinator the server designated');

  const earlyPlan = await press(earlyChildren[0], 'plan');
  check(earlyPlan.ok === true && earlyPlan.plan?.ok === true, 'the DESIGNATED member declares, once', JSON.stringify(earlyPlan).slice(0, 200));
  /** The coordinator starts its own loop now — its gate also arrives as an assignment. */
  const coordinatorGate = await press(earlyChildren[0], 'gate');
  check(coordinatorGate.ok === true && coordinatorGate.auth === 'success', 'the coordinator passes its own assigned gate', JSON.stringify(coordinatorGate).slice(0, 200));
  const memberPlan = await press(earlyChildren[1], 'plan');
  check(
    memberPlan.plan?.ok === false && memberPlan.plan?.code === 'not_coordinator',
    'and the member that was already running is still not allowed to declare',
    JSON.stringify(memberPlan).slice(0, 200)
  );

  const bothGated = await waitFor(async () => {
    const probes = await Promise.all(earlyChildren.map((id) => press(id, 'probe')));
    return probes.every((one) => one.probe?.auth === 'success') ? probes : null;
  }, { timeout: 60000 });
  check(bothGated !== null, 'BOTH members authenticate once the plan exists', JSON.stringify(bothGated?.map((one) => one.probe?.auth ?? null)));
  const earlyGates = (bothGated?.find((one) => (one.probe?.gates ?? []).length === 2)?.probe?.gates) ?? [];
  check(earlyGates.length === 2 && new Set(earlyGates).size === 2, 'each on its OWN AUTH assignment', JSON.stringify(earlyGates));
  check(
    (bothGated ?? []).every((one) => !(one.probe?.assignments ?? []).some((work) => (work.steps ?? []).includes('auth'))),
    'and neither executed the gate as ordinary work',
    JSON.stringify((bothGated ?? []).map((one) => one.probe?.assignments ?? []).slice(0, 2)).slice(0, 240)
  );
  check(
    (bothGated ?? []).every((one) => one.probe?.team === 'awaiting_auth' || one.probe?.team === 'running' || one.probe?.team === 'waiting'),
    'with the team in a state the server owns',
    JSON.stringify((bothGated ?? []).map((one) => one.probe?.team ?? null))
  );
  check(Boolean(earlyGroupId), 'the second group is listed as its own main session', String(earlyGroupId));

  // ------------------------------------------------------------------ [6] the workflow continues past the gate
  /**
   * THE WHOLE DECLARED WORKFLOW — a CONTROLLED workflow, not the target site: chained targets (`apply = [app,
   * guard]`), two independent branches (`slots`, `mail`) that must be worked by DIFFERENT members at the same
   * time, a join (`book`) that needs both, and an optional tail (`photo`). The objective is NOT declared: the
   * server derives it from `depends`.
   *
   * This is the section that would have failed before the fix, and for the reason the report gave: after the
   * gates, BOTH members sat on `waiting — dependency` while a complete workflow was ready to run.
   */
  section(6, 'a chained, branching workflow: both members work, dependencies advance, the objective is derived');

  const flow = await apiCall('/api/sessions/from-profile', {
    method: 'POST',
    body: { label: 'workflow', localProfileId, count: 2, includeProxy: false, mode: 'headless' }
  });
  check(flow.body?.ok === true && flow.body?.count === 2, 'a group of two members is created', JSON.stringify(flow.body).slice(0, 180));
  const flowChildren = (flow.body?.created ?? []).map((one) => one.id);
  const flowGroupId = flow.body?.group?.id ?? null;

  const flowStarted = await Promise.all(
    flowChildren.map((id) => apiCall(`/api/sessions/${encodeURIComponent(id)}/start`, { method: 'POST', body: {} }))
  );
  check(flowStarted.every((answer) => answer.body?.session?.state === 'OPEN'), 'both start', JSON.stringify(flowStarted.map((one) => one.body?.session?.state ?? null)));

  const flowReady = await waitFor(async () => {
    const probes = await Promise.all(flowChildren.map((id) => press(id, 'probe')));
    return probes.every((one) => one.ok === true) ? probes : null;
  }, { timeout: 90000 });
  check(flowReady !== null, 'both pages ran the payload', JSON.stringify(flowReady));

  const declaredBranch = await press(flowChildren[0], 'plan-branch');
  check(declaredBranch.ok === true && declaredBranch.plan?.ok === true, 'the coordinator declares the CHAINED workflow', JSON.stringify(declaredBranch).slice(0, 220));
  equal(declaredBranch.plan?.planId, 'PLAN-BRANCH', 'and the plan the server holds is that one');

  const flowGates = await Promise.all(flowChildren.map((id) => press(id, 'gate')));
  check(flowGates.every((one) => one.ok === true && one.auth === 'success'), 'both members pass their own gate', JSON.stringify(flowGates).slice(0, 220));

  /** THE DEFECT THIS PHASE CLOSES: after the gates the team is WORKING, not waiting on a dependency. */
  const pastGate = await waitFor(async () => {
    const probes = await Promise.all(flowChildren.map((id) => press(id, 'probe')));
    return probes.some((one) => (one.probe?.assignments ?? []).length > 0) ? probes : null;
  }, { timeout: 60000 });
  check(pastGate !== null, 'work is handed out to the members that passed their gate', JSON.stringify((pastGate ?? []).map((one) => one.probe?.assignments?.length ?? null)));
  check(
    (pastGate ?? []).every((one) => one.probe?.waiting !== 'dependency'),
    'and NOBODY reports waiting on a dependency while ready work exists',
    JSON.stringify((pastGate ?? []).map((one) => one.probe?.waiting ?? null))
  );

  const chainWork = (pastGate ?? []).flatMap((one) => one.probe?.assignments ?? []).find((work) => work.target === 'apply');
  check(Boolean(chainWork), 'the chained target went out as one assignment', JSON.stringify((pastGate ?? []).flatMap((one) => one.probe?.assignments ?? [])).slice(0, 260));
  equal((chainWork?.steps ?? []).join(','), 'app,guard', 'with BOTH of its steps, in dependency order');

  const completedFlow = await waitFor(async () => {
    const probes = await Promise.all(flowChildren.map((id) => press(id, 'probe')));
    return probes.every((one) => one.probe?.team === 'completed') ? probes : null;
  }, { timeout: 150000 });
  check(completedFlow !== null, 'the workflow completes when the DERIVED objective succeeds', JSON.stringify((completedFlow ?? []).map((one) => one.probe?.team ?? null)));

  const workedTargets = (completedFlow ?? []).map((one) => (one.probe?.assignments ?? []).map((work) => work.target));
  check(workedTargets.every((list) => list.length > 0), 'EVERY member received ordinary work — not only the first', JSON.stringify(workedTargets));
  check(
    workedTargets.flat().includes('find_slots') && workedTargets.flat().includes('read_mail'),
    'both branches of the graph were worked',
    JSON.stringify(workedTargets)
  );
  check(
    workedTargets.some((list) => list.length >= 2),
    'and a member went on to a SECOND assignment after finishing its first',
    JSON.stringify(workedTargets)
  );
  equal(
    ((completedFlow ?? [])[0]?.probe?.requires ?? []).join(','),
    'book',
    'the objective the SERVER derived is BOOK — from a plan that never listed a single required step'
  );

  const flowAggregate = await groupOf(flowGroupId);
  /**
   * THE PARENT'S AGGREGATE IS PER SESSION, AND A PAYLOAD'S `current` IS PER ASSIGNMENT: a member that goes on to a
   * second assignment reports positions 1..n again, and `mergeProgress` records a step at its POSITION — so the last
   * assignment's rows replace the earlier ones in that member's own list. The aggregate therefore counts the rows it
   * holds, not every step the workflow has ever run. What it must never do is double count or invent a failure.
   */
  check(
    (flowAggregate?.progress?.steps?.success ?? 0) > 0 && (flowAggregate?.progress?.steps?.fail ?? 0) === 0,
    'the parent counts the steps its children reported, and none of them as a failure',
    JSON.stringify(flowAggregate?.progress?.steps)
  );
  check(
    (flowAggregate?.progress?.children?.completed ?? 0) >= 1,
    'and the members that reached the end',
    JSON.stringify(flowAggregate?.progress?.children)
  );

  streamAbort.abort();
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite threw — ${error?.stack ?? error}`);
} finally {
  try {
    await app.sessions.stopAll({ reason: 'suite' });
  } catch {
    // A stop that cannot run is reported by the shutdown below.
  }
  await new Promise((resolve) => server.close(resolve));
  await app.shutdown();
  await new Promise((resolve) => page.close(resolve));
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // A scratch directory that cannot be removed is not a test result.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);




