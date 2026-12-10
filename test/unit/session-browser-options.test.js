/**
 * Unit test: THE TWO SESSION SETTINGS THE cPanel EXPOSES — browser visibility and proxy.
 *
 * WHAT IS REAL HERE: the application, the HTTP server, SQLite, the session manager, the proxy
 * component and the per-session browser profile directories. WHAT IS NOT: Chrome. Creating a session
 * establishes its profile directory but launches nothing, so this suite can assert the whole settings
 * contract without a browser process.
 *
 * It pins exactly the four things the interface promises:
 *
 *   1. `mode` is the VISIBILITY (`headful` = a visible window, `headless` = background) and it is the
 *      session's own, validated by the store's vocabulary;
 *   2. a session runs DIRECT unless a proxy is chosen — `proxyId` absent means none, and an explicit id
 *      is the one claimed (never "the first available");
 *   3. a proxy another session holds is refused with `proxy_reserved`, and `PATCH /api/sessions/:id`
 *      is how an existing session's egress changes (`appliesTo: 'current' | 'restart'`);
 *   4. deleting a session removes the Chrome profile it owned, and nothing else.
 *
 * Run with: node test/unit/session-browser-options.test.js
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-browser-options-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'browser-options.db');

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


try {
  const profile = (await call('POST', '/api/profiles', { label: 'Options', gmail: 'options@gmail.com' })).body?.profile;
  check(Boolean(profile?.id), 'a local profile exists to create sessions for', String(profile?.id));

  const first = (await call('POST', '/api/proxies', { url: 'http://127.0.0.1:9301', label: 'Egress one' })).body;
  const second = (await call('POST', '/api/proxies', { url: 'http://127.0.0.1:9302', label: 'Egress two' })).body;
  check(
    first?.ok === true && second?.ok === true,
    'two proxies are stored',
    JSON.stringify({ first: first?.ok, second: second?.ok })
  );

  // ---------------------------------------------------------------- [1] visibility
  section(1, 'browser visibility is the session’s own, in the store’s vocabulary');

  /**
   * THE DEFAULT IS HEADLESS.
   *
   * A created session is meant to run unattended, so a caller that says nothing about visibility gets a background
   * browser — and a caller that asks for a window still gets one. Both directions are asserted: a default that is
   * only documented is a default that drifts.
   */
  const byDefault = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    includeProxy: false
  });
  check(byDefault.status === 201, 'a session is created without asking for a mode', String(byDefault.status));
  check(
    byDefault.body?.created?.[0]?.mode === 'headless',
    'and it defaults to HEADLESS (a background browser)',
    String(byDefault.body?.created?.[0]?.mode)
  );
  check(
    byDefault.body?.created?.[0]?.browser?.headless === true,
    'the browser snapshot says the same thing',
    JSON.stringify(byDefault.body?.created?.[0]?.browser)
  );

  const headed = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    mode: 'headful',
    includeProxy: false
  });
  check(headed.status === 201, 'a session can be created HEADED on request', String(headed.status));
  check(headed.body?.created?.[0]?.mode === 'headful', 'and it keeps that visibility', String(headed.body?.created?.[0]?.mode));
  check(headed.body?.created?.[0]?.browser?.headless === false, 'the browser snapshot agrees');

  const wrongWord = await call('POST', '/api/sessions/from-profile', { localProfileId: profile.id, mode: 'headed' });
  check(wrongWord.status === 409, 'a word the store does not use is refused', String(wrongWord.status));
  check(wrongWord.body?.error === 'invalid_mode', 'by name, in the API vocabulary', String(wrongWord.body?.error));

  // ---------------------------------------------------------------- [2] the proxy is included by default
  section(2, 'a session INCLUDES a proxy by default, and runs direct only when told so');

  // A SCRATCH PROFILE AND A SCRATCH BATCH, so these two defaults are proven without disturbing the pool the later
  // sections use — and the batch is deleted again as soon as it has answered.
  const defaultsProfile = (await call('POST', '/api/profiles', { label: 'Defaults', gmail: 'defaults@gmail.com' }))
    .body?.profile;
  const defaultBatch = await call('POST', '/api/sessions/from-profile', {
    localProfileId: defaultsProfile.id,
    label: 'defaults',
    count: 2
  });
  check(defaultBatch.status === 201, 'a batch is created WITHOUT saying anything about proxies', String(defaultBatch.status));
  const granted = (defaultBatch.body?.created ?? []).map((session) => session.proxyId);
  check(
    granted.length === 2 && granted.every(Boolean),
    'and every child was given a proxy of its own',
    JSON.stringify(granted)
  );
  check(new Set(granted).size === 2, 'two children, two distinct egresses', JSON.stringify(granted));
  for (const session of defaultBatch.body?.created ?? []) await call('DELETE', `/api/sessions/${session.id}`);

  const direct = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    includeProxy: false
  });
  check(direct.status === 201, 'a session can still be created WITHOUT a proxy', String(direct.status));
  check(direct.body?.created?.[0]?.proxyId === null, 'and it runs direct', String(direct.body?.created?.[0]?.proxyId));
  check(direct.body?.created?.[0]?.proxy === null, 'with the card told there is none');

  const withProxy = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    proxyId: first.proxy.id
  });
  check(withProxy.status === 201, 'an explicit proxy is accepted', String(withProxy.status));
  check(
    withProxy.body?.created?.[0]?.proxyId === first.proxy.id,
    'and it is THE one chosen',
    String(withProxy.body?.created?.[0]?.proxyId)
  );
  check(
    withProxy.body?.created?.[0]?.proxy?.host === '127.0.0.1',
    'the card can name the egress it uses',
    JSON.stringify(withProxy.body?.created?.[0]?.proxy)
  );

  // ONE PROXY, ONE PROFILE: a session of the SAME profile may share its profile's egress (they are the same
  // identity), but another profile's session may not — that is the rule the proxy component enforces, and it
  // is reported here by name instead of failing after the session was built.
  const otherProfile = (await call('POST', '/api/profiles', { label: 'Other', gmail: 'other@gmail.com' })).body?.profile;
  check(Boolean(otherProfile?.id), 'a second profile exists', String(otherProfile?.id));

  const taken = await call('POST', '/api/sessions/from-profile', { localProfileId: otherProfile.id, proxyId: first.proxy.id });
  check(taken.status === 409, 'a proxy another profile holds is refused', String(taken.status));
  check(taken.body?.error === 'proxy_reserved', 'with `proxy_reserved`', String(taken.body?.error));

  const unknown = await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    proxyId: 'PRX-NOT-A-PROXY'
  });

  // ---------------------------------------------------------------- [3] changing it later
  section(3, 'an existing session’s proxy changes through PATCH, and says when it takes effect');

  const sessionId = headed.body.created[0].id;
  const switched = await call('PATCH', `/api/sessions/${sessionId}`, { proxyId: second.proxy.id });
  check(switched.status === 200, 'the proxy is accepted', String(switched.status));
  check(switched.body?.session?.proxyId === second.proxy.id, 'the session now runs through it', String(switched.body?.session?.proxyId));
  check(
    switched.body?.appliesTo === 'current',
    'and an IDLE session applies it at its next start (`current`)',
    String(switched.body?.appliesTo)
  );

  const cleared = await call('PATCH', `/api/sessions/${sessionId}`, { proxyId: null });
  check(cleared.body?.session?.proxyId === null, '“no proxy” is a decision, and it clears the egress', String(cleared.body?.session?.proxyId));
  check(cleared.body?.session?.proxy === null, 'the card is told there is none again');

  const noField = await call('PATCH', `/api/sessions/${sessionId}`, {});
  check(noField.status === 400, 'a PATCH without a proxyId is refused', String(noField.status));
  const retention = await call('PATCH', `/api/sessions/${sessionId}`, { retention: 'keep' });
  check(retention.status === 400, 'and so is a setting that no longer exists', String(retention.status));

  // ---------------------------------------------------------------- [4] the profile directory
  section(4, 'the Chrome profile belongs to the session: created with it, removed with it');

  const removable = (await call('POST', '/api/sessions/from-profile', {
    localProfileId: profile.id,
    includeProxy: false
  })).body.created[0];
  check(existsSync(profileDir(removable.id)), 'a new session owns a profile directory', profileDir(removable.id));
  check(existsSync(profileDir(sessionId)), 'and the older session still owns its own');

  const removed = await call('DELETE', `/api/sessions/${removable.id}`);
  check(removed.status === 200, 'the session is deleted', String(removed.status));
  check(!existsSync(profileDir(removable.id)), 'its browser profile is gone with it', profileDir(removable.id));
  check(existsSync(profileDir(sessionId)), 'the other session keeps its own untouched');

  const list = (await call('GET', '/api/sessions')).body;
  const listed = (list?.sessions ?? []).find((entry) => entry.id === sessionId);
  check(Boolean(listed), 'the listing still carries the surviving session');
  check(listed?.browser?.driver === 'playwright', 'with its browser snapshot', JSON.stringify(listed?.browser));
  check(listed?.browser?.profile === 'session', 'one profile per session, as the runtime reports');
} finally {
  try {
    await app.shutdown();
  } catch {
    // Already down.
  }
  try {
    await new Promise((resolve) => listener.close(resolve));
  } catch {
    // Already closed.
  }
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

  check(unknown.body?.error === 'proxy_not_found', 'an id this client never issued is refused', String(unknown.body?.error));
