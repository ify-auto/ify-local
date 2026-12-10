/**
 * DIAGNOSTIC: what does a headless session announce itself as on the requests a POPUP makes?
 *
 * WHY THIS EXISTS. The payload's `accept(link)` opens the consent link with `window.open(url, '_blank')`
 * and then waits for the tab to come back to the portal's origin (`_land`, in `BLSIFY.js`). When that wait
 * expires, the session reports
 *
 *   the tab did not come back within 20082 ms (canBook:false)
 *
 * — and a consent link is a SERVER REDIRECT: the mail's link answers 302 to the portal, which then grants
 * the consent. So the request that decides a headless session is the redirect hop of a popup, and that hop
 * is the one request Playwright's per-page user-agent override cannot reach: the browser issues it while
 * the popup is still being attached. If it says `HeadlessChrome`, a site's guard can answer with something
 * that never returns to the portal — which is the message above.
 *
 * WHAT IT MEASURES, exactly as production does it: two loopback origins, A serving a page that opens a
 * popup on B the way the payload does (a script popup, no user gesture), and B answering with a 302 back to
 * A. Every request records the `user-agent` headers that arrived ON THE WIRE, in order.
 *
 *   node tools/probe-popup.mjs            headless: the first launch of this Chrome, then the next one
 *   node tools/probe-popup.mjs --headed   adds one windowed pass, for comparison
 *
 * The first headless pass is COLD (nothing learned about this Chrome build yet); the second is WARM, i.e.
 * what every later session on this machine gets. Nothing is written outside a temporary directory.
 */

import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createBrowserManager } from '../src/browser/manager.js';
import { agentCacheFile } from '../src/browser/chrome.js';

const quiet = { info() {}, warn() {}, problem() {}, error() {} };
const headed = process.argv.includes('--headed');

/** Every user-agent header on the wire, in order, so a duplicate or a replacement is visible. */
function agentHeaders(request) {
  const found = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (String(request.rawHeaders[index]).toLowerCase() === 'user-agent') found.push(request.rawHeaders[index + 1]);
  }
  return found;
}

const isHeadless = (value) => /HeadlessChrome\//.test(String(value ?? ''));

let portal = 0;
let links = 0;
/** The requests one run received: `{ where, path, agents }`. */
const seen = [];

const linkHost = createServer((request, response) => {
  seen.push({ where: 'link host', path: request.url, agents: agentHeaders(request) });
  // THE MAIL LINK: one redirect back to the portal, which is what makes the tab "land".
  response.writeHead(302, { location: `http://127.0.0.1:${portal}/back` });
  response.end();
});

const portalHost = createServer((request, response) => {
  seen.push({ where: 'portal', path: request.url, agents: agentHeaders(request) });
  if (request.url === '/back') {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>consent</title><p>the portal, after the redirect</p>');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html' });
  // THE PAYLOAD'S OWN MOVE: a script popup with no user gesture, then `_land`'s poll of `tab.location`.
  response.end(`<!doctype html><title>portal</title><script>
    window.__probe = { opened: null, landed: null, href: null, ms: null };
    const started = Date.now();
    const tab = window.open('http://127.0.0.1:${links}/link', '_blank');
    window.__probe.opened = Boolean(tab);
    const tick = () => {
      if (!tab) return;
      if (tab.closed) { window.__probe.landed = false; window.__probe.ms = Date.now() - started; return; }
      let href = null;
      try { href = String((tab.location && tab.location.href) || ''); } catch (error) { href = null; }
      if (href && /^https?:/i.test(href) && href.indexOf(location.origin) === 0) {
        window.__probe.landed = true;
        window.__probe.href = href;
        window.__probe.ms = Date.now() - started;
        return;
      }
      if (Date.now() - started > 8000) { window.__probe.landed = false; window.__probe.ms = Date.now() - started; return; }
      setTimeout(tick, 150);
    };
    tick();
  </script>`);
});

linkHost.listen(0, '127.0.0.1');
await once(linkHost, 'listening');
links = linkHost.address().port;
portalHost.listen(0, '127.0.0.1');
await once(portalHost, 'listening');
portal = portalHost.address().port;

const root = mkdtempSync(join(tmpdir(), 'ify-probe-popup-'));
// FORGET WHAT A PREVIOUS RUN LEARNED, so the first pass measures an honest cold start (a fresh machine).
const cacheFile = agentCacheFile();
try {
  rmSync(cacheFile, { force: true });
} catch {
  // Nothing cached yet.
}
console.log(`portal   http://127.0.0.1:${portal}/`);
console.log(`link     http://127.0.0.1:${links}/link  → 302 → /back`);
console.log(`profiles ${root}`);
console.log(`cache    ${cacheFile} (cleared)\n`);

/** One launch, one page, one popup, and the requests it produced. */
async function pass(label, headless, sessionId) {
  seen.length = 0;
  const manager = createBrowserManager({ root, settings: () => ({ headless }), log: quiet });
  const opened = await manager.open({ sessionId, headless });
  if (opened.ok !== true) {
    console.log(`${label}: THE BROWSER COULD NOT START — ${opened.message ?? JSON.stringify(opened)}\n`);
    return null;
  }

  const page = opened.context.pages()[0] ?? (await opened.context.newPage());
  await page.goto(`http://127.0.0.1:${portal}/`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const probe = await page.evaluate(() => window.__probe ?? null).catch(() => null);

  console.log(label);
  console.log(`  popup opened   ${probe?.opened === true ? 'yes' : 'NO'}`);
  console.log(
    `  came back      ${probe?.landed === true ? `yes, in ${probe.ms} ms → ${probe.href}` : `no (${probe?.ms ?? '?'} ms)`}`
  );
  console.log(`  pages          ${opened.context.pages().length}`);
  console.log('  requests:');
  for (const entry of seen) {
    const agents = entry.agents.length ? entry.agents.join(' | ') : '(none)';
    const flag = entry.agents.some(isHeadless) ? '   ← HEADLESS' : '';
    console.log(`    ${entry.where.padEnd(9)} ${String(entry.path).padEnd(18)} ${agents}${flag}`);
  }
  const leaked = seen.filter((entry) => entry.agents.some(isHeadless));
  console.log(
    leaked.length
      ? `  VERDICT        ${leaked.length} request(s) announced HeadlessChrome — a guard can act on that\n`
      : '  VERDICT        every request announced the windowed name — nothing to correct\n'
  );

  await manager.closeAll({ reason: 'probe' }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 300));
  return probe;
}

await pass('COLD headless (the first launch of this Chrome on this machine)', true, 'SESSION-POPUP01');
await pass('WARM headless (what every later session gets)', true, 'SESSION-POPUP02');
if (headed) await pass('HEADFUL, for comparison', false, 'SESSION-POPUP03');

try {
  rmSync(root, { recursive: true, force: true });
} catch {
  // A browser still releasing the directory keeps it; a temporary directory is not worth a fight.
}

portalHost.close();
linkHost.close();
