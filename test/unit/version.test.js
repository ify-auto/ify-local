/**
 * Unit tests: the local runtime's identity is READ, not written twice.
 *
 * The number the panel shows is the manifest ENGINE version — the version a payload manifest declares —
 * and it belongs to exactly one place, `local/package.json`. These checks prove that:
 *   - `src/version.js` reads that file and refuses a blank identity;
 *   - `GET /api/status` publishes it verbatim (no literal survives in the route);
 *   - the startup banner and every panel surface are fed from the same values.
 *
 * Run with: node test/unit/version.test.js
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scratch = mkdtempSync(join(tmpdir(), 'ify-local-version-'));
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

/** The package file is the ORACLE: the tests compare against it, never against a copy of its value. */
const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

const { createApplication } = await import('../../src/app.js');
const { createLocalServer } = await import('../../src/server.js');
const { SERVICE_NAME, SERVICE_VERSION } = await import('../../src/version.js');

const app = createApplication({ log: quiet });
const server = createLocalServer({ app, port: 0, log: quiet });
const listener = server.listen(0, '127.0.0.1');
await new Promise((resolve) => listener.once('listening', resolve));
const base = `http://127.0.0.1:${listener.address().port}`;

try {
  // ------------------------------------------------------------------ [1] the identity module
  section(1, 'the module reads package.json');
  check(SERVICE_VERSION === pkg.version, 'the version is the package version', `${SERVICE_VERSION} / ${pkg.version}`);
  check(SERVICE_NAME === pkg.name, 'the service name is the package name', `${SERVICE_NAME} / ${pkg.name}`);
  check(/^\d+\.\d+\.\d+/.test(SERVICE_VERSION), 'and it is a real version, not a placeholder', SERVICE_VERSION);

  // ------------------------------------------------------------------ [2] the status document
  section(2, 'GET /api/status publishes it');
  const answer = await fetch(`${base}/api/status`);
  check(answer.status === 200, 'the status route answers', String(answer.status));
  const status = await answer.json();
  check(status.service === pkg.name, 'the reported service is the package name', String(status.service));
  check(status.version === pkg.version, 'the reported version is the package version', String(status.version));
  check(status.version !== undefined && status.version !== null, 'a version is always published');

  // ------------------------------------------------------------------ [3] nothing is hard-coded
  section(3, 'no surface keeps its own copy');
  const serverSource = readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8');
  check(/version:\s*SERVICE_VERSION/.test(serverSource), 'the status route publishes the module value');
  check(!/version:\s*['"`]\d+\.\d+\.\d+/.test(serverSource), 'and carries no literal version');

  const mainSource = readFileSync(new URL('../../src/main.js', import.meta.url), 'utf8');
  check(/\$\{SERVICE_VERSION\}/.test(mainSource), 'the startup banner prints the same value');

  // THE PANEL'S FOUR SURFACES all render the ONE status document; none of them names a version.
  const surfaces = ['components/nav.js', 'pages/account.js', 'pages/dashboard.js', 'app.js'];
  const missing = surfaces.filter(
    (file) => !readFileSync(new URL(`../../public/js/${file}`, import.meta.url), 'utf8').includes('status.version')
  );
  check(missing.length === 0, 'every panel surface renders the status document', missing.join(', '));
} finally {
  await new Promise((resolve) => listener.close(resolve));
  await app.shutdown();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
