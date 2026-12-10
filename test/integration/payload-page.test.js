/**
 * INTEGRATION: the Payload page's chain, end to end, over the REAL WebSocket.
 *
 * The chain this proves — no step mocked:
 *
 *   local API  ->  authenticated main-server API  ->  payload metadata + manifest + scripts
 *              ->  integrity verification (hashes, then the pinned signature)
 *              ->  storage  ->  active payload state  ->  what the page renders
 *
 * The main server is the real Express app with the real release pipeline and the real signing key; the
 * local server is the real application, signed in through its own HTTP API. The update notification
 * travels over the real WebSocket attached to the real server, and the fetch it triggers is the same
 * `GET /api/payload/:id` the extension's payload comes from.
 *
 * Run with: node test/integration/payload-page.test.js
 */

import { once } from 'node:events';
import { createServer } from 'node:net';
import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { hasServer, serverRoot as serverCheckout, skip } from '../helpers/repo-roots.js';

// THE OTHER HALF OF THIS SUITE is the real main server, so it has to be a checkout: `server/` next door
// in the monorepo, or whatever `BLS_SERVER_ROOT` names in a split checkout. (`serverRoot` below is this
// suite's OWN relocated copy — hence the alias.)
if (!hasServer()) skip(`this suite needs the main-server checkout (no src/app.js in ${serverCheckout})`);

const here = dirname(fileURLToPath(import.meta.url));
const scratch = resolve(serverCheckout, 'data', 'scratch-payload-page');

// BOTH codebases are relocated INTO the scratch directory before their modules load. The signing key is
// deliberately not: the payload below is sealed and signed for real.
const serverRoot = resolve(scratch, 'main');
process.env.BLS_DATA_DIR = resolve(serverRoot, 'data');
process.env.BLS_PAYLOAD_DIR = resolve(serverRoot, 'payloads');
process.env.DB_PATH = resolve(serverRoot, 'data', 'blsify.db');
process.env.LOCAL_DATA_DIR = resolve(scratch, 'local');

rmSync(scratch, { recursive: true, force: true });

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
const sleep = (ms) => new Promise((settle) => setTimeout(settle, ms));

/** Waits for a predicate, or gives up (a suite must never hang). */
async function waitFor(predicate, timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await predicate()) return true;
    } catch {
      // Not ready yet.
    }
    await sleep(50);
  }
  return false;
}

/** A port nobody holds, so the Host/Origin guard sees the address the server really answers on. */
async function freePort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  return port;
}

const load = (absolutePath) => import(pathToFileURL(absolutePath).href);

const ID = 'pageproof';
const SOURCE = '(function () { window.__pageProof = 1; })();\n';

// ------------------------------------------------------------------ the real main server
const database = await load(resolve(serverCheckout, 'src', 'database', 'database.js'));
database.open();

const { AdminService } = await load(resolve(serverCheckout, 'src', 'services', 'admin.js'));
AdminService.create({ username: 'root', password: 'password123' });

const { create } = await load(resolve(serverCheckout, 'src', 'app.js'));
const payloadSocket = await load(resolve(serverCheckout, 'src', 'services', 'payload-socket.js'));

const mainServer = create().listen(0, '127.0.0.1');
await once(mainServer, 'listening');
payloadSocket.attach(mainServer);
const BASE = `http://127.0.0.1:${mainServer.address().port}`;

const login = await fetch(`${BASE}/api/admin/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'root', password: 'password123' })
}).then((response) => response.json());
const adminAuth = { Authorization: `Bearer ${login.token}` };

async function admin(method, path, body) {
  const response = await fetch(BASE + path, {
    method,
    headers: { ...adminAuth, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

const owner = await admin('POST', '/api/admin/owners', { name: 'Page Proof', status: 'active' });
const { OwnerService } = await load(resolve(serverCheckout, 'src', 'services', 'owner.js'));
const key = OwnerService.issueKey(owner.body.owner.id);
OwnerService.applyPlan(key.id, { months: 1, profiles: 5 });

/** Uploads, seals, signs and activates one version through the real admin pipeline. */
async function release(version, source = SOURCE) {
  const form = new FormData();
  form.append(
    'manifest',
    new Blob(
      [
        JSON.stringify({
          id: ID,
          version,
          engine: '1.0.0',
          schema: { events: [] },
          pages: [{ id: 'login', match: ['/login'], script: ['login'] }]
        })
      ],
      { type: 'application/json' }
    ),
    'manifest.json'
  );
  form.append('scripts', new Blob([source], { type: 'application/javascript' }), 'login.js');

  const uploaded = await fetch(`${BASE}/api/admin/payloads`, { method: 'POST', headers: adminAuth, body: form });
  if (uploaded.status !== 201) throw new Error(`upload ${version}: ${uploaded.status} ${await uploaded.text()}`);

  for (const step of ['seal', 'sign', 'activate']) {
    const answer = await admin('POST', `/api/admin/payloads/${ID}/releases/${version}/${step}`);
    if (answer.status !== 200) throw new Error(`${step} ${version}: ${answer.status} ${JSON.stringify(answer.body)}`);
  }
}

await release('1.1.0');

// ------------------------------------------------------------------ the real local server
process.env.MAIN_URL = BASE;

const { createApplication } = await load(resolve(here, '..', '..', 'src', 'app.js'));
const { createLocalServer } = await load(resolve(here, '..', '..', 'src', 'server.js'));

const port = await freePort();
const application = createApplication();
const localApp = createLocalServer({ app: application, port });
const localListener = localApp.listen(port, '127.0.0.1');
await once(localListener, 'listening');
const LOCAL = `http://127.0.0.1:${port}`;

/** One local API call, exactly as the page makes it. */
async function local(method, path, body) {
  const response = await fetch(LOCAL + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

/** The document the Payload page renders. */
const inventory = async () => (await local('GET', '/api/payloads')).body;

try {
  // ------------------------------------------------------------------ [1] sign in
  section(1, 'the local client signs in and opens the upstream socket');

  const signedIn = await local('POST', '/api/auth/session', { key: key.key });
  check(signedIn.status === 200 && signedIn.body?.account?.state === 'signed_in', 'the account signs in through the local API', String(signedIn.body?.account?.state));

  check(
    await waitFor(async () => (await inventory())?.status?.stream?.state === 'open'),
    'the upstream WebSocket opens (reported in the same status document the page reads)'
  );

  // ------------------------------------------------------------------ [2] the first fetch
  section(2, 'the reconciliation frame gives a fresh client its payload');

  const fetched = await waitFor(async () => (await inventory())?.status?.ready === true);
  const document = await inventory();

  check(fetched, 'the payload is fetched, verified and committed with no operator action', JSON.stringify(document?.status?.blocked ?? null));
  check(document?.status?.payloadId === ID, 'the active payload id is the one the server announced', String(document?.status?.payloadId));
  check(document?.status?.version === '1.1.0', 'and its active version', String(document?.status?.version));
  check(document?.status?.ready === true, 'the gate agrees it may run');
  check(typeof document?.status?.keyId === 'string' && document.status.keyId.length > 0, 'the verifying key is named', String(document?.status?.keyId));

  const versions = Array.isArray(document?.payloads) ? document.payloads : [];
  check(versions.length === 1, 'exactly one version is installed', String(versions.length));
  check(versions[0]?.version === '1.1.0', 'and it is the active one', String(versions[0]?.version));
  check(Array.isArray(versions[0]?.scriptNames) && versions[0].scriptNames.includes('login'), 'with its script', JSON.stringify(versions[0]?.scriptNames));
  check(Number(versions[0]?.hashCount) > 0, 'and its delivered hashes', String(versions[0]?.hashCount));
  check(versions[0]?.engine === '1.0.0', 'and the manifest it was verified with', String(versions[0]?.engine));

  // ------------------------------------------------------------------ [3] re-check
  section(3, 're-checking does not duplicate or lose what is stored');

  const rechecked = await local('POST', '/api/payloads/refresh', {});
  check(rechecked.status === 200 && rechecked.body?.ok === true, 'the operator re-check succeeds', JSON.stringify(rechecked.body?.result?.error ?? null));
  check((await inventory())?.payloads?.length === 1, 'the inventory still holds one version, not two copies of the same one');

  // ------------------------------------------------------------------ [4] a real update
  section(4, 'an activation on the main server reaches the page without a re-check');

  await release('1.1.1');

  const updated = await waitFor(async () => (await inventory())?.status?.version === '1.1.1');
  const after = await inventory();
  check(updated, 'the new version becomes active on its own', String(after?.status?.version));
  check(after?.payloads?.length === 2, 'and both versions stay installed', String(after?.payloads?.length));
  check(after?.status?.ready === true, 'the gate is open on the new version');
  check(after?.status?.stream?.state === 'open', 'the connection that carried it is still open');

  // ------------------------------------------------------------------ [5] a rollback
  section(5, 'a ROLLBACK on the main server becomes the active version on its own');

  const rolledBack = await admin('POST', `/api/admin/payloads/${ID}/releases/1.1.0/rollback`, {
    reason: 'the local client follows the active pointer, whatever version it names'
  });
  check(
    rolledBack.status === 200,
    'the administrator rolls back to 1.1.0',
    `${rolledBack.status} ${JSON.stringify(rolledBack.body).slice(0, 200)}`
  );

  const reverted = await waitFor(async () => (await inventory())?.status?.version === '1.1.0');
  const afterRollback = await inventory();
  check(reverted, 'the OLDER version becomes active with no operator action', String(afterRollback?.status?.version));
  check(afterRollback?.status?.ready === true, 'and the gate is open on it');
  check(
    afterRollback?.payloads?.some((entry) => entry.version === '1.1.0'),
    'the rollback target is the stored version that is active'
  );
  check(afterRollback?.status?.stream?.state === 'open', 'and the connection is still open');
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite threw: ${error?.message ?? error}`);
} finally {
  try {
    await application.shutdown();
  } catch {
    // Already down.
  }
  localListener.close();
  await payloadSocket.close().catch(() => {});
  mainServer.close();
  database.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);


