/**
 * Unit test: the SAVED access key — remembered across launches, sealed at rest, cleared exactly when it
 * must be.
 *
 * Real SQLite, real AES-256-GCM, the real controllers. A "next launch" is a cold reader (a fresh store
 * instance), never a mocked one.
 *
 * Run with: node test/unit/auth-session.test.js
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-auth-session-'));
process.env.LOCAL_DATA_DIR = scratch;

const dbFile = join(scratch, 'session.db');
const db = await import('../../src/sqlite/index.js');
db.open(dbFile);

const { credentialStore, createCredentialStore } = await import('../../src/auth/credential-store.js');
const accountStore = await import('../../src/auth/account-store.js');
const { createAuthController } = await import('../../src/auth/controller.js');
const { accessKeyFile } = await import('../../src/paths.js');

const DEVICE = 'b'.repeat(64);
const KEY = 'BLS-SAVED-KEY-FOR-THIS-MACHINE';
const PROFILE = 'PROF-SAVED';

// ---- the transport shapes the controller classifies (statuses per the CONTRACT) ----------------
const accepted = () => ({ ok: true, status: 200, text: JSON.stringify({ ok: true, registered: false, profile: PROFILE }) });
const acceptedWhoami = () => ({
  ok: true,
  status: 200,
  text: JSON.stringify({
    ok: true,
    profile: { id: PROFILE, fingerprint: DEVICE, status: 'active' },
    access: { key: KEY, expires: null, status: 'active' },
    owner: { id: 'OWNER-1', status: 'active' }
  })
});
/** register: unknown_key is 403 — whoami: unknown_key is 401. The contract is exact. */
const registerRefused = () => ({ ok: true, status: 403, text: JSON.stringify({ ok: false, error: 'unknown_key', message: 'the access key is not recognised' }) });
const whoamiRefused = () => ({ ok: true, status: 401, text: JSON.stringify({ ok: false, error: 'unknown_key', message: 'the access key is not recognised' }) });
const unreachable = () => ({ ok: false, message: 'the server could not be reached' });

/** A stub of the main-server boundary, answering with a VALUE or a FUNCTION returning one. */
function stubApi({ register = null, whoami = null } = {}) {
  const calls = { register: 0, whoami: 0 };
  const answer = (chosen, fallback) => (typeof chosen === 'function' ? chosen() : (chosen ?? fallback()));
  return {
    calls,
    async register() {
      calls.register += 1;
      return answer(register, accepted);
    },
    async whoami() {
      calls.whoami += 1;
      return answer(whoami, acceptedWhoami);
    }
  };
}

const controller = (api) => createAuthController({ api, clientId: async () => DEVICE });

/** A RESTORED install: a confirmed profile record plus the saved key — what a sign-in leaves behind. */
function seed() {
  accountStore.clearAccount();
  accountStore.writeAccount({ state: 'signed_in', connection: 'connected', profileId: PROFILE });
  accountStore.writeAccessKey(KEY);
}

// ------------------------------------------------------------ [1] the saved key
section(1, "the key is saved once and readable on the next launch");

accountStore.clearAccount();
check(accountStore.hasSavedKey() === false, "a fresh install has nothing saved");
check(accountStore.readAccessKey() === null, "and holds nothing in memory");

accountStore.writeAccessKey(KEY);
check(accountStore.readAccessKey() === KEY, "a written key is held for this process");
check(accountStore.hasSavedKey() === true, "and SAVED for the next launch");

const row = db.get().prepare("SELECT key_cipher FROM auth_credential WHERE id = 1").get();
check(typeof row?.key_cipher === "string" && row.key_cipher.startsWith("v1:"), "the saved row is a sealed blob");
check(!row.key_cipher.includes(KEY), "the plaintext key is not in the row");
check(existsSync(accessKeyFile), "the sealing key file exists, outside the database");
check(readFileSync(dbFile).includes(Buffer.from(KEY)) === false, "the plaintext key appears nowhere in the database file");
check(createCredentialStore().read() === KEY, "a cold reader (the next launch) recovers the same key");
check(JSON.stringify(credentialStore.savedAt()).includes(KEY) === false, "the timestamp carries no key");

// ------------------------------------------------- [2] restored, then validated
section(2, "a saved key is validated against the MAIN SERVER on startup");

seed();
const restoredApi = stubApi();
const restored = await controller(restoredApi).startup();
check(restored.state === "signed_in", "the saved key authenticates the next launch", restored.state);
check(restoredApi.calls.whoami === 1, "because the main server was asked (GET /api/client)");
check(restored.profileId === PROFILE, "and its profile is the confirmed one");

// ------------------------------------------------------ [3] transport failures
section(3, "a temporary failure keeps the key; a rejection does not");

seed();
const offline = await controller(stubApi({ whoami: unreachable })).refresh();
check(offline.connection === "disconnected", "an unreachable server is a disconnection, not a rejection", offline.connection);
check(offline.lastError?.code === "unreachable", "the reason is the transport failure", JSON.stringify(offline.lastError));
check(accountStore.hasSavedKey() === true, "and the saved key SURVIVES it");

seed();
const refused = await controller(stubApi({ whoami: whoamiRefused })).refresh();
check(refused.state === "invalid_key", "a contract rejection is terminal", refused.state);
check(refused.lastError?.code === "unknown_key", "with the server reason", JSON.stringify(refused.lastError));
check(accountStore.hasSavedKey() === false, "and the refused key is DELETED, so the next launch asks again");
check(accountStore.readAccessKey() === null, "and nothing is held in memory");

// ------------------------------------------------------------- [4] sign-in path
section(4, "sign-in saves; sign-out clears");

accountStore.clearAccount();
const signedIn = await controller(stubApi()).register({ key: KEY });
check(signedIn.state === "signed_in", "an accepted key signs in", signedIn.state);
check(accountStore.hasSavedKey() === true, "and is SAVED for the next launch");

const signedOut = await controller(stubApi()).signOut();
check(accountStore.hasSavedKey() === false, "sign-out deletes the saved key");
check(accountStore.readAccessKey() === null, "and the held one");

accountStore.clearAccount();
const refusedLogin = await controller(stubApi({ register: registerRefused })).register({ key: "BLS-WRONG" });
check(refusedLogin.state === "invalid_key", "a refused key does not sign in", refusedLogin.state);
check(accountStore.hasSavedKey() === false, "and is not saved");
// THE SETTLE CALLBACK RUNS BEFORE register() RETURNS. The update socket starts there, so the
// authorization snapshot at that instant must already describe the accepted account and key.
{
  let auth = null;
  let duringSettle = null;

  accountStore.clearAccount();
  auth = createAuthController({
    api: stubApi(),
    clientId: async () => DEVICE,
    onSettled: () => {
      if (duringSettle === null) duringSettle = auth.authorization();
    }
  });

  const accepted = await auth.register({ key: KEY });
  check(accepted.state === "signed_in", "the settle-time sign-in is accepted", accepted.state);
  check(duringSettle?.state === "signed_in", "the authorization snapshot during settle is signed in", duringSettle?.state);
  check(duringSettle?.connection === "connected", "and connected", duringSettle?.connection);
  check(duringSettle?.hasKey === true, "and holds the accepted key at settle time");
}



// --------------------------------------------------- [5] an unreadable saved row
section(5, "a saved key that cannot be opened is reported, not hidden");

accountStore.clearAccount();
db.get()
  .prepare("INSERT INTO auth_credential (id, key_cipher, saved_at) VALUES (1, ?, ?)")
  .run("v1:AAAA:BBBB:CCCC", new Date().toISOString());
rmSync(accessKeyFile, { force: true });

check(accountStore.hasSavedKey() === true, "the row is still recorded as saved");
check(accountStore.readAccessKey() === null, "but it cannot be opened");
check(accountStore.readCredentialProblem()?.code === "saved_key_unreadable", "and the problem is REPORTED");
check(
  controller(stubApi()).savedKey().problem?.code === "saved_key_unreadable",
  "so the surface can say why the saved key was unusable"
);

console.log(`\n${pass} passed, ${fail} failed`);
db.close();
rmSync(scratch, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
