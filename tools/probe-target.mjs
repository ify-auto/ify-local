/**
 * DIAGNOSTIC: does the session's browser reach the MANIFEST'S TARGET, and does a person's Chrome reach it
 * any differently?
 *
 * It reads the target out of the ACTIVE payload manifest — `pages[].target` — and loads that ONE url three
 * ways:
 *
 *   A  the session's browser, exactly as production launches it (launch options, native binding, injection);
 *   B  the same Chrome started the way a person starts it, with Chrome's own remote debugging attached
 *      (no Playwright anywhere in the process);
 *   C  a plain HTTP client — no browser at all.
 *
 * C is the control that separates the two kinds of refusal: if the guard is served to C as well, the block
 * is the ADDRESS or the network, not the browser. If only A is refused, it is a browser fingerprint. If all
 * three get through, the origin is reachable and any refusal was something else (a cookie, a rate limit).
 *
 *   node tools/probe-target.mjs                     the manifest under server/payloads/blsify (latest)
 *   node tools/probe-target.mjs --version 3.3.1     one version
 *   node tools/probe-target.mjs --url https://…     an explicit url
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBrowserManager } from '../src/browser/manager.js';

const quiet = { info() {}, warn() {}, problem() {}, error() {} };
const here = dirname(fileURLToPath(import.meta.url));
const payloadRoot = resolve(here, '..', '..', 'server', 'payloads', 'blsify');

/** The manifest's own target, or null. */
function targetOf(version) {
  const dir = version ? join(payloadRoot, version) : null;
  const chosen =
    dir ??
    readdirSync(payloadRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
      .at(-1);
  if (!chosen) return null;
  const file = join(payloadRoot, chosen, 'manifest.json');
  if (!existsSync(file)) return null;
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  const pages = Array.isArray(manifest.pages) ? manifest.pages : [];
  const page = pages.find((entry) => typeof entry?.target === 'string' && entry.target.trim()) ?? null;
  return page ? { version: chosen, pageId: page.id ?? null, url: page.target.trim(), match: page.match ?? [] } : null;
}

const argOf = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? null : null;
};

/**
 * `--proxy http://user:pass@host:port` — the same egress a session uses. A Cloudflare refusal is answered
 * by the ADDRESS as often as by the browser, so the three runs have to share it.
 */
function proxyOf(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const connection = { server: `${parsed.protocol}//${parsed.host}` };
    if (parsed.username) connection.username = decodeURIComponent(parsed.username);
    if (parsed.password) connection.password = decodeURIComponent(parsed.password);
    return { ...connection, url: raw };
  } catch {
    return null;
  }
}

const wanted = argOf('--version');
const explicit = argOf('--url');
const proxy = proxyOf(argOf('--proxy'));
const target = explicit ? { version: 'explicit', pageId: null, url: explicit, match: [] } : targetOf(wanted);

if (!target) {
  console.log('  SKIP  no payload manifest with a page target was found under server/payloads/blsify');
  process.exit(0);
}

/** What a guard page looks like, in one predicate. */
const GUARD = /BLS-SEC|security check|unusual activity|access denied|blocked|forbidden|just a moment|captcha/i;

/** The facts that answer the question. */
const factsOf = ({ url, status, title, body, finalUrl }) => ({
  url: finalUrl ?? url,
  status: status ?? null,
  redirected: Boolean(finalUrl && finalUrl !== url),
  title: String(title ?? '').slice(0, 120),
  guard: GUARD.test(`${title ?? ''}\n${body ?? ''}`),
  body: String(body ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
});

/** RUN A — the session's browser, exactly as production launches it. */
async function runSession(root) {
  const manager = createBrowserManager({ root: join(root, 'profiles'), log: quiet });
  const opened = await manager.open({
    sessionId: 'SESSION-TARGET01',
    headless: false,
    // THE SAME EGRESS the session would use: a refusal is answered by the address as often as by the browser.
    proxy: proxy ? { id: 'PROBE', server: proxy.server, username: proxy.username, password: proxy.password } : null,
    bridge: async () => ({ ok: true, data: null })
  });
  if (opened.ok !== true) return { run: 'A session', error: JSON.stringify(opened).slice(0, 200) };
  const page = opened.context.pages()[0] ?? (await opened.context.newPage());
  const response = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((error) => {
    return { error: String(error?.message ?? error).slice(0, 200) };
  });
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const seen = await page
    .evaluate(() => {
      const nativeOf = (holder, key) => {
        try {
          const d = Object.getOwnPropertyDescriptor(holder, key);
          return d && d.get ? /\[native code\]/.test(Function.prototype.toString.call(d.get)) : null;
        } catch (error) {
          return null;
        }
      };
      return {
        title: document.title,
        body: document.body ? document.body.innerText : '',
        webdriver: navigator.webdriver,
        webdriverNative: nativeOf(Navigator.prototype, 'webdriver'),
        globals: Object.getOwnPropertyNames(window).filter((key) => /playwright|__pw/i.test(key))
      };
    })
    .catch(() => ({ title: '', body: '', webdriver: null, webdriverNative: null, globals: [] }));
  const finalUrl = page.url();
  await opened.context.close();
  return {
    run: 'A session',
    ...factsOf({ url: target.url, status: response?.status?.(), title: seen.title, body: seen.body, finalUrl }),
    fingerprint: `webdriver=${seen.webdriver} native=${seen.webdriverNative} playwright-globals=${seen.globals.length}`
  };
}

/** RUN B — the same Chrome a person starts, observed through Chrome's own remote debugging (no Playwright). */
async function runPlainChrome(root) {
  const binary =
    String(process.env.CHROME_EXECUTABLE_PATH ?? '').trim() ||
    join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe');
  if (!existsSync(binary)) return { run: 'B chrome', error: 'no Chrome binary found' };

  const port = 9300 + Math.floor(Math.random() * 400);
  const child = spawn(
    binary,
    [
      `--user-data-dir=${join(root, 'plain-profile')}`,
      `--remote-debugging-port=${port}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      // Chrome takes the proxy at launch (credentials it cannot take; use a session run for those).
      ...(proxy ? [`--proxy-server=${proxy.server}`] : []),
      target.url
    ],
    { stdio: 'ignore', detached: false }
  );

  const until = Date.now() + 20000;
  let pageTarget = null;
  while (Date.now() < until && !pageTarget) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      const answer = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await answer.json();
      pageTarget = list.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl) ?? null;
    } catch {
      // Chrome is not listening yet.
    }
  }
  if (!pageTarget) {
    child.kill();
    return { run: 'B chrome', error: 'Chrome never exposed a page target' };
  }

  // Chrome's own protocol, over its own socket: no Playwright in this process at all.
  const { WebSocket } = await import('ws');
  const socket = new WebSocket(pageTarget.webSocketDebuggerUrl);
  const pending = new Map();
  let counter = 0;
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      counter += 1;
      const id = counter;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, 20000);
    });

  await new Promise((done) => socket.once('open', done));
  socket.on('message', (raw) => {
    let message = null;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    const entry = message?.id ? pending.get(message.id) : null;
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });

  await send('Page.enable').catch(() => {});
  await send('Page.navigate', { url: target.url }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 4000));
  const answer = await send('Runtime.evaluate', {
    expression: `JSON.stringify({ href: location.href, title: document.title, body: document.body ? document.body.innerText : '', webdriver: navigator.webdriver })`,
    returnByValue: true
  }).catch(() => null);
  socket.close();
  child.kill();

  let seen = { href: target.url, title: '', body: '', webdriver: null };
  try {
    seen = JSON.parse(answer?.result?.value ?? '{}');
  } catch {
    // The page never answered.
  }
  return {
    run: 'B chrome',
    ...factsOf({ url: target.url, status: null, title: seen.title, body: seen.body, finalUrl: seen.href }),
    fingerprint: `webdriver=${seen.webdriver} native=? playwright-globals=0`
  };
}

/** RUN C — no browser at all: the control that tells a fingerprint apart from an address. */
async function runHttp() {
  const headers = {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    'accept-language': 'en-MA,en;q=0.9'
  };

  // THROUGH THE SAME PROXY: Node 24 reads `HTTPS_PROXY` when it is told to, so this is one child process
  // rather than a hand-rolled CONNECT.
  if (proxy) {
    const script =
      'const answer = await fetch(process.env.PROBE_URL, { redirect: "follow", headers: JSON.parse(process.env.PROBE_HEADERS) });' +
      'const body = await answer.text();' +
      'console.log(JSON.stringify({ status: answer.status, url: answer.url, server: answer.headers.get("server"), cfRay: answer.headers.get("cf-ray"), body }));';
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        PROBE_URL: target.url,
        PROBE_HEADERS: JSON.stringify(headers),
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: proxy.url,
        HTTP_PROXY: proxy.url
      }
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    await new Promise((resolve) => child.on('close', resolve));
    try {
      const seen = JSON.parse(output.trim().split(/\r?\n/).at(-1) ?? '{}');
      return {
        run: 'C http  ',
        ...factsOf({ url: target.url, status: seen.status, title: seen.server ?? '', body: seen.body, finalUrl: seen.url }),
        fingerprint: `cf-ray=${seen.cfRay ?? '—'} via proxy`
      };
    } catch {
      return { run: 'C http  ', error: output.trim().slice(0, 200) };
    }
  }

  try {
    const answer = await fetch(target.url, { redirect: 'follow', headers });
    const body = await answer.text();
    return {
      run: 'C http  ',
      ...factsOf({ url: target.url, status: answer.status, title: answer.headers.get('server') ?? '', body, finalUrl: answer.url }),
      fingerprint: `cf-ray=${answer.headers.get('cf-ray') ?? '—'}`
    };
  } catch (error) {
    return { run: 'C http  ', error: String(error?.message ?? error).slice(0, 200) };
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'ify-target-'));
console.log(`\n  TARGET (manifest ${target.version}${target.pageId ? ` · ${target.pageId}` : ''})`);
console.log(`  ${target.url}`);
console.log(`  match: ${JSON.stringify(target.match)}\n`);

const results = [];
try {
  results.push(
    await runSession(scratch).catch((error) => ({ run: 'A session', error: String(error?.message ?? error) }))
  );
  results.push(
    await runPlainChrome(scratch).catch((error) => ({ run: 'B chrome', error: String(error?.message ?? error) }))
  );
  results.push(await runHttp().catch((error) => ({ run: 'C http  ', error: String(error?.message ?? error) })));
} finally {
  await new Promise((resolve) => setTimeout(resolve, 300));
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows keeps a handle for a moment; the answer is already printed.
  }
}

for (const result of results) {
  console.log(`  ${result.run}`);
  if (result.error) {
    console.log(`      error: ${result.error}\n`);
    continue;
  }
  console.log(`      status: ${result.status}   redirected: ${result.redirected}   guard page: ${result.guard}`);
  console.log(`      url: ${result.url}`);
  console.log(`      title: ${result.title}`);
  console.log(`      body: ${result.body}`);
  if (result.fingerprint) console.log(`      fingerprint: ${result.fingerprint}`);
  console.log('');
}

const guarded = results.filter((entry) => entry.guard === true).length;
const reached = results.filter((entry) => entry.guard === false).length;
console.log(
  guarded === 0
    ? '  VERDICT: no run was refused — the target is reachable from this machine right now.'
    : reached === 0
      ? '  VERDICT: EVERY run was refused, browser or not — the block is the ADDRESS or the network, not the browser.'
      : '  VERDICT: some runs were refused and some were not — compare which, that is the fingerprint or the cookie.'
);
