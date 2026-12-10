/**
 * UNIT: the pure authorization verdict used by every extension/payload gate.
 */

import { classifyAuthorization, AUTHORIZATION_STATES } from '../../src/auth/authorization.js';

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

const base = {
  state: 'signed_in',
  connection: 'connected',
  hasKey: true,
  keyStatus: 'active',
  profileStatus: 'active',
  ownerStatus: 'active',
  keyExpires: '2035-01-01T00:00:00.000Z'
};
const now = new Date('2026-11-21T00:00:00.000Z');

section(1, 'a currently confirmed account is valid');

check(classifyAuthorization(base, { now }).state === AUTHORIZATION_STATES.valid, 'signed in + connected + active key is valid');
check(classifyAuthorization(base, { now }).ok === true, 'and its ok flag is true');
check(classifyAuthorization({ ...base, keyExpires: null }, { now }).ok === true, 'an absent expiry does not invent one');
check(
  classifyAuthorization({ ...base, keyStatus: null, profileStatus: null, ownerStatus: null }, { now }).ok === true,
  'absent optional statuses do not fail closed by accident'
);

section(2, 'anything short of a confirmed account is not valid');

check(classifyAuthorization(null, { now }).state === AUTHORIZATION_STATES.lost, 'a missing snapshot is lost');
check(classifyAuthorization({ ...base, state: 'signed_out' }, { now }).state === AUTHORIZATION_STATES.lost, 'signed out is lost');
check(classifyAuthorization({ ...base, state: 'invalid_key' }, { now }).state === AUTHORIZATION_STATES.lost, 'invalid_key is lost');
check(classifyAuthorization({ ...base, hasKey: false }, { now }).state === AUTHORIZATION_STATES.lost, 'a missing key is lost');
check(classifyAuthorization({ ...base, keyStatus: 'expired' }, { now }).state === AUTHORIZATION_STATES.lost, 'an expired key status is lost');
check(classifyAuthorization({ ...base, profileStatus: 'revoked' }, { now }).state === AUTHORIZATION_STATES.lost, 'a revoked profile is lost');
check(classifyAuthorization({ ...base, ownerStatus: 'disabled' }, { now }).state === AUTHORIZATION_STATES.lost, 'a disabled owner is lost');
check(
  classifyAuthorization({ ...base, keyExpires: '2020-01-01T00:00:00.000Z' }, { now }).reason === 'key_expired',
  'a past expiry is lost with the key_expired reason'
);
check(
  classifyAuthorization({ ...base, keyExpires: 'not-a-date' }, { now }).reason === 'key_expiry_invalid',
  'an unreadable expiry fails closed'
);

section(3, 'a transient connection is unconfirmed, never purged as lost');

check(
  classifyAuthorization({ ...base, connection: 'disconnected' }, { now }).state === AUTHORIZATION_STATES.unconfirmed,
  'a disconnected account is unconfirmed'
);
check(
  classifyAuthorization({ ...base, connection: 'unavailable' }, { now }).state === AUTHORIZATION_STATES.unconfirmed,
  'an unavailable connection is unconfirmed'
);
check(
  classifyAuthorization({ ...base, connection: 'checking' }, { now }).state === AUTHORIZATION_STATES.unconfirmed,
  'a check in progress is unconfirmed'
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
