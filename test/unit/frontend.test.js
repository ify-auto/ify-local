/**
 * Unit test: the frontend's contract with the backend, and its own structural rules.
 *
 * There is no DOM here on purpose. What is checked is the part that breaks silently in a browser:
 *
 *   1. every `/api/...` path a page names is a route the Express app actually registers;
 *   2. the navigation is the seven pages the task defines, in the required order;
 *   3. `innerHTML` appears in exactly ONE module (the icon registry, which writes its own literals);
 *   4. no page uses `alert()`/`confirm()` as its interaction pattern;
 *   5. every route has a page module that exports `render`.
 *
 * Run with: node test/unit/frontend.test.js
 */

import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` â€” ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const publicDir = fileURLToPath(new URL('../../public/', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'ify-frontend-'));
process.env.LOCAL_DATA_DIR = scratch;

/** Every file under public/, relative, with forward slashes. */
function walk(dir, found = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, found);
    else found.push(relative(publicDir, full).replace(/\\/g, '/'));
  }
  return found;
}

const files = walk(publicDir);
const scripts = files.filter((name) => name.endsWith('.js'));
const sources = new Map(scripts.map((name) => [name, readFileSync(join(publicDir, name), 'utf8')]));

// ------------------------------------------------------------------- [1] the pages
section(1, 'the seven client pages, in the order the navigation shows them');

const { ROUTES } = await import('../../public/js/core/router.js');
const EXPECTED = ['Dashboard', 'Account', 'Profiles', 'Sessions', 'Proxies', 'Payload', 'Notifications'];

check(ROUTES.length === 7, 'exactly seven routes exist', `found ${ROUTES.length}`);
check(
  ROUTES.map((route) => route.title).join(',') === EXPECTED.join(','),
  'the titles and their order match the brief',
  ROUTES.map((route) => route.title).join(',')
);
check(new Set(ROUTES.map((route) => route.path)).size === 7, 'no route is registered twice');

const PAGES = {
  '/dashboard': 'pages/dashboard.js',
  '/account': 'pages/account.js',
  '/profiles': 'pages/profiles.js',
  '/payload': 'pages/payload.js',
  '/sessions': 'pages/sessions.js',
  '/proxies': 'pages/proxies.js',
  '/notifications': 'pages/notifications.js',
  '/variables': 'pages/variables.js',
  '/gmail': 'pages/gmail.js'
};

for (const route of ROUTES) {
  const file = PAGES[route.path];
  const module = file ? await import(`../../public/js/${file}`) : null;
  check(
    Boolean(file) && typeof module?.default?.render === 'function',
    `${route.title} has a page module with a render function`,
    file ?? 'missing'
  );
}

// --------------------------------------------------------------- [2] the api paths
section(2, 'every API path the panel names is a route the backend registers');

const { createApplication } = await import('../../src/app.js');
const { createLocalServer } = await import('../../src/server.js');

const { publicKey } = generateKeyPairSync('ed25519');
const app = createApplication({
  databaseFile: ':memory:',
  payloadRoot: join(scratch, 'payloads'),
  trustedKeys: [{ id: 'test-key', jwk: publicKey.export({ format: 'jwk' }) }],
  log: quiet
});

const server = createLocalServer({ app, port: 4599, log: quiet });
const stack = server._router?.stack ?? server.router?.stack ?? [];
const backendRoutes = [];

for (const layer of stack) {
  if (!layer.route) continue;
  backendRoutes.push({ path: layer.route.path, methods: Object.keys(layer.route.methods).map((m) => m.toUpperCase()) });
}

check(backendRoutes.length > 20, 'the backend route table was read', `${backendRoutes.length} routes`);

/** A frontend path (which may carry an interpolation or a query) to a comparable shape. */
function normalize(path) {
  return path
    .split('?')[0]
    // A template literal the scanner cut at a nested backtick ends mid-interpolation: drop it.
    .replace(/\$\{.*$/, '')
    .replace(/\/+$/, '');
}

/** Does a registered route match a normalized frontend path? */
function matches(routePath, candidate) {
  const a = routePath.split('/').filter(Boolean);
  const b = candidate.split('/').filter(Boolean);
  if (a.length !== b.length) return false;
  return a.every((segment, index) => (segment.startsWith(':') ? b[index] !== '' : segment === b[index]));
}

const calls = [];
for (const [file, source] of sources) {
  for (const match of source.matchAll(/['"`](\/api\/[^'"`]*)['"`]/g)) calls.push({ file, path: match[1] });
}

check(calls.length > 0, 'the panel names API paths', `${calls.length} references`);

const unknown = calls.filter((call) => !backendRoutes.some((route) => matches(route.path, normalize(call.path))));
check(
  unknown.length === 0,
  'every named path is a registered route',
  unknown.map((call) => `${call.file}: ${call.path}`).join(' | ')
);

check(
  calls.every((call) => call.path.startsWith("/api/")),
  "every reference is a local API path",
  calls.filter((call) => !call.path.startsWith("/api/")).map((call) => call.path).join(",")
);

const usedMethods = new Set();
for (const [, source] of sources) {
  for (const match of source.matchAll(/api\.(get|post|put|patch|del)\(/g)) usedMethods.add(match[1]);
}
check(usedMethods.size >= 4, "the pages call through the shared api client", [...usedMethods].join(","));

const withFetch = [...sources.entries()].filter(
  ([file, source]) => source.includes("fetch(") && file !== "js/core/api.js"
);
check(withFetch.length === 0, "only the shared api client calls fetch()", withFetch.map(([file]) => file).join(","));

// ------------------------------------------------------------------- [3] no markup
section(3, "untrusted data can never become markup");

const withInnerHtml = [...sources.entries()].filter(([, source]) => source.includes("innerHTML"));
check(
  withInnerHtml.length === 1 && withInnerHtml[0][0] === "js/components/icon.js",
  "innerHTML appears only in the icon registry (static literals)",
  withInnerHtml.map(([file]) => file).join(",")
);
check(
  ![...sources.values()].some((source) => /(outerHTML|insertAdjacentHTML|document\.write)/.test(source)),
  "no module writes markup any other way"
);
check(
  ![...sources.values()].some((source) => /\balert\(|\bconfirm\(|\bprompt\(/.test(source)),
  "no module uses the blocking browser dialogs"
);

// ------------------------------------------------------------------- [4] the shell
section(4, "the shell loads the design system and the module entry");

const html = readFileSync(join(publicDir, "index.html"), "utf8");
for (const stylesheet of ["tokens", "base", "layout", "components", "pages"]) {
  check(html.includes(`/css/${stylesheet}.css`), `${stylesheet}.css is linked`);
}
check(html.includes("/js/app.js"), "the module entry is the only script");
check(
  (html.match(/<script/g) ?? []).length === 1,
  "exactly one script tag",
  String((html.match(/<script/g) ?? []).length)
);
check(html.includes('id="sidebar"') && html.includes('id="view"'), "the shell has a sidebar and a view");
check(
  files.includes("css/tokens.css") && files.includes("css/pages.css") && files.includes("js/app.js"),
  "the expected files exist"
);
check(!files.includes("css/style.css") && !files.includes("js/pages.js"), "the old single-file UI is gone");

console.log(`\n${pass} passed, ${fail} failed`);
await app.shutdown();
rmSync(scratch, { recursive: true, force: true });
process.exit(fail === 0 ? 0 : 1);
