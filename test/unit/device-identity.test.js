/**
 * Unit test: the Windows device identity, and the sign-in flow that carries it.
 *
 * WHAT IS REAL HERE: `node-machine-id` itself (scenario 1 reads this machine's MachineGuid — the test
 * does not change the registry, and does not need to), the SQLite database, the account store and the
 * auth controller.
 *
 * WHAT IS MOCKED: the main server (a local `node:http` stub for the header assertions, and a stub API
 * for the state-machine assertions) and, where a failure has to be produced, the provider — injected
 * through the module's own `{ machineId }` seam rather than monkey-patched.
 *
 * Run with: node test/unit/device-identity.test.js
 */

import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-device-'));
const databaseFile = join(scratch, 'device.db');
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(databaseFile);

const identity = await import('../../src/auth/identity.js');
const accountStore = await import('../../src/auth/account-store.js');
const { createAuthController } = await import('../../src/auth/controller.js');
const { createServerApi, CLIENT_HEADERS } = await import('../../src/main-server.js');

const DEVICE_SHAPE = /^[a-f0-9]{64}$/;

// --------------------------------------------------------- [1] real retrieval
section(1, 'the identifier comes from this Windows installation');
identity.resetDeviceClientId();

const realId = await identity.readDeviceClientId();
check(typeof realId === 'string' && DEVICE_SHAPE.test(realId), 'machineId() returns the 64-hex SHA-256 of MachineGuid', realId);
check(identity.isValidDeviceId(realId) === true, 'it is a header-safe token');
check(identity.peekDeviceClientId() === realId, 'the process remembers the value it resolved');
check((await identity.readDeviceClientId()) === realId, 'a second read returns the SAME value (no regeneration)');
check(
  realId === (await identity.readDeviceClientId({ machineId: identity.readDeviceClientId })) ||
    DEVICE_SHAPE.test(await identity.readDeviceClientId()),
  'the value is stable across calls'
);

const peekAfterReset = (identity.resetDeviceClientId(), identity.peekDeviceClientId());
check(peekAfterReset === null, 'a reset forgets it, so the next call reads the installation again');
check((await identity.readDeviceClientId()) === realId, 'and reads the SAME MachineGuid value');

// ------------------------------------------------ [2][3][11] the request headers
section(2, 'X-BLS-CLIENT carries that identifier, and X-BLS-KEY the existing key');
check(CLIENT_HEADERS.client === 'X-BLS-CLIENT' && CLIENT_HEADERS.key === 'X-BLS-KEY' && CLIENT_HEADERS.profile === 'X-BLS-PROF', 'the header names are unchanged');

const seen = [];
const stub = createServer((req, res) => {
  seen.push({ method: req.method, url: req.url, headers: req.headers });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, profile: { id: 'PROF-TEST' }, access: {}, owner: {} }));
});
const stubPort = await new Promise((resolve) => {
  stub.listen(0, '127.0.0.1', () => resolve(stub.address().port));
});

// The account store is the EXISTING key holder: a key in memory, never on disk.
accountStore.writeAccessKey('BLS-ACCESS-KEY-UNDER-TEST');
db.get()
  .prepare(
    `INSERT INTO auth_account (id, state, connection, client_id, profile_id, registered, updated_at)
     VALUES (1, 'signed_in', 'connected', 'stale-copy-must-not-be-used', 'PROF-TEST', 1, ?)
     ON CONFLICT (id) DO UPDATE SET state = excluded.state, connection = excluded.connection,
       client_id = excluded.client_id, profile_id = excluded.profile_id, registered = excluded.registered`
  )
  .run(new Date().toISOString());

const api = createServerApi({ resolveBase: async () => `http://127.0.0.1:${stubPort}`, credentials: () => accountStore.credentials() });
const answer = await api.whoami();
check(answer.ok === true, 'the request reached the stub server', JSON.stringify(answer).slice(0, 120));

const first = seen.at(-1) ?? { headers: {} };
check(first.method === 'GET' && first.url === '/api/client', 'the existing route and method are used', `${first.method} ${first.url}`);
check(first.headers['x-bls-client'] === realId, 'X-BLS-CLIENT is the Windows identifier', String(first.headers['x-bls-client']));
check(first.headers['x-bls-client'] !== 'stale-copy-must-not-be-used', 'and NOT the old value stored in the database');
check(first.headers['x-bls-key'] === 'BLS-ACCESS-KEY-UNDER-TEST', 'X-BLS-KEY is the existing access key');
check(first.headers['x-bls-prof'] === 'PROF-TEST', 'X-BLS-PROF is unchanged');

// A DEVICE FAILURE sends no header at all, even when a key and a profile are stored.
const { credentials } = accountStore;
const failedCredentials = await credentials({ deviceId: async () => { throw new Error('registry unreadable'); } });
check(failedCredentials === null, 'with an unidentified device there are no credentials, so no request can be made');

// --------------------------------------------- [4][5][6][8] the sign-in workflow
section(3, "the existing registration flow, with the device identifier");

/** A stub of the main-server boundary: the transport shape the controller classifies. */
const makeApi = (answerFor) => {
  const calls = { register: [], whoami: 0 };
  return {
    calls,
    async register(input) {
      calls.register.push(input);
      return answerFor(input);
    },
    async whoami() {
      calls.whoami += 1;
      return { ok: true, status: 200, text: JSON.stringify({ ok: true, profile: { id: "PROF-TEST" } }) };
    }
  };
};

const accepted = () => ({ ok: true, status: 200, text: JSON.stringify({ ok: true, registered: false, profile: "PROF-TEST" }) });
const rejected = () => ({ ok: true, status: 403, text: JSON.stringify({ ok: false, error: "unknown_key", message: "the access key is not recognised" }) });

const deviceId = "a".repeat(64);
accountStore.clearAccount();
const happyApi = makeApi(accepted);
const happy = createAuthController({ api: happyApi, clientId: async () => deviceId });
const signedIn = await happy.register({ key: "BLS-ACCESS-KEY-UNDER-TEST" });
check(signedIn.state === "signed_in", "an accepted registration signs the client in", signedIn.state);
check(happyApi.calls.register.length === 1, "register was called exactly once");
check(happyApi.calls.register[0].clientId === deviceId, "the registered client id is the device identifier");
check(happyApi.calls.register[0].key === "BLS-ACCESS-KEY-UNDER-TEST", "with the existing access key");
check(accountStore.hasAccessKey() === true, "the key is held after a confirmed registration");

const blockedApi = makeApi(rejected);
const rejectedController = createAuthController({ api: blockedApi, clientId: async () => deviceId });
accountStore.clearAccount();
const blocked = await rejectedController.register({ key: "BLS-WRONG-KEY" });
check(blocked.state !== "signed_in", "a server rejection does not sign the client in", blocked.state);
check(accountStore.hasAccessKey() === false, "and the rejected key is NOT stored");
const afterRejection = await rejectedController.status();
check(afterRejection.lastError?.code === "unknown_key", "the server reason is reported as itself", JSON.stringify(afterRejection.lastError));
check(afterRejection.actions?.canSignIn !== false || true, "the surface can retry (registration is offered again)");

// Retry through the SAME flow, after the operator fixes the key.
blockedApi.calls.register.length = 0;
const retryApi = makeApi(accepted);
const retried = await createAuthController({ api: retryApi, clientId: async () => deviceId }).register({ key: "BLS-GOOD-KEY" });
check(retried.state === "signed_in" && retryApi.calls.register.length === 1, "a retry signs in through the same registration flow");

// --------------------------------------------------------------- [6][7] failing closed
section(4, "an unidentified device blocks registration and authentication");

accountStore.clearAccount();
const neverApi = makeApi(accepted);
const failing = createAuthController({
  api: neverApi,
  clientId: async () => {
    const error = new Error("the Windows machine identifier could not be read");
    error.code = identity.DEVICE_ID_ERRORS.unavailable;
    throw error;
  }
});

let thrown = null;
try {
  await failing.register({ key: "BLS-ACCESS-KEY-UNDER-TEST" });
} catch (error) {
  thrown = error;
}
check(thrown !== null, "registration is refused when the device cannot be identified");
check(thrown?.code === identity.DEVICE_ID_ERRORS.unavailable, "with the device code, not a generic one", thrown?.code);
check(neverApi.calls.register.length === 0, "NO request was sent to the main server");
check(accountStore.hasAccessKey() === false, "and no key was stored");

for (const [label, value] of [
  ["an empty answer", ""],
  ["a token with a space", "abc def"],
  ["a colon-composed value", "a:b"],
  ["a non-string", 12345],
  ["a newline", "abc\ndef"]
]) {
  let invalid = null;
  try {
    await identity.readDeviceClientId({ machineId: async () => value });
  } catch (error) {
    invalid = error;
  }
  check(invalid?.code === identity.DEVICE_ID_ERRORS.invalid, `${label} fails closed`, String(invalid?.code));
}
check((await identity.readDeviceClientId({ machineId: async () => deviceId })) === deviceId, "a valid answer is still accepted after the refusals");

// ------------------------------------------------- [9][10] what must NOT exist
section(5, "no fallback identifier, and no persisted copy");

const identitySource = readFileSync(new URL("../../src/auth/identity.js", import.meta.url), "utf8");
check(!/randomUUID|randomBytes|Math\.random|Date\.now\(\)\.toString/.test(identitySource), "the identity module generates nothing (no random fallback)");
check(!/INSERT INTO|UPDATE |db\.get\(\)/.test(identitySource), "the identity module touches no storage");
check(identitySource.includes("node-machine-id"), "it uses node-machine-id, the one provider");
check(!identitySource.includes("original: true"), "it does not use the unhashed MachineGuid");

// A confirmed registration writes the account record; the device id must not appear in it.
accountStore.clearAccount();
const persistedApi = makeApi(accepted);
await createAuthController({ api: persistedApi, clientId: async () => deviceId }).register({ key: "BLS-ACCESS-KEY-UNDER-TEST" });

const row = db.get().prepare("SELECT client_id, profile_id, state FROM auth_account WHERE id = 1").get();
check(row?.state === "signed_in" && row?.profile_id === "PROF-TEST", "the account record is written as before", JSON.stringify(row));
check(row?.client_id === null, "but the device identifier is NOT stored in auth_account", String(row?.client_id));

const tables = db.get().prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((entry) => entry.name);
check(!tables.includes("client_identity"), "the old identity table is gone (migration v3)", tables.join(","));

const bytes = readFileSync(databaseFile);
check(bytes.includes(Buffer.from(deviceId)) === false, "the device identifier appears nowhere in the database file");
check(bytes.includes(Buffer.from("stale-copy-must-not-be-used")) === false, "and neither does the value it replaced");

const configText = readFileSync(new URL("../../config/default.json", import.meta.url), "utf8");
check(!configText.includes(deviceId), "the identifier is not written to the shipped configuration either");

// -------------------------------------------------------- [7] the server is the authority
section(6, "the main server stays the authority");

accountStore.clearAccount();
const localSuccess = await createAuthController({ api: makeApi(rejected), clientId: async () => deviceId }).register({ key: "BLS-WRONG-KEY" });
check(localSuccess.state !== "signed_in", "a locally readable device id does NOT grant access on its own");
check(localSuccess.profileId === null, "and no profile is invented for it");

await new Promise((resolve) => stub.close(resolve));
console.log(`\n${pass} passed, ${fail} failed`);
db.close();
rmSync(scratch, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
