/**
 * Unit test: proxy OWNERSHIP and rotation selection.
 *
 * WHAT IS VERIFIED HERE IS THE POLICY, NOT THE NETWORK: which proxy comes next for ONE profile, that a
 * proxy in use belongs to exactly one profile, and that a second profile cannot take it. The probe is a
 * seam, so no socket is opened.
 *
 * Run with: node test/unit/proxy-ownership.test.js
 */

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

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const { createProxyController } = await import('../../src/proxy/index.js');
const { AutomationSession } = await import('../../src/session/session.js');

const proxy = createProxyController({ probe: async () => ({ ok: true }), log: quiet });

const one = (await proxy.add({ url: 'http://127.0.0.1:9201', label: 'one' })).proxy;
const two = (await proxy.add({ url: 'http://127.0.0.1:9202', label: 'two' })).proxy;
const three = (await proxy.add({ url: 'http://127.0.0.1:9203', label: 'three' })).proxy;

// ------------------------------------------------------------------ [1] which proxy comes next
section(1, 'rotation selection is deterministic, per profile, and skips what cannot be used');

check(proxy.nextFor('profile-a', null)?.id === one.id, 'from nothing, the first eligible proxy is chosen');
check(proxy.nextFor('profile-a', one.id)?.id === two.id, 'the next proxy is the following one in order');
check(proxy.nextFor('profile-a', three.id)?.id === one.id, 'the order WRAPS around');
check(proxy.nextFor('profile-a', 'PRX-UNKNOWN')?.id === one.id, 'an unknown "current" starts at the beginning');

await proxy.update(two.id, { enabled: false });
check(proxy.nextFor('profile-a', one.id)?.id === three.id, 'a disabled proxy is skipped');
await proxy.update(two.id, { enabled: true });

// A LEGACY `status` COLUMN IS INERT: there is no test, so nothing may skip a proxy because of one.
db.get().prepare("UPDATE proxies SET status = 'unavailable' WHERE id = ?").run(three.id);
check(
  proxy.nextFor('profile-a', two.id)?.id === three.id,
  'a stored `unavailable` status no longer excludes a proxy (there is no test)',
  JSON.stringify(proxy.nextFor('profile-a', two.id)?.id)
);
db.get().prepare("UPDATE proxies SET status = 'pending' WHERE id = ?").run(three.id);

// ------------------------------------------------------------------ [2] one proxy, one profile
section(2, 'a proxy in use belongs to exactly one profile');

const claimA = proxy.claim(one.id, 'profile-a', { sessionId: 'SESSION-A' });
check(claimA.ok === true, 'profile A reserves a proxy', JSON.stringify(claimA));
check(proxy.ownerOf(one.id)?.ownerKey === 'profile-a', 'and the reservation names it');

const claimB = proxy.claim(one.id, 'profile-b', { sessionId: 'SESSION-B' });
check(claimB.ok !== true && claimB.error === 'proxy_reserved', 'profile B is REFUSED the same proxy', JSON.stringify(claimB));
check(claimB.reservedBy === 'profile-a', 'and is told who holds it', claimB.reservedBy ?? '');

const againA = proxy.claim(one.id, 'profile-a', { sessionId: 'SESSION-A' });
check(againA.ok === true, 'the owner may re-claim it (a restart needs no release first)');

check(proxy.availableFor('profile-a').some((entry) => entry.id === one.id), 'profile A still sees it');
check(!proxy.availableFor('profile-b').some((entry) => entry.id === one.id), 'profile B does NOT see it');
check(proxy.availableFor('profile-b').length === 2, 'but sees the other two', String(proxy.availableFor('profile-b').length));

// ------------------------------------------------------------------ [3] rotation respects ownership
section(3, 'rotation never moves a profile onto a proxy another profile is using');

const nextForB = proxy.nextFor('profile-b', two.id);
check(nextForB?.id === three.id, "profile B's rotation skips the proxy profile A holds", nextForB?.id ?? 'null');
check(proxy.nextFor('profile-a', three.id)?.id === one.id, "profile A rotates through the proxies it may use (its own included)");

// ------------------------------------------------------------------ [4] release
section(4, 'a reservation is released only by the profile that holds it');

const wrongRelease = proxy.release(one.id, 'profile-b');
check(wrongRelease.ok !== true && wrongRelease.error === 'proxy_reserved', 'another profile cannot release it', JSON.stringify(wrongRelease));
check(proxy.ownerOf(one.id)?.ownerKey === 'profile-a', 'and the reservation is unchanged');

const released = proxy.release(one.id, 'profile-a');
check(released.ok === true && released.released === one.id, 'the owner releases it', JSON.stringify(released));
check(proxy.ownerOf(one.id) === null, 'and nobody holds it any more');
check(proxy.claim(one.id, 'profile-b').ok === true, 'so profile B may now take it');

const cleared = proxy.releaseOwner('profile-b');
check(cleared.ok === true && cleared.released.includes(one.id), 'a profile releases everything at once', JSON.stringify(cleared));
check(proxy.owners().length === 0, 'and nothing is reserved afterwards', JSON.stringify(proxy.owners()));

// ------------------------------------------------------------------ [5] sessions reserve through the component
section(5, 'a session reserves its proxy through the component, and gives it back');

const runtime = () => ({
  async applyProxy() {
    return { ok: true, applied: true, scope: 'chrome-profile' };
  },
  async clearProxy() {
    return { ok: true };
  },
  async close() {
    return { ok: true };
  },
  async navigate(url) {
    return { ok: true, url };
  }
});
const controls = () => ({
  async start({ url }) {
    return { ok: true, url };
  },
  stop() {
    return { ok: true };
  },
  status() {
    return { counts: {} };
  }
});

const sessionA = new AutomationSession({
  id: 'SESSION-PROF-A',
  tabId: 1,
  mode: 'headless',
  browser: runtime(),
  controls: controls(),
  proxy,
  localProfileId: 'profile-a',
  defaultTarget: () => 'https://example.com/',
  log: quiet
});
const sessionB = new AutomationSession({
  id: 'SESSION-PROF-B',
  tabId: 2,
  mode: 'headless',
  browser: runtime(),
  controls: controls(),
  proxy,
  localProfileId: 'profile-b',
  defaultTarget: () => 'https://example.com/',
  log: quiet
});

const selectedA = sessionA.selectProxy(two.id);
check(selectedA.ok === true, "profile A's session takes a proxy", JSON.stringify(selectedA));
check(proxy.ownerOf(two.id)?.ownerKey === 'profile-a', 'and the reservation is held for profile A');

const selectedB = sessionB.selectProxy(two.id);
check(selectedB.ok !== true && selectedB.error === 'proxy_reserved', "profile B's session is refused it", JSON.stringify(selectedB));
check(sessionB.proxyId === null, 'and it keeps no proxy rather than sharing one', String(sessionB.proxyId));

check(sessionB.selectProxy(three.id).ok === true, 'it takes a different one instead');
check(proxy.ownerOf(three.id)?.ownerKey === 'profile-b', 'held for profile B');

// Switching away releases what the session held — one proxy, one profile, no leftovers.
const moved = sessionA.selectProxy(one.id);
check(moved.ok === true, 'a session may switch to another proxy', JSON.stringify(moved));
check(proxy.ownerOf(two.id) === null, 'and the previous one is released', JSON.stringify(proxy.ownerOf(two.id)));

const clearedB = sessionB.selectProxy(null);
check(clearedB.ok === true && clearedB.proxyId === null, 'a session may drop its proxy', JSON.stringify(clearedB));
check(proxy.ownerOf(three.id) === null, 'which releases it', JSON.stringify(proxy.ownerOf(three.id)));

// ------------------------------------------------------------------ [6] the snapshot a surface reads
section(6, 'the list a picker reads names what is in use, and counts nothing per session');

const listed = proxy.list();
check(listed.ok === true && listed.proxies.length === 3, 'every proxy is listed', String(listed.proxies.length));
check(Array.isArray(listed.owners), 'with the reservations beside them', JSON.stringify(listed.owners));
check(listed.owners.length === 1 && listed.owners[0].proxyId === one.id, 'the one session A still runs through is named', JSON.stringify(listed.owners));
check(listed.inUse.includes(one.id), 'and reported as in use', JSON.stringify(listed.inUse));
check(listed.proxies.every((entry) => entry.password === undefined), 'and no credential is exposed');

sessionA.selectProxy(null);
check(proxy.owners().length === 0, 'dropping the last proxy leaves nothing reserved', JSON.stringify(proxy.owners()));
check(proxy.list().inUse.length === 0, 'so nothing is in use any more', JSON.stringify(proxy.list().inUse));

const usage = proxy.usage('SESSION-PROF-A');
check(usage.rotations === undefined, 'usage no longer counts rotations', JSON.stringify(usage));
check(usage.proxyId === one.id, 'it names the proxy the session last used', String(usage.proxyId));
check(proxy.noteRotation === undefined, 'and there is no noteRotation to count with');
check(proxy.nextAfter === undefined, 'nor a session-independent "nextAfter"');
check(typeof proxy.nextFor === 'function', 'rotation is asked for BY PROFILE', typeof proxy.nextFor);

// A single eligible proxy is never "rotated" onto itself.
const solo = createProxyController({ probe: async () => ({ ok: true }), log: quiet });
db.get().prepare('DELETE FROM proxies').run();
const only = (await solo.add({ url: 'http://127.0.0.1:9299', label: 'only' })).proxy;
check(solo.nextFor('profile-a', only.id) === null, 'one proxy means nothing to rotate to', String(solo.nextFor('profile-a', only.id)));
check(solo.nextFor('profile-a', null)?.id === only.id, 'but it is still the first choice from nothing');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
