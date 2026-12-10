/**
 * INTEGRATION: local authorization loss purges payloads and blocks the payload lane.
 *
 * REAL: the local application, its HTTP server, the auth controller, SQLite and the payload store.
 * STUBBED: the MAIN SERVER, so a 401, a 500 and an expiry can each be produced exactly.
 *
 * THE EXTENSION LANE IS GONE in this build (a session owns a Playwright browser, and its payload reads
 * arrive through one in-process binding). What that lane used to prove — nothing of the client data
 * survives authorization loss, and nothing may be read while blocked — is proved here against the
 * surfaces that remain: the payload store, the session payload ensure, and the HTTP boundary.
 *
 * Run with: node test/integration/authorization-loss.test.js
 */

import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';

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
const sleep = (ms) => new Promise((resolveIt) => setTimeout(resolveIt, ms));

const scratch = mkdtempSync(join(tmpdir(), 'ify-auth-loss-'));
const LOCAL_PORT = 4636;
const MAIN_PORT = 4637;
const KEY = 'BLS-AUTH-LOSS-KEY';
const PROFILE = 'PROF-AUTH-LOSS';
const CLIENT = 'CLIENT-AUTH-LOSS';
const PAYLOAD_ID = 'blsify';
const VERSION = '1.0.0';

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

/** One controllable main-server answer. */
const fake = {
  register: 'ok',
  whoami: 'ok',
  expiry: '2035-01-01T00:00:00.000Z',
  payload: 'ok',
  payloadDelay: 0
};

const json = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
};

const main = createHttpServer((req, res) => {
  const path = String(req.url ?? '').split('?')[0];

  if (path === '/api/client/register') {
    if (fake.register === 'refused') {
      return json(res, 403, { ok: false, error: 'unknown_key', message: 'the key is not recognised' });
    }
    return json(res, 200, { ok: true, registered: false, profile: PROFILE });
  }

  if (path === '/api/client') {
    if (fake.whoami === 'transient') {
      return json(res, 500, { ok: false, error: 'temporary', message: 'try later' });
    }
    if (fake.whoami === 'refused') {
      return json(res, 401, { ok: false, error: 'unknown_key', message: 'the key is not recognised' });
    }
    return json(res, 200, {
      ok: true,
      profile: { id: PROFILE, fingerprint: 'DEVICE-AUTH-LOSS', status: 'active' },
      access: { key: KEY, expires: fake.expiry, status: 'active' },
      owner: { id: 'OWNER-AUTH-LOSS', status: 'active' }
    });
  }

  if (path === `/api/payload/${PAYLOAD_ID}`) {
    const answer = () => {
      if (fake.payload === 'refused') {
        return json(res, 401, { ok: false, error: 'unknown_key', message: 'the key is not recognised' });
      }
      return json(res, 404, { ok: false, error: 'payload_unavailable', message: 'no payload in this suite' });
    };
    if (fake.payloadDelay > 0) return setTimeout(answer, fake.payloadDelay);
    return answer();
  }

  return json(res, 404, { ok: false, error: 'not_found', message: 'not part of this suite' });
});

main.on('upgrade', (req, socket) => socket.destroy());
await new Promise((resolveIt) => main.listen(MAIN_PORT, '127.0.0.1', resolveIt));

process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'auth-loss.db');
process.env.MAIN_URL = `http://127.0.0.1:${MAIN_PORT}`;

const { createApplication } = await import('../../src/app.js');
const { createLocalServer } = await import('../../src/server.js');
const { createPayloadStore } = await import('../../src/payload/store.js');
const { writeState } = await import('../../src/payload/pipeline.js');
const { createState, markVerified } = await import('../../src/payload/state.js');
const settings = await import('../../src/config/settings.js');
const db = await import('../../src/sqlite/index.js');

const payloadRoot = join(scratch, 'payloads');
const app = createApplication({
  databaseFile: join(scratch, 'auth-loss.db'),
  payloadRoot,
  log: quiet
});
const server = createLocalServer({ app, port: LOCAL_PORT, log: quiet });
const listener = server.listen(LOCAL_PORT, '127.0.0.1');
await new Promise((resolveIt) => listener.once('listening', resolveIt));
const base = `http://127.0.0.1:${LOCAL_PORT}`;

/** Seed one ACTIVE payload after authorization, so a purge has real files and rows to remove. */
function seedPayload() {
  const store = createPayloadStore({ root: payloadRoot });
  store.write({
    manifest: {
      id: PAYLOAD_ID,
      version: VERSION,
      engine: '1.0.0',
      schema: { events: [] },
      pages: []
    },
    scripts: { 'home-page': 'void 0;' },
    hashes: { 'manifest.json': 'a'.repeat(64), 'home-page': 'b'.repeat(64) },
    meta: { signature: { token: 'source', delivery: 'test' } }
  });
  db.get()
    .prepare('UPDATE payloads SET activated_at = ? WHERE payload_id = ? AND version = ?')
    .run(new Date().toISOString(), PAYLOAD_ID, VERSION);
  writeState(
    markVerified(createState({ payloadId: PAYLOAD_ID }), {
      version: VERSION,
      keyId: 'test-key',
      at: new Date().toISOString()
    })
  );
  settings.selectPayload(PAYLOAD_ID);
  return store.directoryOf(PAYLOAD_ID, VERSION);
}

const rows = () => ({
  payloads: db.get().prepare('SELECT COUNT(*) AS n FROM payloads').get().n,
  state: db.get().prepare('SELECT COUNT(*) AS n FROM payload_state').get().n
});

/** The extension lane is removed: an HTTP request to it must not be served at all. */
async function extensionLane() {
  const answer = await fetch(`${base}/api/extension/sessions?extension=EXT-NONE`, {
    headers: { Origin: 'chrome-extension://auth-loss' }
  });
  await answer.arrayBuffer().catch(() => {});
  return answer.status;
}


try {
  // ---------------------------------------------------------- [1] unauthenticated boundary
  section(1, 'while the process is blocked nothing is served, and the extension lane is gone');

  check(app.authorizationGate().ok === false, 'the process starts blocked before validation');
  const laneGone = await extensionLane();
  check(laneGone === 404, 'the removed extension lane answers 404, not a refusal', String(laneGone));
  check(app.payloads.active().ok !== true, 'and no payload is loadable while blocked');

  // ---------------------------------------------------------- [2] authorization
  section(2, 'an accepted, confirmed authorization opens the gate');

  const signedIn = await app.auth.register({ key: KEY, clientId: CLIENT });
  check(signedIn.state === 'signed_in', 'the main server accepts the key', signedIn.state);
  app.updates.stop();

  const staleRefusal = app.auth.revoke({ key: 'BLS-AN-OLDER-KEY', code: 'main_server_refused' });
  check(staleRefusal?.ignored === true, 'a refusal naming an older credential is ignored', JSON.stringify(staleRefusal));
  check((await app.auth.status()).state === 'signed_in', 'and it cannot revoke the newer session');



  // ---------------------------------------------------------- [3] sign-out purge
  section(3, 'sign-out purges files, metadata and the in-memory pipeline');

  const payloadDirectory = seedPayload();
  check(existsSync(payloadDirectory), 'the seeded payload files exist');
  check(rows().payloads === 1 && rows().state === 1, 'the seeded payload metadata exists', JSON.stringify(rows()));
  check(app.payloads.active().ok === true, 'the authorized payload is loadable before loss');

  const signedOut = app.auth.signOut();
  await signedOut;
  await sleep(80);

  check(!existsSync(payloadDirectory), 'the payload directory is gone after sign-out');
  check(rows().payloads === 0 && rows().state === 0, 'payload metadata/state rows are gone', JSON.stringify(rows()));
  check(app.payloads.active().ok !== true, 'no payload can be loaded after purge');
  check(settings.payloadId() === null, 'the selected payload setting is cleared');

  const blockedRefresh = await app.payloads.refresh();
  check(
    blockedRefresh.ok === false && blockedRefresh.error === 'unauthorized',
    'a payload refresh is blocked after purge',
    JSON.stringify(blockedRefresh)
  );
  const blockedEnsure = await app.payloads.ensure();
  check(blockedEnsure.ok === false && blockedEnsure.error === 'unauthorized', 'a session payload ensure is blocked too', JSON.stringify(blockedEnsure));

  const httpAfterLoss = await fetch(`${base}/api/variables?session=SESSION-NOPE`, { headers: { connection: 'close' } });
  const afterLossBody = await httpAfterLoss.json().catch(() => ({}));
  check(
    httpAfterLoss.ok === false && afterLossBody.ok === false,
    'the session payload lane refuses after purge too',
    `${httpAfterLoss.status} ${afterLossBody.error ?? ''}`
  );


  // ---------------------------------------------------------- [4] explicit payload refusal
  section(4, 'a main-server 401 on the current key purges immediately');

  await app.auth.register({ key: KEY, clientId: CLIENT });
  app.updates.stop();
  const refusedDirectory = seedPayload();
  fake.payload = 'refused';

  const refreshed = await app.payloads.refresh();
  await sleep(80);
  check(refreshed.ok !== true, 'the refused refresh does not succeed', JSON.stringify(refreshed));
  check(!existsSync(refusedDirectory), 'the refused refresh purged the payload directory');
  check(rows().payloads === 0 && rows().state === 0, 'and its metadata/state', JSON.stringify(rows()));
  const invalid = await app.auth.status();
  check(invalid.state === 'invalid_key', 'the account is moved out of signed_in', invalid.state);
  check(app.auth.savedKey().saved === false, 'the refused access key is not retained');

  // The explicit refusal may also arrive on the account check itself (whoami), not only payload.
  await app.auth.register({ key: KEY, clientId: CLIENT });
  app.updates.stop();
  const whoamiDirectory = seedPayload();
  fake.whoami = 'refused';
  const whoamiRejected = await app.auth.refresh();
  await sleep(80);
  check(whoamiRejected.state === 'invalid_key', 'a main-server whoami refusal is terminal', whoamiRejected.state);
  check(!existsSync(whoamiDirectory), 'and it purges the payload directory too');
  check(rows().payloads === 0 && rows().state === 0, 'and its metadata/state', JSON.stringify(rows()));
  fake.whoami = 'ok';

  // ---------------------------------------------------------- [5] expiry
  section(5, 'an expired access key purges and remains closed');

  await app.auth.register({ key: KEY, clientId: CLIENT });
  app.updates.stop();
  fake.expiry = '2020-01-01T00:00:00.000Z';
  const expiryDirectory = seedPayload();
  const expired = await app.auth.refresh();
  await sleep(100);
  const currentExpired = await app.auth.status();
  check(
    currentExpired.state !== 'signed_in' || currentExpired.lastError?.code === 'key_expired',
    'the expired key is not accepted as current',
    JSON.stringify(currentExpired)
  );
  check(expired.keyExpires === '2020-01-01T00:00:00.000Z', 'the local expiry was evaluated', JSON.stringify(expired));
  check(!existsSync(expiryDirectory), 'expiry purged the payload directory');
  check(rows().payloads === 0 && rows().state === 0, 'expiry purged payload metadata/state', JSON.stringify(rows()));

  // ---------------------------------------------------------- [6] transient vs. lost
  section(6, 'a transient main-server failure blocks but does NOT purge');

  fake.expiry = '2035-01-01T00:00:00.000Z';
  await app.auth.register({ key: KEY, clientId: CLIENT });
  app.updates.stop();
  const retainedDirectory = seedPayload();
  fake.whoami = 'transient';

  const offline = await app.auth.refresh();
  await sleep(60);
  check(
    offline.state === 'signed_in' && offline.connection === 'disconnected',
    'a transport failure is a disconnect, not a rejection',
    JSON.stringify(offline)
  );
  check(existsSync(retainedDirectory), 'the payload directory is RETAINED on a transient failure');
  check(rows().payloads === 1 && rows().state === 1, 'payload metadata is RETAINED too', JSON.stringify(rows()));
  check(app.payloads.active().ok !== true, 'but payloads are blocked while authorization is unconfirmed');

  fake.whoami = 'ok';
  const restored = await app.auth.refresh();
  app.updates.stop();
  check(
    restored.state === 'signed_in' && restored.connection === 'connected',
    'a valid refresh restores the account',
    JSON.stringify(restored)
  );
  check(app.payloads.active().ok === true, 'and the retained payload is usable again');

  // ---------------------------------------------------------- [7] concurrent refresh
  section(7, 'a purge wins over an in-flight refresh');

  fake.payload = 'refused';
  fake.payloadDelay = 120;
  const inFlight = app.payloads.refresh();
  const concurrentDirectory = retainedDirectory;
  await app.auth.signOut();
  const concurrentResult = await inFlight;
  await sleep(80);
  check(concurrentResult.ok !== true, 'the concurrent refresh does not report success', JSON.stringify(concurrentResult));
  check(!existsSync(concurrentDirectory), 'the concurrent refresh did not leave payload files');
  check(rows().payloads === 0 && rows().state === 0, 'the concurrent refresh did not leave metadata', JSON.stringify(rows()));
} finally {
  try {
    await new Promise((resolveIt) => listener.close(resolveIt));
  } catch {
    // Already closed.
  }
  try {
    await app.shutdown();
  } catch {
    // Already shut down.
  }
  try {
    await new Promise((resolveIt) => main.close(resolveIt));
  } catch {
    // Already closed.
  }
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

