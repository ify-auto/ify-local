/**
 * TEST HELPER: compose an application with a stubbed main-server boundary and authorize it.
 *
 * This is NOT an authorization bypass. The real auth controller still classifies a real
 * register response and the real authorization gate still runs; only the network transport is
 * replaced, exactly as the suites' Google/WebSocket seams do.
 */

import * as accountStore from '../../src/auth/account-store.js';

const REGISTER = {
  ok: true,
  status: 200,
  text: JSON.stringify({ ok: true, registered: false, profile: 'PROF-AUTH-TEST' })
};

const WHOAMI = {
  ok: true,
  status: 200,
  text: JSON.stringify({
    ok: true,
    profile: { id: 'PROF-AUTH-TEST', fingerprint: 'DEVICE-AUTH-TEST', status: 'active' },
    access: { key: 'TEST-KEY', expires: '2035-01-01T00:00:00.000Z', status: 'active' },
    owner: { id: 'OWNER-AUTH-TEST', status: 'active' }
  })
};

/** A boundary that never touches a network. */
export function authorizedApi() {
  return {
    async register() {
      return REGISTER;
    },
    async whoami() {
      return WHOAMI;
    },
    async payload() {
      return {
        ok: true,
        status: 404,
        text: JSON.stringify({ ok: false, error: 'payload_unavailable', message: 'not in this suite' })
      };
    },
    async event() {
      return { ok: false, status: null, error: 'not_used', message: 'not in this suite' };
    },
    async socket() {
      return { ok: false, message: 'not used in this suite' };
    }
  };
}

/** Signs the application in through its real auth controller, then stops the unused update loop. */
export async function authorize(app, { profileId = 'PROF-AUTH-TEST' } = {}) {
  const result = await app.auth.register({ key: 'TEST-KEY', clientId: 'TEST-CLIENT' });
  if (profileId !== undefined) {
    const current = accountStore.readAccount();
    accountStore.writeAccount({ ...current, profileId });
  }
  app.updates.stop();
  return result;
}
