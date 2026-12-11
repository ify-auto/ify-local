/**
 * Unit test: SESSION GROUPS — a batch creation, automatic proxy allocation, and the parent that holds them.
 *
 * WHAT IS REAL HERE: the application, the HTTP server, SQLite (migrations 1-20), the session manager, the
 * proxy component and the per-session browser profile directories. WHAT IS NOT: Chrome. Creating a session
 * establishes its profile directory but launches nothing, so every rule about CREATION, allocation,
 * persistence and group-wide control can be asserted without a browser process.
 *
 * It pins the promises of the feature:
 *
 *   1. one creation operation can produce one session (exactly as before: no parent) or several under ONE
 *      parent container, each with its own identity and its own Chrome profile directory;
 *   2. with proxies included, every child gets a DIFFERENT proxy, reserved atomically by the server;
 *   3. too few proxies is a structured `insufficient_proxies` refusal that creates NOTHING;
 *   4. an impossible count is refused by name, and two concurrent creations cannot share a proxy;
 *   5. a failure part-way through rolls the whole batch back — no row, no profile directory, no reservation;
 *   6. the parent and its children survive a restart, and a standalone session still behaves as it always did;
 *   7. the parent's counts are DERIVED from its children, and a parent-wide operation touches only its own
 *      children.
 *
 * Run with: node test/unit/session-groups.test.js
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-session-groups-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'session-groups.db');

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

/** The directory a session's browser profile lives in, as the manager lays it out. */
const profileDir = (sessionId) => join(scratch, 'chrome-profiles', sessionId);

/**
 * Marks one session as RUNNING, as the manager sees it.
 *
 * The manager reads a child's state through `groupStatus()`, which is a reading of the child's own `status()` —
 * and `isOpen` is a getter on the real class. So a test says "this one is running" by answering as a running
 * session would, and `restore()` puts the real snapshot back.
 */
const asRunning = (session) => {
  const real = session.status.bind(session);
  session.status = () => ({ ...real(), state: 'OPEN', open: true });
  return () => {
    session.status = real;
  };
};

/** The sessions this process holds in memory, by id — the collection `GET /api/sessions` returns. */
const liveIds = () => (app.sessions.status().sessions ?? []).map((session) => session.id);

try {
  const profile = (await call('POST', '/api/profiles', { label: 'Groups', gmail: 'groups@gmail.com' })).body?.profile;
  check(Boolean(profile?.id), 'a local profile exists to create sessions for', String(profile?.id));

  // ---------------------------------------------------------------- [1] one session = no parent
  section(1, 'a single session is created exactly as it always was — no parent container');

  /**
   * `includeProxy: false` IS SPELLED OUT: the backend's default is now "include proxies" (the same default the
   * panel's dialog opens with), so a session that must run direct says so. This is the honest shape of that default
   * — an operator asking for a proxy-less session passes `false`, and an installation with no pool is never
   * surprised by a creation that silently needs one.
   */
  const single = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    label: 'single',
    includeProxy: false
  });
  check(single.status === 201, 'one session is created', String(single.status));
  check(Number(single.body?.count) === 1, 'and the answer says one', String(single.body?.count));
  check(
    single.body?.group === null || single.body?.group === undefined,
    'with NO parent container',
    JSON.stringify(single.body?.group ?? null)
  );
  check(single.body?.created?.[0]?.groupId === null, 'and no group id on the session', String(single.body?.created?.[0]?.groupId));
  check(existsSync(profileDir(single.body?.created?.[0]?.id)), 'it owns its own Chrome profile directory');

  // ---------------------------------------------------------------- [2] a batch = one parent
  section(2, 'several sessions are created under ONE parent, each with its own identity and profile');

  const batch = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    label: 'batch of three',
    count: 3,
    includeProxy: false
  });
  check(batch.status === 201, 'the batch is created', String(batch.status));
  check(Number(batch.body?.count) === 3, 'three children', String(batch.body?.count));
  const group = batch.body?.group ?? null;
  check(Boolean(group?.id) && String(group.id).startsWith('GROUP-'), 'with ONE parent container', String(group?.id));
  check(group?.label === 'batch of three', 'carrying the label', String(group?.label));
  check(group?.includeProxy === false, 'and saying no proxies were included', String(group?.includeProxy));

  const children = batch.body?.created ?? [];
  check(children.length === 3, 'three session records came back', String(children.length));
  check(
    children.every((session) => session.groupId === group.id),
    'every child names the same parent',
    JSON.stringify(children.map((session) => session.groupId))
  );
  check(new Set(children.map((session) => session.id)).size === 3, 'each has its own identity');
  check(children.every((session) => existsSync(profileDir(session.id))), 'and its own Chrome profile directory');
  check(children.every((session) => session.proxyId === null), 'and none of them has a proxy (none was asked for)');

  const listed = await call('GET', '/api/sessions');
  const listedGroup = (listed.body?.groups ?? []).find((entry) => entry.id === group.id);
  check(Boolean(listedGroup), 'the parent is in the collection', JSON.stringify(listed.body?.groups?.map((entry) => entry.id)));
  check(listedGroup?.counts?.total === 3, 'with three children counted', JSON.stringify(listedGroup?.counts));
  check(
    (listedGroup?.children ?? []).every((child) => child.groupId === group.id),
    'and every child reported under it'
  );

  // ---------------------------------------------------------------- [3] not enough proxies
  section(3, 'a proxy-enabled batch with too few proxies is REFUSED, and creates nothing');

  const before = liveIds();
  const groupsBefore = (await call('GET', '/api/session-groups')).body?.groups?.length ?? 0;

  const tooMany = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    includeProxy: true,
    count: 2
  });
  check(tooMany.status === 409, 'the creation is refused', String(tooMany.status));
  check(tooMany.body?.error === 'insufficient_proxies', 'with `insufficient_proxies`', String(tooMany.body?.error));
  check(tooMany.body?.requested === 2, 'the requested count is reported', String(tooMany.body?.requested));
  check(tooMany.body?.available === 0, 'the available count is reported', String(tooMany.body?.available));
  check(
    /Cannot create 2 sessions/.test(tooMany.body?.message ?? ''),
    'and the sentence names both numbers',
    tooMany.body?.message ?? ''
  );
  check(liveIds().length === before.length, 'NO session was created', `${before.length} -> ${liveIds().length}`);
  check(
    ((await call('GET', '/api/session-groups')).body?.groups?.length ?? 0) === groupsBefore,
    'and no parent container was left behind'
  );

  // ---------------------------------------------------------------- [4] unique proxies
  section(4, 'a proxy-enabled batch reserves ONE DISTINCT proxy per child — atomically');

  const pool = [];
  for (const port of [9501, 9502, 9503]) {
    const added = await call('POST', '/api/proxies', { url: `http://127.0.0.1:${port}`, label: `Egress ${port}` });
    pool.push(added.body?.proxy);
  }
  check(pool.every(Boolean), 'three proxies are stored', JSON.stringify(pool.map((proxy) => proxy?.id)));

  const proxied = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    includeProxy: true,
    count: 3,
    label: 'proxied'
  });
  check(proxied.status === 201, 'the batch is created', String(proxied.status));
  const proxiedChildren = proxied.body?.created ?? [];
  const assigned = proxiedChildren.map((session) => session.proxyId);
  check(assigned.every(Boolean), 'every child has a proxy', JSON.stringify(assigned));
  check(new Set(assigned).size === 3, 'and no two children share one', JSON.stringify(assigned));
  check(
    assigned.every((id) => pool.some((proxy) => proxy.id === id)),
    'each is a proxy from the pool',
    JSON.stringify(assigned)
  );

  const owners = (await call('GET', '/api/proxies')).body?.owners ?? [];
  check(
    assigned.every((id) => owners.some((entry) => entry.proxyId === id && entry.sessionId)),
    'and each reservation is bound to the session that holds it',
    JSON.stringify(owners)
  );

  // The pool is now exhausted: one more proxied session must be refused.
  const exhausted = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    includeProxy: true,
    count: 1
  });
  check(
    exhausted.status === 409 && exhausted.body?.error === 'insufficient_proxies',
    'with the pool spent, one more is refused',
    JSON.stringify(exhausted.body?.error)
  );
  check(exhausted.body?.available === 0, 'naming zero available', String(exhausted.body?.available));

  // ---------------------------------------------------------------- [5] counts are validated
  section(5, 'the requested count is validated — and there is NO ceiling');

  /**
   * ONLY A NON-COUNT IS REFUSED.
   *
   * The old `1..10` ceiling is gone: eleven, twelve or a hundred are the operator's business. What is refused is
   * something that is not a session count at all — zero, a negative, a fraction, a word, or a number so large it is
   * not a safe integer — and the refusal says which (`invalid_count`, with `requested`).
   */
  for (const [count, label] of [
    [0, 'zero'],
    [-3, 'a negative'],
    ['many', 'a word'],
    [2.5, 'a fraction'],
    [1e21, 'an unsafe integer']
  ]) {
    const refused = await call('POST', '/api/sessions/from-profile', {
      localProfileId: profile.id,
      count,
      includeProxy: false
    });
    check(
      refused.status === 409 && refused.body?.error === 'invalid_count',
      `${label} is refused with \`invalid_count\``,
      `${refused.status} ${JSON.stringify(refused.body?.error)}`
    );
    check(
      /\b1 or more\b/.test(String(refused.body?.message)),
      'and the refusal states the ONE rule that applies',
      String(refused.body?.message)
    );
    check(
      refused.body?.limit === undefined,
      'with NO ceiling to explain',
      JSON.stringify(refused.body?.limit)
    );
  }

  // ...AND TWELVE IS ACCEPTED, with the count the operator asked for — never a silently smaller batch.
  const twelve = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    label: 'twelve',
    count: 12,
    includeProxy: false,
    mode: 'headless'
  });
  check(twelve.status === 201, 'a count of TWELVE is created', `${twelve.status} ${JSON.stringify(twelve.body?.error)}`);
  check(Number(twelve.body?.count) === 12, 'and twelve is what was created', String(twelve.body?.count));
  check(
    (twelve.body?.created ?? []).length === 12,
    'with a record for every one of them',
    String((twelve.body?.created ?? []).length)
  );
  check(
    (twelve.body?.created ?? []).every((session) => session.mode === 'headless'),
    'each created headless, as the default asks',
    JSON.stringify((twelve.body?.created ?? []).map((session) => session.mode).slice(0, 3))
  );
  for (const session of twelve.body?.created ?? []) await call('DELETE', `/api/sessions/${session.id}`);

  const explicitWithBatch = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    count: 2,
    proxyId: pool[0].id
  });
  check(
    explicitWithBatch.status === 409 && explicitWithBatch.body?.error === 'invalid_count',
    'an exact proxy cannot be given to several sessions',
    JSON.stringify(explicitWithBatch.body?.error)
  );

  // ---------------------------------------------------------------- [6] concurrency
  section(6, 'two concurrent creations can never be handed the same proxy');

  // Free the pool by deleting the proxied batch's children, then race two creations for it.
  for (const session of proxiedChildren) await call('DELETE', `/api/sessions/${session.id}`);
  const freedOwners = (await call('GET', '/api/proxies')).body?.owners ?? [];
  check(freedOwners.length === 0, 'deleting the children released every reservation', JSON.stringify(freedOwners));

  const [left, right] = await Promise.all([
    call('POST', '/api/sessions/from-profile', { localProfileId: profile.id, includeProxy: true, count: 2 }),
    call('POST', '/api/sessions/from-profile', { localProfileId: profile.id, includeProxy: true, count: 2 })
  ]);
  const winners = [left, right].filter((answer) => answer.status === 201);
  const losers = [left, right].filter((answer) => answer.status !== 201);
  check(winners.length === 1, 'exactly ONE of the two concurrent creations succeeds', `${left.status}/${right.status}`);
  check(
    losers.length === 1 && ['insufficient_proxies', 'creation_in_progress'].includes(losers[0].body?.error),
    'and the other is refused by name',
    JSON.stringify(losers[0]?.body?.error)
  );

  const winnerProxies = (winners[0]?.body?.created ?? []).map((session) => session.proxyId);
  check(new Set(winnerProxies).size === winnerProxies.length, 'the winner holds distinct proxies', JSON.stringify(winnerProxies));
  const afterRace = (await call('GET', '/api/proxies')).body?.owners ?? [];
  const perProxy = afterRace.filter((entry) => winnerProxies.includes(entry.proxyId));
  check(perProxy.length === winnerProxies.length, 'each of them is reserved exactly once', JSON.stringify(perProxy));

  // ---------------------------------------------------------------- [7] rollback
  section(7, 'a failure part-way through a batch leaves NOTHING behind');

  const profileForRollback = (await call('POST', '/api/profiles', { label: 'Rollback', gmail: 'rollback@gmail.com' }))
    .body?.profile;
  const beforeRollback = liveIds().length;
  const groupsBeforeRollback = (await call('GET', '/api/session-groups')).body?.groups?.length ?? 0;

  // The SECOND child of the batch is refused, exactly as a profile that disappeared mid-batch would be: the
  // rollback path is the same one for every kind of partial failure.
  const originalCreate = app.sessions.create.bind(app.sessions);
  let createCalls = 0;
  app.sessions.create = (input = {}) => {
    createCalls += 1;
    if (createCalls === 2) return { ok: false, error: 'profile_not_found', message: 'That profile does not exist.' };
    return originalCreate(input);
  };

  let rolledBack = null;
  try {
    rolledBack = await call('POST', '/api/sessions/from-profile', {
      localProfileId: profileForRollback.id,
      count: 3,
      label: 'rollback',
      includeProxy: false
    });
  } finally {
    app.sessions.create = originalCreate;
  }

  check(rolledBack.status === 409, 'the batch is refused', String(rolledBack.status));
  check(rolledBack.body?.rolledBack === true, 'and says it was rolled back', String(rolledBack.body?.rolledBack));
  check(rolledBack.body?.error === 'profile_not_found', 'with the child’s own reason', String(rolledBack.body?.error));
  check(rolledBack.body?.failedAt?.index === 1, 'and the index that failed', JSON.stringify(rolledBack.body?.failedAt));
  check(
    (rolledBack.body?.results ?? []).some((entry) => entry.ok === true),
    'the attempt reports what it did create',
    JSON.stringify(rolledBack.body?.results)
  );
  check(liveIds().length === beforeRollback, 'NO session of the batch survived', `${beforeRollback} -> ${liveIds().length}`);
  check(
    ((await call('GET', '/api/session-groups')).body?.groups?.length ?? 0) === groupsBeforeRollback,
    'and its parent container is gone'
  );
  const orphan = rolledBack.body?.results
    ?.filter((entry) => entry.ok === true && entry.sessionId)
    .map((entry) => entry.sessionId)
    .filter((id) => existsSync(profileDir(id)));
  check((orphan ?? []).length === 0, 'and no orphan Chrome profile directory was left behind', JSON.stringify(orphan));

  // ---------------------------------------------------------------- [8] persistence
  section(8, 'the parent and its children survive a restart; a standalone session stays standalone');

  const batchChildIds = children.map((session) => session.id);

  app.shutdown && (await app.shutdown());
  const db = await import('../../src/sqlite/index.js');
  db.close();

  const restarted = createApplication({ sessionRecoveryMs: 0, serverApi: authorizedApi() });
  await authorize(restarted, { profileId: null });

  const afterRestart = restarted.sessions.status();
  const restartedGroup = (afterRestart.groups ?? []).find((entry) => entry.id === group.id);
  check(Boolean(restartedGroup), 'the parent is still there after the restart', JSON.stringify((afterRestart.groups ?? []).map((g) => g.id)));
  check(
    (restartedGroup?.children ?? []).length === 3,
    'with all three children associated to it',
    JSON.stringify((restartedGroup?.children ?? []).map((child) => child.id))
  );
  check(
    (restartedGroup?.children ?? []).every((child) => batchChildIds.includes(child.id)),
    'and they are the SAME children',
    JSON.stringify((restartedGroup?.children ?? []).map((child) => child.id))
  );
  check(
    (restartedGroup?.children ?? []).every((child) => child.stored === true),
    'which this process has not loaded yet (only the rows survive)'
  );

  const restartedSingle = restarted.sessions.create({ localProfileId: profile.id, label: 'after restart' });
  check(restartedSingle.ok === true, 'a new standalone session can still be created', JSON.stringify(restartedSingle.error ?? ''));
  check(restartedSingle.session?.groupId === null, 'with no parent, exactly as before');

  // ---------------------------------------------------------------- [9] derived counts + controls
  section(9, 'the parent’s counts are DERIVED from its children, and its controls act on its children only');

  const managed = restarted.sessions.group(group.id);
  check(managed?.counts?.total === 3, 'three children are counted', JSON.stringify(managed?.counts));
  check(managed?.counts?.running === 0, 'none is running', JSON.stringify(managed?.counts));
  // The previous process STOPPED every session when it shut down, so the rows say STOP — and the parent, being
  // derived from them, says the same thing. That is the whole point of never storing a parent status.
  check(managed?.counts?.stopped === 3, 'all three rows are STOP after the shutdown', JSON.stringify(managed?.counts));
  check(managed?.state === 'stopped', 'so the parent reports exactly that', String(managed?.state));

  // THE CHILDREN OF *THIS* GROUP, as the server resolves them — the only ids a group operation may touch.
  check(
    (managed?.children ?? []).every((child) => batchChildIds.includes(child.id)),
    'the group only ever names its own children',
    JSON.stringify((managed?.children ?? []).map((child) => child.id))
  );

  const unknown = await restarted.sessions.startGroup('GROUP-NOT-A-GROUP');
  check(unknown.ok === false && unknown.error === 'unknown_group', 'an unknown parent is refused by name', String(unknown.error));

  // A SECOND, LIVE BATCH to drive the controls with: created by THIS process, so its children are in the
  // registry. Their `start`/`stop` are stubbed (no Chrome in this suite) — everything else is the real path.
  const controlGroup = await restarted.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'controls',
    count: 3,
    includeProxy: false
  });
  check(controlGroup.ok === true, 'a second batch is created for the control tests', String(controlGroup.error ?? ''));
  const controlIds = (controlGroup.created ?? []).map((session) => session.id);

  /** When each child was ASKED to start — the order proves the starts are issued together, not one by one. */
  const asked = [];
  const started = [];
  for (const childId of controlIds) {
    const session = restarted.sessions.get(childId);
    if (!session) continue;
    session.start = async () => {
      asked.push({ childId, at: Date.now() });
      // A SLOW child: the first one takes 60ms to come up. If the manager waited for it before asking the next,
      // the other two would be issued after that delay.
      await new Promise((resolve) => setTimeout(resolve, asked.length === 1 ? 60 : 0));
      started.push(childId);
      return { ok: true, url: 'https://example.test/' };
    };
    session.stop = async () => ({ ok: true, sessionId: childId });
  }

  const startAll = await restarted.sessions.startGroup(controlGroup.group.id);
  check(startAll.ok === true, 'start all succeeds', JSON.stringify(startAll.error ?? ''));
  check(startAll.started === 3, 'and started three children', String(startAll.started));
  check(started.length === 3, 'each child was asked exactly once', String(started.length));
  check(new Set(started).size === 3, 'and no child twice');
  check(
    (startAll.results ?? []).every((entry) => controlIds.includes(entry.sessionId)),
    'reporting only the children of THIS parent',
    JSON.stringify((startAll.results ?? []).map((entry) => entry.sessionId))
  );

  // CONCURRENCY, measured: all three starts were ISSUED before the first one finished (it takes 60ms).
  const spread = asked.length === 3 ? asked[2].at - asked[0].at : Number.NaN;
  check(spread < 60, 'the starts are issued together — a slow child does not delay the others', `${spread}ms spread`);

  // A CHILD THAT IS ALREADY OPEN IS NOT STARTED AGAIN. (The snapshot the manager reads is `groupStatus`, which
  // recomputes from the sessions, so the stub's own state is what it sees.)
  const openChild = controlIds[0];
  asked.length = 0;
  const realStatus = restarted.sessions.get(openChild).status.bind(restarted.sessions.get(openChild));
  restarted.sessions.get(openChild).status = () => ({ ...realStatus(), state: 'OPEN' });
  const again = await restarted.sessions.startGroup(controlGroup.group.id);
  check(asked.length === 2, 'an already-running child is not asked to start', String(asked.length));
  check(
    (again.results ?? []).some((entry) => entry.sessionId === openChild && entry.skipped === true),
    'and it is reported as skipped, not as a start',
    JSON.stringify((again.results ?? []).filter((entry) => entry.sessionId === openChild))
  );
  restarted.sessions.get(openChild).status = realStatus;

  const stopAll = await restarted.sessions.stopGroup(controlGroup.group.id);
  check(stopAll.ok === true, 'stop succeeds', JSON.stringify(stopAll.error ?? ''));
  check(stopAll.total === 3, 'and reports every child', String(stopAll.total));

  // A CHILD THAT REFUSES DOES NOT STOP THE OTHERS, and its reason travels in the result.
  const failing = restarted.sessions.get(controlIds[2]);
  const realStart = failing.start.bind(failing);
  failing.start = async () => ({ ok: false, error: 'no_target', message: 'the manifest declares no target', sessionId: controlIds[2] });
  asked.length = 0;
  const partial = await restarted.sessions.startGroup(controlGroup.group.id);
  check(partial.ok === false, 'the operation reports that not every child started', String(partial.ok));
  check(partial.started === 2 && partial.failed === 1, 'two started and one did not', JSON.stringify({ started: partial.started, failed: partial.failed }));
  check(asked.length === 2, 'and the two others were still asked to start', String(asked.length));
  check(
    (partial.results ?? []).some((entry) => entry.sessionId === controlIds[2] && entry.error === 'no_target'),
    'the refusal is named per child, with its reason',
    JSON.stringify((partial.results ?? []).filter((entry) => entry.sessionId === controlIds[2]))
  );
  check(
    partial.results?.length === 3,
    'and every child of the parent is accounted for',
    JSON.stringify((partial.results ?? []).map((entry) => entry.sessionId))
  );
  failing.start = realStart;

  // THE RESULT IS PUBLISHED AS A FRAME the panel listens to (`session.group.result`), not only returned.
  const frames = [];
  const unsubscribeFrames = restarted.sessions.subscribe((event) => {
    if (event.type === 'session.group.result') frames.push(event);
  });
  await restarted.sessions.startGroup(controlGroup.group.id);
  unsubscribeFrames();
  check(frames.length === 1, 'exactly one result frame per operation', String(frames.length));
  check(frames[0]?.groupId === controlGroup.group.id, 'naming the parent', String(frames[0]?.groupId));
  check(frames[0]?.result?.operation === 'start', 'and the operation it reports', String(frames[0]?.result?.operation));
  check(
    Array.isArray(frames[0]?.result?.results) && frames[0].result.results.length === 3,
    'with a row per child, so the panel can report each one',
    JSON.stringify((frames[0]?.result?.results ?? []).map((entry) => entry.sessionId))
  );

  // A SECOND OPERATION WHILE ONE RUNS IS REFUSED, not queued — and the first is ACCEPTED immediately.
  const firstOp = await restarted.sessions.startGroup(controlGroup.group.id, { wait: false });
  const secondOp = await restarted.sessions.startGroup(controlGroup.group.id, { wait: false });
  check(
    firstOp?.accepted === true,
    'the first operation is accepted immediately (it does not wait for the browsers)',
    JSON.stringify(firstOp?.accepted)
  );
  check(secondOp?.ok === false && secondOp?.error === 'group_busy', 'and a second one is refused as busy', String(secondOp?.error));
  await new Promise((resolve) => setTimeout(resolve, 150));

  // NO PARENT-LEVEL ROTATION EXISTS ANY MORE: a rotation is the payload's ask for ONE child.
  check(
    typeof restarted.sessions.rotateGroupProxies === 'undefined',
    'the manager exposes no parent-level rotation',
    typeof restarted.sessions.rotateGroupProxies
  );

  // The FIRST group is untouched by any of that: its children are still the batch's own.
  const untouched = restarted.sessions.group(group.id);
  check(
    (untouched?.children ?? []).length === 3 &&
      (untouched?.children ?? []).every((child) => batchChildIds.includes(child.id)),
    'a group-wide operation on one parent never touches another parent’s children',
    JSON.stringify((untouched?.children ?? []).map((child) => child.id))
  );

  // ---------------------------------------------------------------- [9.7] STOP ALWAYS WINS
  section(9.7, 'a Stop cancels a child whose START IS STILL IN FLIGHT, and stops only its own parent');

  {
    // ONE child of the control group is mid-launch. Only THIS parent's children may be stopped.
    const startingChild = controlIds[0];

    const joined = restarted.sessions.get(startingChild);
    const realStartingStatus = joined.status.bind(joined);
    joined.status = () => ({ ...realStartingStatus(), state: 'IDLE', transition: 'starting' });

    // Record every stop this parent issues, so the list shows exactly who was stopped and with what force.
    const stops = [];
    const realStop = joined.stop;
    joined.stop = async (options = {}) => {
      stops.push({ id: startingChild, force: options?.force === true });
      return { ok: true, sessionId: startingChild, state: 'STOP' };
    };
    const restore = controlIds
      .filter((id) => id !== startingChild)
      .map((id) => {
        const child = restarted.sessions.get(id);
        if (!child) return () => {};
        const original = child.stop;
        child.stop = async (options = {}) => {
          stops.push({ id, force: options?.force === true });
          return original.call(child, options);
        };
        return () => {
          child.stop = original;
        };
      });

    const answer = await restarted.sessions.stopGroup(controlGroup.group.id);

    check(answer.ok === true, 'the group Stop succeeds', JSON.stringify(answer.error ?? ''));
    check(
      stops.some((entry) => entry.id === startingChild && entry.force === true),
      'a child whose start is still in flight is CANCELLED with force',
      JSON.stringify(stops)
    );
    check(
      stops.every((entry) => controlIds.includes(entry.id)),
      'and ONLY children of THIS parent were stopped — another group is untouched',
      JSON.stringify(stops.map((entry) => entry.id))
    );
    check(
      (answer.results ?? []).every((entry) => controlIds.includes(entry.sessionId)),
      "reporting only THIS parent's children",
      JSON.stringify((answer.results ?? []).map((entry) => entry.sessionId))
    );

    delete joined.stop;
    for (const undo of restore) undo();
    joined.status = realStartingStatus;
  }

  // ---------------------------------------------------------------- [9.8] STOP PREEMPTS A START
  section(9.8, 'a Stop PREEMPTS a group start that is still opening children — the operator always wins');

  {
    const groupId = controlGroup.group.id;
    const ids = controlIds;

    /**
     * A START IS IN FLIGHT, holding the group lock, and two children are "coming up":
     *
     *   - the first is ALREADY at its `starting` checkpoint, so the first sweep can cancel it;
     *   - the second still looks STOPPED at that moment and only reaches `starting` a moment later — the race a
     *     single snapshot loses, which is what used to leave a browser opening behind the operator's Stop.
     */
    const early = restarted.sessions.get(ids[1]);
    const realEarlyStatus = early.status.bind(early);
    early.status = () => ({ ...realEarlyStatus(), state: 'IDLE', transition: 'starting' });

    const late = restarted.sessions.get(ids[2]);
    const realLateStatus = late.status.bind(late);
    let lateStarting = false;
    late.status = () => ({
      ...realLateStatus(),
      state: lateStarting ? 'IDLE' : 'STOP',
      transition: lateStarting ? 'starting' : null
    });

    const stopped = [];
    const undos = [early, late].map((child) => {
      const original = child.stop;
      child.stop = async (options = {}) => {
        stopped.push({ id: child.id, force: options?.force === true });
        return { ok: true, sessionId: child.id, state: 'STOP' };
      };
      return () => {
        child.stop = original;
      };
    });
    // The starts only have to be IN FLIGHT; they must never reach a browser in this suite.
    const startUndos = ids.map((id) => {
      const child = restarted.sessions.get(id);
      if (!child) return () => {};
      const original = child.start;
      child.start = async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { ok: true, sessionId: id };
      };
      return () => {
        child.start = original;
      };
    });

    const inFlight = await restarted.sessions.startGroup(groupId, { wait: false });
    check(inFlight?.accepted === true, 'a group start is accepted and running', JSON.stringify(inFlight?.error ?? ''));

    // The late child reaches its checkpoint WHILE the stop is sweeping.
    const lateTimer = setTimeout(() => {
      lateStarting = true;
    }, 30);

    const stopWhileStarting = await restarted.sessions.stopGroup(groupId);
    clearTimeout(lateTimer);

    check(
      stopWhileStarting?.ok === true,
      'the Stop is SERVED, not refused as `group_busy` — it outranks the start',
      JSON.stringify(stopWhileStarting?.error ?? '')
    );
    check(
      stopWhileStarting?.error !== 'group_busy',
      'and the in-flight start never refuses it',
      String(stopWhileStarting?.error)
    );
    check(
      stopped.some((entry) => entry.id === ids[1] && entry.force === true),
      'a child already STARTING is cancelled with force',
      JSON.stringify(stopped)
    );
    check(
      stopped.some((entry) => entry.id === ids[2] && entry.force === true),
      'and a child that only STARTED during the sweep is caught too — that is the race a single snapshot loses',
      JSON.stringify(stopped)
    );
    check(
      (stopWhileStarting?.results ?? []).every((entry) => entry.sessionId !== ids[2] || entry.skipped !== true),
      'the late child is reported as STOPPED, not as skipped',
      JSON.stringify((stopWhileStarting?.results ?? []).filter((entry) => entry.sessionId === ids[2]))
    );
    check(
      (stopWhileStarting?.results ?? []).filter((entry) => ids.includes(entry.sessionId)).length === 3,
      'every child is reported exactly once',
      JSON.stringify((stopWhileStarting?.results ?? []).map((entry) => entry.sessionId))
    );

    // NOTHING STARTS INSIDE A STOP THAT IS RUNNING: the group is held while the sweep is in flight.
    const secondStop = await restarted.sessions.stopGroup(groupId, { wait: false });
    check(secondStop?.accepted === true, 'a further stop is accepted while the children are settled', String(secondStop?.error));
    const refusedStart = await restarted.sessions.start(ids[0]);
    check(
      refusedStart?.ok === false && refusedStart?.error === 'group_stopping',
      'a start asked for while the group is being stopped is refused by name',
      JSON.stringify(refusedStart)
    );

    // AND THE GROUP IS FREE AGAIN AFTERWARDS: the lock the stop took is released, so the operator can act on it.
    await new Promise((resolve) => setTimeout(resolve, 600));
    const afterStop = await restarted.sessions.stopGroup(groupId);
    check(afterStop?.ok === true, 'a later operation is not refused as busy', String(afterStop?.error));

    for (const undo of [...undos, ...startUndos]) undo();
    early.status = realEarlyStatus;
    late.status = realLateStatus;
  }

  // ---------------------------------------------------------------- [10] delete
  section(10, 'a delete stops first, removes every child, and only then the parent');

  const doomed = await restarted.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'doomed',
    count: 2,
    includeProxy: false
  });
  check(doomed.ok === true, 'a group to delete is created', String(doomed.error ?? ''));
  const doomedIds = (doomed.created ?? []).map((session) => session.id);
  check(doomedIds.every((id) => existsSync(profileDir(id))), 'each child owns a Chrome profile directory');

  const stopOrder = [];
  const restoreDoomed = [];
  for (const childId of doomedIds) {
    const session = restarted.sessions.get(childId);
    if (!session) continue;
    // RUNNING, so the delete has to stop it first — and its own stop is what records the order.
    restoreDoomed.push(asRunning(session));
    session.stop = async () => {
      stopOrder.push(childId);
      return { ok: true, sessionId: childId };
    };
  }

  const deleted = await restarted.sessions.deleteGroup(doomed.group.id);
  check(deleted.ok === true, 'the delete succeeds', JSON.stringify(deleted.error ?? ''));
  // BOTH children were stopped before anything was removed. (`remove()` stops a session again as part of its own
  // lifecycle, which is why the list can hold each id more than once — the STOP PHASE is what this asserts.)
  check(
    new Set(stopOrder).size === 2 && doomedIds.every((id) => stopOrder.includes(id)),
    'both running children were stopped first',
    JSON.stringify(stopOrder)
  );
  check(
    stopOrder.length >= 2 && new Set(stopOrder.slice(0, 2)).size === 2,
    'and the stop phase covered both of them before any removal',
    JSON.stringify(stopOrder.slice(0, 2))
  );
  check(deleted.stopped === 2 && deleted.deleted === 2, 'and both were then removed', JSON.stringify(deleted));
  check(
    doomedIds.every((id) => restarted.sessions.get(id) === null),
    'no child remains in the registry',
    JSON.stringify(doomedIds.map((id) => Boolean(restarted.sessions.get(id))))
  );
  check(
    doomedIds.every((id) => !existsSync(profileDir(id))),
    'and each Chrome profile directory is gone with it',
    JSON.stringify(doomedIds.map((id) => existsSync(profileDir(id))))
  );
  check(restarted.sessions.group(doomed.group.id) === null, 'the parent record is gone');
  check(
    (restarted.sessions.group(group.id)?.children ?? []).length === 3,
    'and an unrelated group still has all of its children'
  );

  // A CHILD THAT CANNOT BE STOPPED ABORTS THE DELETE — the parent is never left with an orphan.
  const stubborn = await restarted.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'stubborn',
    count: 2,
    includeProxy: false
  });
  const stubbornIds = (stubborn.created ?? []).map((session) => session.id);
  const stubbornChild = restarted.sessions.get(stubbornIds[0]);
  if (stubbornChild) {
    asRunning(stubbornChild);
    stubbornChild.stop = async () => ({ ok: false, error: 'session_busy', message: 'a stop is already in progress' });
  }
  const refusedDelete = await restarted.sessions.deleteGroup(stubborn.group.id);
  check(refusedDelete.ok === false, 'the delete is refused', String(refusedDelete.ok));
  check(refusedDelete.error === 'children_still_running', 'because a child is still running', String(refusedDelete.error));
  check(
    (restarted.sessions.group(stubborn.group.id)?.children ?? []).length === 2,
    'and NOTHING was deleted: the parent still holds both children'
  );
  check(existsSync(profileDir(stubbornIds[1])), 'and their profiles are untouched', profileDir(stubbornIds[1]));

  await restarted.shutdown();
} finally {
  try {
    await new Promise((resolve) => listener.close(resolve));
  } catch {
    // Already closed.
  }
  // A Chrome profile directory on Windows can stay locked for a moment after the browser manager let go of it: a
  // temporary directory that cannot be removed must never turn passing assertions into a failed suite.
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
  } catch {
    // Leave it to the operating system's own cleanup.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
