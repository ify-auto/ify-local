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
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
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

/** The document the Payload page renders: the component's OPERATIONAL state, and nothing else. */
const inventory = async () => (await local('GET', '/api/payloads')).body;

/**
 * WHAT IS ACTUALLY ON DISK, read from the runtime's own storage root (`/api/status.storage.payloads`).
 *
 * This is how the active-only contract is checked from outside: the API deliberately publishes no inventory, so
 * the truth about which versions exist has to come from the filesystem.
 */
const payloadRoot = async () => {
  // The runtime publishes its storage root on the sessions status document (a diagnostic for the Sessions page).
  const value = (await local('GET', '/api/sessions/status')).body?.storage?.payloads ?? null;
  if (!value) return null;
  // The root is published as it was configured: absolute in production, relative in a checkout.
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
};
const versionsOnDisk = async () => {
  const root = await payloadRoot();
  if (!root) return [];
  try {
    return readdirSync(join(root, ID)).sort();
  } catch {
    return [];
  }
};

try {
  // ------------------------------------------------------------------ [1] sign in
  section(1, 'the local client signs in and opens the upstream socket');

  const signedIn = await local('POST', '/api/auth/session', { key: key.key });
  check(signedIn.status === 200 && signedIn.body?.account?.state === 'signed_in', 'the account signs in through the local API', String(signedIn.body?.account?.state));

  check(
    await waitFor(async () => (await inventory())?.payload?.listening === true),
    'the upstream WebSocket opens (the component reports it is listening)'
  );

  // ------------------------------------------------------------------ [2] the first fetch
  section(2, 'the reconciliation frame gives a fresh client its component');

  const fetched = await waitFor(async () => (await inventory())?.payload?.ready === true);
  const document = await inventory();
  const shown = document?.payload ?? {};

  check(fetched, 'the component is fetched, verified and committed with no operator action', JSON.stringify(shown?.blocked ?? null));
  check(shown.version === '1.1.0', 'the document names the active version', String(shown.version));
  check(shown.ready === true, 'and that the component may run');
  check(shown.integrity === 'verified', 'and that it passed verification', String(shown.integrity));
  check(shown.installed === true && typeof shown.updatedAt === 'string', 'with the time it was accepted');

  // ------------------------------------------------------------ [2b] CONFIDENTIALITY, OVER HTTP
  section('2b', 'the API publishes the operational state, and nothing an operator could rebuild it from');

  const serialised = JSON.stringify(document);
  check(Object.prototype.hasOwnProperty.call(document ?? {}, 'payloads') === false, 'there is NO inventory in the document');
  check(!serialised.includes('login'), 'no script name appears anywhere in it');
  check(!/"keyId"|"hashCount"|"hashes"|"manifest"|"scripts"/.test(serialised), 'no key, hash, manifest or script list either');
  check(!serialised.includes(ID), 'not even the internal payload id');
  check(Object.keys(document ?? {}).join(',') === 'ok,payload', 'the response is exactly `{ ok, payload }`', Object.keys(document ?? {}).join(','));
  const direct = await local('GET', '/api/payloads/refresh');
  check(direct.status === 404 || direct.body?.ok !== true, 'there is no route that fetches payload content', String(direct.status));

  // ------------------------------------------------------------ [2c] ACTIVE-ONLY, ON DISK
  section('2c', 'this machine keeps exactly ONE version: the active one');

  check((await versionsOnDisk()).join(',') === '1.1.0', 'one version directory exists, and it is the active one', (await versionsOnDisk()).join(','));

  // ------------------------------------------------------------------ [3] re-check
  section(3, 're-checking does not duplicate or lose what is stored');

  const rechecked = await local('POST', '/api/payloads/refresh', {});
  check(rechecked.status === 200 && rechecked.body?.ok === true, 'the operator re-check succeeds', JSON.stringify(rechecked.body?.result?.error ?? null));
  check(rechecked.body?.result?.version === '1.1.0', 'reporting the version that is active');
  check((await versionsOnDisk()).join(',') === '1.1.0', 'and leaving one version on disk, not two copies of it');

  // ------------------------------------------------------------------ [4] a real update
  section(4, 'an activation on the main server reaches the client without a re-check');

  await release('1.1.1');

  const updated = await waitFor(async () => (await inventory())?.payload?.version === '1.1.1');
  const after = await inventory();
  check(updated, 'the new version becomes active on its own', String(after?.payload?.version));
  check(after?.payload?.ready === true, 'the component is usable on the new version');
  check(after?.payload?.listening === true, 'and the connection that carried it is still open');
  check((await versionsOnDisk()).join(',') === '1.1.1', 'and the previous version is GONE from this machine', (await versionsOnDisk()).join(','));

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

  const reverted = await waitFor(async () => (await inventory())?.payload?.version === '1.1.0');
  const afterRollback = await inventory();
  check(reverted, 'the OLDER version becomes active with no operator action', String(afterRollback?.payload?.version));
  check(afterRollback?.payload?.ready === true, 'and the component is usable on it');
  check(
    (await versionsOnDisk()).join(',') === '1.1.0',
    'the rollback target is the ONLY version left on this machine',
    (await versionsOnDisk()).join(',')
  );
  check(afterRollback?.payload?.listening === true, 'and the connection is still open');

  // ------------------------------------------------------------------ [6] the page itself
  section(6, 'the page renders that document, and says nothing it was not given');

  const pageSource = readFileSync(join(here, '..', '..', 'public', 'js', 'pages', 'payload.js'), 'utf8');
  const pageCode = pageSource.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  check(!/dataTable\(|versions\(/.test(pageCode), 'the page has no inventory and no table');
  check(!/(scriptNames|hashCount|manifest|keyId|payloadId)/.test(pageCode), 'and no internal field is named in it');
  check(/payload\.version/.test(pageCode) && /payload\.ready/.test(pageCode), 'it renders the operational facts instead');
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


