/**
 * Unit tests: authentication.
 *
 * Covers the state machine, the response classifier, the client-identity composition, the account
 * store (including that the key never lands in the database) and the controller's sign-in, refresh,
 * rejection, disconnect and sign-out paths — with a scripted transport, so every branch is reachable
 * without a server.
 *
 * Run with: node test/unit/auth.test.js
 */

import * as db from '../../src/sqlite/index.js';
import {
  ACCOUNT_STATES,
  CONNECTION_STATES,
  actionsFor,
  applyEvent,
  createSnapshot,
  mapRejection
} from '../../src/auth/auth-state.js';
import { classify } from '../../src/auth/server-response.js';
import { DEVICE_ID_ERRORS, isValidDeviceId, peekDeviceClientId, readDeviceClientId, resetDeviceClientId } from '../../src/auth/identity.js';
import {
  clearAccount,
  credentials,
  readAccessKey,
  readAccount,
  writeAccessKey,
  writeAccount
} from '../../src/auth/account-store.js';
import { createAuthController } from '../../src/auth/controller.js';

let pass = 0;
let fail = 0;
const ok = (label) => {
  pass += 1;
  console.log(`  PASS  ${label}`);
};
const bad = (label, detail = '') => {
  fail += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
};
const check = (condition, label, detail = '') => (condition ? ok(label) : bad(label, detail));
const section = (n, title) => console.log(`\n[${n}] ${title}`);

/** A transport answer, as the boundary would produce it. */
const answer = (status, body) => ({ ok: true, status, text: JSON.stringify(body) });

/** A scripted main-server boundary: each endpoint answers with the queued value. */
function scriptedApi({ register = null, whoami = null } = {}) {
  const calls = [];
  return {
    calls,
    register(payload) {
      calls.push({ use: 'register', payload });
      return register ?? { ok: false, message: 'no script' };
    },
    whoami() {
      calls.push({ use: 'whoami' });
      return whoami ?? { ok: false, message: 'no script' };
    }
  };
}

const REGISTERED = answer(200, { ok: true, registered: false, profile: 'PROF-A7K-91X-M4Z' });
const WHOAMI = answer(200, {
  ok: true,
  profile: { id: 'PROF-A7K-91X-M4Z', fingerprint: 'device:profile', status: 'active' },
  access: { key: 'BLS-SECRET', expires: '2030-01-01T00:00:00.000Z', status: 'active' },
  owner: { id: 'OWN-A7K-91X-M4Z', status: 'active' }
});

try {
  db.open(':memory:');

  // ------------------------------------------------------------------ [1] the state machine
  section(1, 'the account state machine');
  check(
    ACCOUNT_STATES.length === 5 && ACCOUNT_STATES.includes('invalid_key'),
    'the five account states are the contract'
  );
  check(
    CONNECTION_STATES.includes('disconnected') && CONNECTION_STATES.length === 5,
    'the five connection states are the contract'
  );

  const signedOut = createSnapshot({ state: 'signed_out' });
  const submitted = applyEvent(signedOut, { type: 'submit' });
  check(submitted.ok === true && submitted.snapshot.state === 'signing_in', 'a submission enters signing_in');
  check(
    applyEvent(submitted.snapshot, { type: 'submit' }).error === 'refused_transition',
    'a second submission while signing_in is refused'
  );

  const accepted = applyEvent(submitted.snapshot, {
    type: 'registerResult',
    from: 'signed_out',
    result: { kind: 'accepted', data: { profileId: 'PROF-1', registered: true, clientId: 'device:profile' } }
  });
  check(
    accepted.snapshot.state === 'signed_in' && accepted.snapshot.connection === 'connected',
    'an accepted registration is signed_in + connected'
  );
  check(
    applyEvent(accepted.snapshot, { type: 'submit' }).error === 'refused_transition',
    'a signed-in account refuses a new submission'
  );
  check(actionsFor(accepted.snapshot).includes('sign_out'), 'a signed-in account may sign out');

  const rejected = applyEvent(submitted.snapshot, {
    type: 'registerResult',
    from: 'signed_out',
    result: { kind: 'rejected', code: 'unknown_key', status: 403, message: 'nope' }
  });
  check(rejected.snapshot.state === 'invalid_key', 'unknown_key maps to invalid_key');
  check(
    applyEvent(
      { ...accepted.snapshot, profileId: 'PROF-1' },
      { type: 'refreshResult', result: { kind: 'rejected', code: 'profile_limit', status: 403 } }
    ).snapshot.state === 'account_error',
    'profile_limit maps to account_error, not invalid_key'
  );
  check(mapRejection('made_up_code') === null, 'an unknown code carries no account verdict');
  check(
    applyEvent(accepted.snapshot, {
      type: 'refreshResult',
      result: { kind: 'rejected', code: 'made_up_code', status: 500 }
    }).snapshot.state === 'signed_in',
    'an unknown rejection never changes the account state'
  );
  check(
    applyEvent(accepted.snapshot, { type: 'refreshResult', result: { kind: 'malformed', message: 'junk' } }).snapshot
      .connection === 'disconnected',
    'an unreadable answer is a disconnection, and the account is retained'
  );
  check(
    applyEvent(submitted.snapshot, {
      type: 'registerResult',
      from: 'signed_out',
      result: { kind: 'unreachable', message: 'offline' }
    }).snapshot.state === 'signed_out',
    'an unreachable registration returns to the pre-submit state'
  );
  check(
    applyEvent(submitted.snapshot, {
      type: 'registerResult',
      from: 'invalid_key',
      result: { kind: 'malformed', message: 'odd 2xx' }
    }).snapshot.state === 'account_error',
    'an unconfirmable 2xx registration is account_error'
  );
  check(
    applyEvent(accepted.snapshot, { type: 'signOut' }).snapshot.state === 'signed_out',
    'sign-out clears the account'
  );

  // ------------------------------------------------------------------ [2] the classifier
  section(2, 'the response classifier');
  const good = classify(REGISTERED, 'register');
  check(good.kind === 'accepted' && good.data.profileId === 'PROF-A7K-91X-M4Z', 'a register success is accepted');
  check(
    classify(answer(201, { ok: true, registered: true, profile: 'P' }), 'register').data.registered === true,
    '201 is accepted too'
  );
  check(
    classify(answer(403, { ok: false, error: 'unknown_key', message: 'x' }), 'register').kind === 'rejected',
    'a contract-matched rejection is rejected'
  );
  check(
    classify(answer(401, { ok: false, error: 'unknown_key', message: 'x' }), 'register').kind === 'unknown',
    'a code with the wrong status is unknown, not rejected'
  );
  check(
    classify(answer(200, { ok: true }), 'whoami').kind === 'malformed',
    'a body off the success shape is malformed'
  );
  check(classify({ ok: false, message: 'offline' }, 'whoami').kind === 'unreachable', 'no response is unreachable');
  const who = classify(WHOAMI, 'whoami');
  check(who.kind === 'accepted' && who.data.keyStatus === 'active', 'whoami is accepted');
  check(
    !('key' in who.data) && JSON.stringify(who.data).indexOf('BLS-SECRET') === -1,
    'the echoed access key is dropped'
  );

  // ------------------------------------------------------------------ [3] identity
  section(3, 'the device identity (the Windows installation)');
  check(isValidDeviceId('abc-123_X.y'), 'a header-safe token is accepted');
  check(
    !isValidDeviceId('has space') && !isValidDeviceId('has:colon') && !isValidDeviceId(''),
    'a space, a colon or an empty value is refused'
  );

  // The full contract lives in `test/unit/device-identity.test.js`; here it is only established that
  // the auth layer asks for the DEVICE (and never composes or stores an identity of its own).
  check(typeof readDeviceClientId === 'function', 'the identity module resolves the device on demand');
  let unavailable = null;
  try {
    await readDeviceClientId({
      machineId: async () => {
        throw new Error('registry unreadable');
      }
    });
  } catch (error) {
    unavailable = error;
  }
  check(unavailable?.code === DEVICE_ID_ERRORS.unavailable, 'a provider failure is a typed refusal', unavailable?.code);

  const injected = await readDeviceClientId({ machineId: async () => 'a'.repeat(64) });
  check(injected === 'a'.repeat(64), 'an injected provider is used as given');
  check(peekDeviceClientId() === null, 'an injected value is not remembered as this process’s device');
  resetDeviceClientId();

  // ------------------------------------------------------------------ [4] the account store
  section(4, 'the account store');
  check(readAccessKey() === null && readAccount().state === 'signed_out', 'a fresh store is signed out');
  writeAccount(createSnapshot({ state: 'signed_in', clientId: 'device:profile', profileId: 'PROF-1' }));
  check(readAccount().profileId === 'PROF-1', 'the non-secret record round-trips');
  check((await credentials()) === null, 'a record without a held key yields no credentials');

  const columns = db.get().prepare('PRAGMA table_info(auth_account)').all().map((column) => column.name);
  check(
    !['key', 'access_key', 'password', 'secret', 'token'].some((name) => columns.includes(name)),
    'the account table has no credential column'
  );

  writeAccessKey('BLS-TEST-KEY');
  check(readAccessKey() === 'BLS-TEST-KEY', 'the key is held in memory');
  const stored = JSON.stringify(db.get().prepare('SELECT * FROM auth_account').all());
  check(stored.indexOf('BLS-TEST-KEY') === -1, 'the key never reaches the database');
  check(
    (await credentials({ deviceId: async () => 'a'.repeat(64) }))?.profileId === 'PROF-1',
    'a held key, a confirmed record and an identified device yield credentials'
  );

  clearAccount();
  check(readAccessKey() === null && readAccount().state === 'signed_out', 'clearing removes both halves');

  // ------------------------------------------------------------------ [5] the controller
  section(5, 'the controller');
  const acceptApi = scriptedApi({ register: REGISTERED, whoami: WHOAMI });
  const accepting = createAuthController({ api: acceptApi, clientId: () => 'device:profile' });
  const signedIn = await accepting.register({ key: 'BLS-TEST-KEY' });
  check(
    signedIn.state === 'signed_in' && signedIn.profileId === 'PROF-A7K-91X-M4Z',
    'a confirmed registration signs in'
  );
  check(readAccessKey() === 'BLS-TEST-KEY', 'the key is stored only after confirmation');
  check(
    acceptApi.calls[0].payload.clientId === 'device:profile' && acceptApi.calls[0].payload.key === 'BLS-TEST-KEY',
    'the registration carries the composed identity and the key'
  );

  const refreshed = await accepting.refresh();
  check(
    refreshed.state === 'signed_in' && refreshed.keyExpires === '2030-01-01T00:00:00.000Z',
    'a refresh fills the statuses'
  );
  check(JSON.stringify(refreshed).indexOf('BLS-TEST-KEY') === -1, 'no snapshot contains the key');

  await accepting.signOut();
  check(readAccessKey() === null && readAccount().state === 'signed_out', 'sign-out clears the record and the key');

  const rejectApi = scriptedApi({ register: answer(403, { ok: false, error: 'unknown_key', message: 'nope' }) });
  const rejecting = createAuthController({ api: rejectApi, clientId: () => 'device:profile' });
  const invalid = await rejecting.register({ key: 'BLS-WRONG' });
  check(invalid.state === 'invalid_key', 'a rejected key is invalid_key');
  check(readAccessKey() === null, 'a rejected key is never stored');

  const offlineApi = scriptedApi({ register: { ok: false, message: 'the server could not be reached' } });
  const offline = createAuthController({ api: offlineApi, clientId: () => 'device:profile' });
  clearAccount();
  const disconnected = await offline.register({ key: 'BLS-TEST-KEY' });
  check(
    disconnected.state === 'signed_out' && disconnected.connection === 'disconnected',
    'an unreachable server retains the pre-submit state and marks the connection',
    `${disconnected.state}/${disconnected.connection}`
  );

  // A sign-out while a registration is in flight must win: the late answer is discarded.
  let release = null;
  const slowApi = {
    calls: [],
    register: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    whoami: () => WHOAMI
  };
  const slow = createAuthController({ api: slowApi, clientId: () => 'device:profile' });
  const pending = slow.register({ key: 'BLS-LATE' });
  // Let the submission reach the transport, so the sign-out lands while the REQUEST is in flight.
  await new Promise((resolve) => setImmediate(resolve));
  await slow.signOut();
  release(REGISTERED);
  const late = await pending;
  check(
    late.state === 'signed_out' && readAccessKey() === null,
    'a late answer cannot resurrect a signed-out account',
    `${late.state}/${String(readAccessKey())}`
  );
} finally {
  db.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
