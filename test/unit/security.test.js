/**
 * Unit tests: the local API's security posture.
 *
 * These are the checks that decide whether this process is a local tool or an open door:
 *   - the Host header must be a loopback name (DNS-rebinding guard);
 *   - a state-changing request from a foreign origin is refused;
 *   - a state-changing request must speak JSON (a cross-site form cannot);
 *   - no response carries a credential.
 *
 * Run with: node test/unit/security.test.js
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scratch = mkdtempSync(join(tmpdir(), 'ify-local-security-'));
process.env.LOCAL_DATA_DIR = scratch;
delete process.env.MAIN_URL;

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

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

const { createApplication } = await import('../../src/app.js');
const { createLocalServer, isLoopbackHost, localOrigins } = await import('../../src/server.js');

const app = createApplication({ log: quiet });
const port = 4621;
const server = createLocalServer({ app, port, log: quiet });
const listener = server.listen(port, '127.0.0.1');
await new Promise((resolve) => listener.once('listening', resolve));

const base = `http://127.0.0.1:${port}`;

/** One request through a raw http client, so headers can be set exactly. */
async function raw(path, { method = 'GET', headers = {}, body = null } = {}) {
  const response = await fetch(base + path, {
    method,
    headers,
    body,
    // fetch refuses to send a body for GET/DELETE with a body; keep it simple and explicit.
    ...(method === 'GET' ? {} : {})
  });
  const text = await response.text();
  return { status: response.status, text };
}

try {
  // ------------------------------------------------------------------ [1] loopback rules
  section(1, 'the loopback rules');
  check(isLoopbackHost('127.0.0.1:4319'), 'a loopback host with a port is local');
  check(isLoopbackHost('localhost:4319'), 'localhost is local');
  check(isLoopbackHost('[::1]:4319'), 'the IPv6 loopback is local');
  check(!isLoopbackHost('example.test'), 'any other host is not local');
  check(!isLoopbackHost('127.0.0.1.example.test:80'), 'a host that merely starts with the right text is not local');
  check(!isLoopbackHost(''), 'an empty host is not local');
  check(localOrigins(port).has(`http://127.0.0.1:${port}`), 'the server recognises its own origin');
  // THE SHIPPED DEFAULT IS LOOPBACK. The value lives in the process entry point (`main.js`) and in
  // `createLocalServer`, not in a config file: `config/default.json` no longer carries a `local`
  // block, so asserting that file would prove nothing about what actually binds.
  const mainSource = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8');
  check(/LOCAL_HOST \|\| '127\.0\.0\.1'/.test(mainSource), 'the shipped default binds the loopback interface');
  check(!/LOCAL_HOST \|\| '(0\.0\.0\.0|::)'/.test(mainSource), 'and never binds every interface');

  // ------------------------------------------------------------------ [2] the guards
  section(2, 'the request guards');
  const foreignHost = await new Promise((resolve, reject) => {
    // `fetch` refuses to set Host (it is a forbidden header), so this one check uses the raw client.
    const client = request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/status',
        method: 'GET',
        headers: { Host: 'example.test', Connection: 'close' }
      },
      (response) => {
        let body = '';
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode, body }));
      }
    );
    client.on('error', reject);
    client.end();
  });
  check(foreignHost.status === 421, 'a foreign Host is refused', String(foreignHost.status));

  const badOrigin = await raw('/api/auth/refresh', {
    method: 'POST',
    headers: { Origin: 'https://evil.test', 'Content-Type': 'application/json' },
    body: '{}'
  });
  check(badOrigin.status === 403 && JSON.parse(badOrigin.text).error === 'invalid_origin', 'a foreign Origin is refused');

  const badType = await raw('/api/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'a=1'
  });
  check(badType.status === 415, 'a non-JSON state-changing body is refused', String(badType.status));

  const badMarker = await raw('/api/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-BLSIFY-LOCAL': '0' },
    body: '{}'
  });
  check(badMarker.status === 400, 'a wrong local marker is refused');

  const sameOrigin = await raw('/api/auth/refresh', {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'X-BLSIFY-LOCAL': '1' },
    body: '{}'
  });
  check(sameOrigin.status === 200, 'the application’s own origin is accepted', String(sameOrigin.status));

  const malformed = await raw('/api/auth/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{ oops'
  });
  check(malformed.status === 400, 'an unreadable JSON body is a 400, not a crash');

  const unknown = await raw('/api/nothing-here');
  check(unknown.status === 404 && JSON.parse(unknown.text).error === 'not_found', 'an unknown route is a JSON 404');

  // ------------------------------------------------------------------ [3] no secrets leak
  section(3, 'no response carries a credential');
  const surfaces = ['/api/status', '/api/auth', '/api/config', '/api/proxies', '/api/variables', '/api/sessions/status', '/api/payloads'];
  let leaked = null;
  for (const path of surfaces) {
    const answer = await raw(path);
    if (answer.status !== 200) {
      leaked = `${path} answered ${answer.status}`;
      break;
    }
    const text = answer.text.toLowerCase();
    if (text.includes('"key"') || text.includes('"password"') || text.includes('x-bls-key')) {
      leaked = `${path} carries a credential-shaped field`;
      break;
    }
  }
  check(leaked === null, 'none of the local surfaces returns a key or a password', leaked ?? '');
} finally {
  await new Promise((resolve) => listener.close(resolve));
  await app.shutdown();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
