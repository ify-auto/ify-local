/**
 * Integration test: THE REAL PAYLOAD CANDIDATE, LIVE — real server, real Chrome, real bridge, real scheduler.
 *
 * WHAT THIS SUITE IS. `team-live.test.js` drives a FIXTURE child (small, scriptable, with buttons). This one
 * delivers the **actual generated payload** from `spawner/payload/output` (every script, its manifest, its
 * load order) through the **real** payload pipeline — signature, hashes, installation, delivery, injection — and
 * then lets it run in real Chrome pages. Nothing about the payload is stubbed, edited or reordered: the scripts are
 * read byte for byte and the manifest is used as shipped, except for the page it targets (a loopback page is used
 * instead of the live website, because no authorised test account exists here — the target-website leg is reported
 * as blocked, never simulated).
 *
 * WHAT IT PROVES, and what it cannot:
 *
 *   - the candidate's Organizer work is what a member ACTUALLY does: one plan, one designated declarer, a team read
 *     per document, one AUTH assignment per child, AUTH executed only because it was assigned;
 *   - AUTH is NOT reported successful without the site: every child's gate ends `fail`, the members are not
 *     authenticated, and no ordinary assignment is ever handed out (the acceptance rule that matters most);
 *   - stop/remove reconcile a live team without new deliveries and without inventing completion;
 *   - it does NOT prove the website's own answers, because there is no authorised account and no portal here.
 *
 * Run with: node test/integration/team-payload-live.test.js
 * Exit:  0 all checks passed · 1 a check failed · 2 skipped (no Playwright, or no candidate payload)
 */
import { createHash, generateKeyPairSync, sign as edSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..', '..');
const CANDIDATE = join(ROOT, 'spawner', 'payload', 'output');

let pass = 0;
let fail = 0;
const SKIP = 2;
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
const show = (value) => {
  const text = JSON.stringify(value);
  return (text === undefined ? String(value) : text).slice(0, 300);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(probe, { timeout = 90000, every = 150 } = {}) {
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
if (!existsSync(join(CANDIDATE, 'manifest.json'))) {
  console.log(`  SKIP  no generated payload at ${CANDIDATE}`);
  process.exit(SKIP);
}

const scratch = mkdtempSync(join(tmpdir(), 'ify-team-payload-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'team-payload.db');

const { createApplication } = await import('../../src/app.js');
const { createLocalServer } = await import('../../src/server.js');
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');

/** THE CANDIDATE, byte for byte: its manifest and every script it names, in its own order. */
const shipped = JSON.parse(readFileSync(join(CANDIDATE, 'manifest.json'), 'utf8'));
const order = [...(shipped.pages?.[0]?.script ?? [])];
const scriptText = new Map(order.map((name) => [name, readFileSync(join(CANDIDATE, `${name}.js`), 'utf8')]));

check(order.length >= 20, 'the candidate manifest names its scripts', String(order.length));
check(
  order.every((name) => scriptText.get(name)?.length > 0),
  'and every one of them exists in the package',
  order.filter((name) => !scriptText.get(name)).join(',')
);

/** A loopback document: the only page these children open. Never a real website. */
const page = createServer((req, res) => {
  if (req.url === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end('<!doctype html><html><head><title>payload-live</title></head><body><h1>payload-live</h1></body></html>');
});
await new Promise((done) => page.listen(0, '127.0.0.1', done));
const pageUrl = `http://127.0.0.1:${page.address().port}/`;

/**
 * THE SHIPPED MANIFEST, with the page pointed at the loopback document. Only `pages[0].target`/`match` change:
 * everything else (id, version, engine, schema, the script list) is the candidate's own. The scripts themselves are
 * delivered untouched, which is what makes this a test OF the candidate rather than of a copy.
 */
const manifest = {
  ...shipped,
  pages: [{ ...shipped.pages[0], target: pageUrl, match: ['127.0.0.1'] }]
};

const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const hashes = { 'manifest.json': sha256Hex(JSON.stringify(manifest)) };
for (const name of order) hashes[name] = sha256Hex(scriptText.get(name));

const pair = generateKeyPairSync('ed25519');
const trustedKeys = [{ id: 'payload-live-key', jwk: pair.publicKey.export({ format: 'jwk' }) }];
const canonical = (map) =>
  Object.keys(map)
    .sort()
    .map((key) => `${key}:${map[key]}`)
    .join('\n');
const digest = (map) => createHash('sha256').update(canonical(map), 'utf8').digest();
const delivery = edSign(null, digest(hashes), pair.privateKey).toString('base64');

const api = {
  ...authorizedApi(),
  async payload() {
    return {
      ok: true,
      status: 200,
      text: JSON.stringify({
        ok: true,
        payload: {
          manifest,
          scripts: Object.fromEntries(scriptText),
          hashes,
          meta: { signature: { token: 'source', delivery } }
        }
      })
    };
  }
};

const app = createApplication({
  databaseFile: join(scratch, 'team-payload.db'),
  payloadRoot: join(scratch, 'payloads'),
  browserRoot: join(scratch, 'chrome'),
  trustedKeys,
  serverApi: api
});
await authorize(app);
await app.auth.refresh();
await app.payloads.noteUpdate({ payloadId: 'blsify', version: shipped.version });

const expressApp = createLocalServer({ app, port: 0 });
const server = createServer(expressApp);
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;

async function apiCall(path, { method = 'GET', body = null, timeout = 180000 } = {}) {
  const signal = AbortSignal.timeout(timeout);
  let answer;
  try {
    answer = await fetch(`${base}${path}`, {
      method,
      signal,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
  } catch (error) {
    /** The PATH is the diagnosis: a bare "fetch failed" names nothing. */
    const cause = error?.cause ? `${error.cause.code ?? ''} ${error.cause.message ?? ''}`.trim() : '';
    throw new Error(`${method} ${path} failed: ${error?.message ?? error}${cause ? ` (${cause})` : ''}`);
  }
  let json = null;
  try {
    json = await answer.json();
  } catch {
    json = null;
  }
  return { status: answer.status, body: json };
}

const groupOf = async (id) => (await apiCall(`/api/session-groups/${encodeURIComponent(id)}`)).body?.group ?? null;
const sessionsOf = async () => {
  const answer = await apiCall('/api/sessions');
  return Array.isArray(answer.body?.sessions) ? answer.body.sessions : [];
};
/** THE SERVER'S OWN TEAM ANSWER for one member — the manager method the protocol is built on. */
const teamOf = (id) => app.sessions.organizerTeam(id, {});

const children = [];
const frames = [];
let streamAbort = null;

try {
  // ------------------------------------------------------------------ [1] one group, three real children
  section(1, 'a real group of three children, created through the real REST API');

  const profile = await apiCall('/api/profiles', {
    method: 'POST',
    body: { label: 'payload live', gmail: 'payload.live.ify@gmail.com' }
  });
  check(profile.body?.ok === true, 'a local profile is created', show(profile.body));
  const localProfileId = profile.body?.profile?.id ?? null;

  const created = await apiCall('/api/sessions/from-profile', {
    method: 'POST',
    body: { label: 'payload live', localProfileId, count: 3, includeProxy: false, mode: 'headless' }
  });
  check(created.body?.ok === true && created.body?.count === 3, 'three children are created', show(created.body));
  const groupId = created.body?.group?.id ?? null;
  for (const session of created.body?.created ?? []) children.push(session.id);
  equal(children.length, 3, 'with three distinct session ids');

  const listed = await sessionsOf();
  const mine = listed.filter((one) => one.groupId === groupId);
  equal(mine.length, 3, 'the server lists exactly three sessions in that group');
  check(
    mine.every((one) => one.id !== groupId),
    'and the GROUP ROW is not one of them — a container is never a child',
    show({ groupId, ids: mine.map((one) => one.id) })
  );
  check(
    mine.every((one) => one.state !== 'open'),
    'they were created closed (nothing is treated as running before a browser says so)',
    show(mine.map((one) => one.state))
  );

  // THE REAL STREAM: every frame the cPanel would receive.
  streamAbort = new AbortController();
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
              frames.push(JSON.parse(line.slice(5).trim()));
            } catch {
              // not a frame this suite counts
            }
          }
          index = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // the stream is closed at the end of the run
    }
  })();

  // ------------------------------------------------------------------ [2] real browsers, the candidate payload
  section(2, 'three real Chrome pages, the candidate payload installed and delivered by the real pipeline');

  const deliveryState = await apiCall('/api/payloads');
  check(
    deliveryState.body?.payload?.installed === true,
    'the candidate payload is installed through the signature/hash pipeline',
    show(deliveryState.body?.payload)
  );
  equal(deliveryState.body?.payload?.version, shipped.version, 'at the candidate version');
  equal(deliveryState.body?.payload?.integrity, 'verified', 'with its hashes verified');

  /**
   * SEQUENTIALLY, not in parallel: three browsers launching at once on one machine is a load test of Chrome, not of
   * IFY, and a slow launch would be reported as a product failure.
   */
  const started = [];
  for (const id of children) {
    started.push(await apiCall(`/api/sessions/${encodeURIComponent(id)}/start`, { method: 'POST', body: { url: pageUrl } }));
  }
  check(
    started.every((answer) => answer.body?.ok === true),
    'all three start',
    show(started.map((one) => one.body?.error ?? 'ok'))
  );
  check(
    started.every((answer) => answer.body?.session?.state === 'OPEN'),
    'and are OPEN — a real browser confirmed each one',
    show(started.map((one) => one.body?.session?.state ?? null))
  );
  /**
   * THE START MUST NOT WAIT FOR THE RUN (the defect this suite found): a team member waits for assignments for
   * hours, so a start that awaited the run's promise would hang for the payload timeout. A bounded call is the
   * assertion — the page is open, the payload ran, and the request came back.
   */
  const startedAt = Date.now();
  const again = await apiCall(`/api/sessions/${encodeURIComponent(children[0])}/start`, { method: 'POST', body: {} });
  check(
    again.body?.ok === true && Date.now() - startedAt < 60000,
    're-starting the same member answers promptly — start is a load, not the run',
    `${Date.now() - startedAt} ms · ${show(again.body)}`
  );

  // ------------------------------------------------------------------ [3] the Organizer: one plan, three gates
  section(3, 'the Organizer protocol: one declaration, one designated coordinator, one gate per child');

  const planned = await waitFor(async () => {
    const answers = await Promise.all(children.map(teamOf));
    return answers.every((one) => one.ok === true && one.planDeclared === true) ? answers : null;
  }, { timeout: 120000 });
  check(planned !== null, 'every child reads the SAME declared plan from the server', show(planned?.map((one) => one.planId)));

  const coordinators = (planned ?? []).filter((one) => one.role === 'coordinator');
  equal(coordinators.length, 1, 'exactly ONE member is the coordinator');
  equal((planned ?? [])[0]?.planId, 'blsify-team', 'and the plan is the payload`s own id');
  check(
    (planned ?? []).every((one) => one.coordinator === coordinators[0]?.childId),
    'every member names that same coordinator',
    show((planned ?? []).map((one) => one.coordinator))
  );

  /**
   * ONE GATE PER MEMBER, all distinct. The rows are read from the team's own history because a gate's ACTIVE
   * window is short here: with no website the AUTH attempt fails in seconds, so an "active right now" poll would
   * race the very transition it is watching for. What matters is that each member was minted exactly one gate.
   */
  const gates = await waitFor(async () => {
    const answer = (await Promise.all(children.map(teamOf)))[0];
    const rows = (answer?.team?.assignments ?? []).filter((one) => one.target === 'auth');
    return rows.length === 3 ? rows : null;
  }, { timeout: 60000 });
  check(gates !== null, 'the server minted one gate per member', show(gates));
  equal(new Set((gates ?? []).map((one) => one.id)).size, 3, 'with three DISTINCT ids');
  check(
    (gates ?? []).every((one) => one.steps.length === 1 && one.steps[0] === 'AUTH'),
    'each naming only the plan`s own auth step',
    show((gates ?? []).map((one) => one.steps))
  );
  check(
    (gates ?? []).every((one) => children.includes(one.member)),
    'and owned by one of these three members',
    show((gates ?? []).map((one) => one.member))
  );
  equal(new Set((gates ?? []).map((one) => one.member)).size, 3, 'one per member, never shared');

  // ------------------------------------------------------------------ [4] AUTH attempted, NEVER falsely successful
  section(4, 'AUTH is executed because it was assigned — and it is NEVER reported successful without the site');

  const settled = await waitFor(async () => {
    const answer = (await Promise.all(children.map(teamOf)))[0];
    /** THE GATE LEDGER is `team.auth.members` — one row per member with its own `authState` (§17.4). */
    const rows = answer?.team?.auth?.members ?? [];
    const done = rows.filter((one) => one.authState === 'fail' || one.authState === 'stopped' || one.authState === 'success');
    return rows.length === 3 && done.length === 3 ? answer : null;
  }, { timeout: 180000 });
  check(settled !== null, 'every member`s gate reached a terminal answer', show(settled?.team?.auth));

  const members = settled?.team?.auth?.members ?? [];
  check(
    members.every((one) => one.authState !== 'success'),
    'NO member was authenticated without the website',
    show(members.map((one) => one.authState))
  );
  check(
    members.every((one) => one.authenticated !== true),
    'and the server records none of them as authenticated',
    show(members.map((one) => one.authenticated))
  );
  check(
    members.some((one) => one.authState === 'fail'),
    'the failure is VISIBLE (a member is `fail`), not a silent wait',
    show(members.map((one) => one.authState))
  );

  /** The child's own progress record is the other half of the proof: AUTH ran, and it did not succeed. */
  const progressRows = children.map((id) => (app.sessions.get(id)?.status()?.progress ?? null));
  check(
    progressRows.every((one) => one !== null),
    'every child reported its own progress to the server',
    show(progressRows.map((one) => (one ? 'yes' : 'null')))
  );
  const executions = progressRows.map((one) => one?.executionId ?? null);
  check(
    executions.every((one) => typeof one === 'string' && one.length > 0),
    'each report carries the page`s own executionId',
    show(executions)
  );
  equal(new Set(executions.filter(Boolean)).size, 3, 'and the three executions are DISTINCT');
  const authSteps = progressRows.map(
    (one) => (one?.steps ?? []).find((step) => String(step.name ?? step.id ?? '').toUpperCase() === 'AUTH') ?? null
  );
  check(
    authSteps.every((one) => one !== null && one.status !== 'success'),
    'AUTH appears in every child`s progress, and never as a success',
    show({
      ids: progressRows.map((one) => (one?.steps ?? []).map((step) => `${step.name ?? step.id}:${step.status}`)),
      found: authSteps.map((one) => one?.status ?? null)
    })
  );

  // ------------------------------------------------------------------ [5] no ordinary work before the gate
  section(5, 'no ordinary assignment exists before a successful AUTH');

  const finalTeam = (await Promise.all(children.map(teamOf)))[0]?.team ?? null;
  check(
    (finalTeam?.assignments ?? []).every((one) => one.target === 'auth'),
    'every assignment the server ever made was a GATE',
    show((finalTeam?.assignments ?? []).map((one) => one.target))
  );
  check(
    (finalTeam?.steps ?? [])
      .filter((one) => one.id !== 'AUTH')
      .every((one) => one.state === 'pending' || one.state === 'skip'),
    'and no ordinary step was started, worked or completed',
    show((finalTeam?.steps ?? []).map((one) => `${one.id}:${one.state}`))
  );
  equal(finalTeam?.complete, false, 'the team is not complete');
  check(finalTeam?.state !== 'completed', 'and its state does not claim a success', String(finalTeam?.state));

  // ------------------------------------------------------------------ [6] the cPanel's own numbers
  section(6, 'the cPanel aggregate tells the same truth as the team');

  const group = await groupOf(groupId);
  equal(group?.counts?.total, 3, 'the parent counts its three children');
  equal(group?.progress?.steps?.success ?? 0, 0, 'and ZERO successful steps (nothing was invented)');
  /**
   * A failed step IS a known outcome, so the percentage may include it — what must never happen is a claim of
   * completion. The gate failing is 1 of the workflow's steps, never the whole of it.
   */
  check(
    (group?.progress?.percent ?? 0) < 100,
    'and the aggregate is nowhere near complete',
    show({ percent: group?.progress?.percent, steps: group?.progress?.steps })
  );
  check(
    frames.length > 0,
    'the real SSE stream delivered frames to the cPanel while this ran',
    String(frames.length)
  );
  const kinds = new Set(frames.map((one) => one?.type ?? one?.event ?? 'unknown'));
  check(kinds.size > 0, 'with typed events', show([...kinds]));

  // ------------------------------------------------------------------ [7] stop, then remove, on a LIVE team
  section(7, 'stopping and removing members releases the gate and never invents completion');

  const stoppedId = children[2];
  const stopped = await apiCall(`/api/sessions/${encodeURIComponent(stoppedId)}/stop`, { method: 'POST', body: {} });
  check(stopped.body?.ok === true, 'a member can be stopped', show(stopped.body));
  const afterStop = await waitFor(async () => {
    const answer = await teamOf(children[0]);
    const row = (answer?.team?.members ?? []).find((one) => one.id === stoppedId);
    return row && row.state !== 'available' && row.state !== 'assigned' ? answer : null;
  }, { timeout: 60000 });
  check(afterStop !== null, 'the team records the member as no longer working', show(afterStop?.team?.members));
  check(
    (afterStop?.team?.assignments ?? []).every((one) => one.target === 'auth'),
    'and no ordinary assignment appears because a member left',
    show((afterStop?.team?.assignments ?? []).map((one) => one.target))
  );
  check(afterStop?.team?.complete !== true, 'the team is still not complete');

  const removedId = children[1];
  const removed = await apiCall(`/api/sessions/${encodeURIComponent(removedId)}`, { method: 'DELETE' });
  check(removed.body?.ok === true, 'a member can be removed', show(removed.body));
  const afterRemove = await groupOf(groupId);
  equal(afterRemove?.counts?.total, 2, 'the parent now holds two children');
  equal(afterRemove?.progress?.steps?.success ?? 0, 0, 'and its aggregate still claims no success');

  const remaining = await sessionsOf();
  equal(remaining.filter((one) => one.groupId === groupId).length, 2, 'the listing agrees with the parent');
  check(
    !remaining.some((one) => one.id === removedId),
    'and the removed member is gone from it',
    show(remaining.map((one) => one.id))
  );
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite threw — ${error?.stack ?? error}`);
} finally {
  try {
    await app.sessions.stopAll({ reason: 'suite' });
  } catch {
    // a stop that cannot run is not a test result
  }
  if (streamAbort) streamAbort.abort();
  await new Promise((done) => server.close(done));
  await app.shutdown();
  await new Promise((done) => page.close(done));
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // a scratch directory that cannot be removed is not a test result
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
