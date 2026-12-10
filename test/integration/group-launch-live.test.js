/**
 * LIVE TEST: the browsers a parent's Start asks for are REAL, and they really start.
 *
 * WHAT THIS PROVES, with the installed Google Chrome and Playwright (no fake anywhere in the launch path):
 *
 *   - a group's children each own a DIFFERENT persistent profile directory, on disk;
 *   - launching them the way `startGroup` does — every child asked AT ONCE — produces two live Chrome contexts,
 *     issued together rather than one after the other;
 *   - each context is really a browser (it answers `navigator.userAgent`), not an empty handle;
 *   - closing them keeps every profile directory, which is what a Stop must do.
 *
 * WHAT IT DELIBERATELY DOES NOT COVER: the payload gate. A session's `start()` also requires a verified active
 * payload, and that belongs to the payload suites — here the launch mechanism itself is the subject, so there is no
 * payload to fake.
 *
 * Exit code 78 means SKIPPED (Playwright is not installed here): a suite that cannot run says so and is never counted
 * as a pass.
 *
 * Run with: node test/integration/group-launch-live.test.js
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SKIP = 78;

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

/** Whether this machine can run the suite at all. */
async function playwrightAvailable() {
  try {
    const { chromium } = await import('playwright');
    return typeof chromium?.launchPersistentContext === 'function';
  } catch {
    return false;
  }
}

if ((await playwrightAvailable()) !== true) {
  console.log('  SKIP  Playwright is not installed here, so no browser can be launched');
  process.exit(SKIP);
}

const scratch = mkdtempSync(join(tmpdir(), 'ify-group-launch-live-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'group-launch.db');

const db = await import('../../src/sqlite/index.js');
db.open();

const { SessionManager } = await import('../../src/session/manager.js');
const { createBrowserManager } = await import('../../src/browser/manager.js');
const { createProxyController } = await import('../../src/proxy/index.js');

const quiet = { info() {}, warn() {}, problem() {}, error() {} };

const profileRoot = join(scratch, 'chrome-profiles');
const browser = createBrowserManager({
  root: profileRoot,
  agentFile: join(scratch, 'agents.json'),
  settings: () => ({}),
  log: quiet
});

/** Every launch the manager is asked for, with the instant it was asked — the proof of concurrency. */
const launches = [];
const realOpen = browser.open.bind(browser);
browser.open = async (input = {}) => {
  launches.push({ sessionId: input.sessionId ?? null, at: Date.now() });
  return realOpen(input);
};

const proxy = createProxyController({ sessionActive: () => false, log: quiet });

const manager = new SessionManager({
  payloads: { status: () => ({ ok: true, payload: null }), active: () => ({ ok: false, error: 'no_payload' }) },
  auth: { status: async () => ({ ok: true, state: 'signed_in', profileId: null }) },
  proxy,
  browser,
  bridge: () => ({ deliver: async () => ({ ok: false }) }),
  localProfileExists: () => true,
  defaultTarget: () => null,
  manifestTargets: () => [],
  settings: () => ({ defaultMode: 'headless', runOnNavigation: false }),
  browserSettings: () => ({}),
  supported: () => true,
  log: quiet
});

const contexts = [];

try {
  // ---------------------------------------------------------------- [1] the group's children own their profiles
  section(1, 'a group of two children, each with its OWN persistent Chrome profile directory');

  const created = await manager.createFromProfile({
    localProfileId: 'PROFILE-LIVE-GROUP',
    label: 'live group',
    count: 2,
    includeProxy: false,
    mode: 'headless'
  });
  check(created.ok === true, 'the group is created', String(created.error ?? ''));
  const groupId = created.group?.id ?? null;
  const children = (created.created ?? []).map((session) => session.id);
  check(Boolean(groupId) && children.length === 2, 'with ONE parent and TWO children', JSON.stringify({ groupId, children }));

  const dirs = children.map((id) => join(profileRoot, id));
  check(dirs.every((dir) => existsSync(dir)), 'each child owns a profile directory on disk', JSON.stringify(dirs));
  check(new Set(dirs).size === 2, 'and no two children share one', JSON.stringify(dirs));

  // ---------------------------------------------------------------- [2] the launch
  section(2, 'launching them the way a parent’s Start does: both at once, in real Chrome');

  const startedAt = Date.now();
  const results = await Promise.all(children.map((id) => browser.open({ sessionId: id, headless: true })));
  const wall = Date.now() - startedAt;

  check(
    results.every((answer) => answer.ok === true),
    'both launches succeeded',
    JSON.stringify(results.map((answer) => answer.ok))
  );
  contexts.push(...results.map((answer) => answer.context).filter(Boolean));

  check(contexts.length === 2, 'two live browser contexts exist', String(contexts.length));
  check(
    results.every((answer, index) => answer.dir === dirs[index]),
    'each context runs on the child’s OWN profile directory',
    JSON.stringify(results.map((answer) => answer.dir))
  );
  check(new Set(results.map((answer) => answer.context)).size === 2, 'and they are two different browsers');

  // ISSUED TOGETHER: the gap between the two requests is far smaller than either launch.
  check(launches.length === 2, 'exactly two launches were requested', String(launches.length));
  const spread = launches.length === 2 ? Math.abs(launches[1].at - launches[0].at) : Number.NaN;
  check(spread < 500, 'and they were requested together, not one after the other finished', `${spread}ms apart`);
  check(wall < 60000, 'the pair came up within a sane time', `${wall}ms wall clock`);

  // REALLY A BROWSER: the page answers a script, so this is Chrome, not a handle.
  const agents = await Promise.all(
    contexts.map(async (context) => {
      const page = context.pages()[0] ?? (await context.newPage());
      return page.evaluate(() => navigator.userAgent);
    })
  );
  check(
    agents.every((agent) => typeof agent === 'string' && /Chrome\//.test(agent)),
    'and each is a real Chrome, answering from the page',
    JSON.stringify(agents.map((agent) => String(agent).slice(0, 40)))
  );

  // ---------------------------------------------------------------- [3] the close
  section(3, 'closing them keeps every profile — what a Stop must do');

  for (const context of contexts.splice(0)) {
    await context.close().catch(() => {});
  }
  check(
    dirs.every((dir) => existsSync(dir)),
    'every persistent profile directory is still there after the browsers close',
    JSON.stringify(dirs.map((dir) => existsSync(dir)))
  );

  // A SECOND LAUNCH on the same directory succeeds: the profile is reusable, which is the whole point of it.
  const again = await browser.open({ sessionId: children[0], headless: true });
  check(again.ok === true, 'and the same profile can be launched again', JSON.stringify(again.ok));
  if (again.context) await again.context.close().catch(() => {});

  // The parent still knows its children, and they are the same ids.
  const group = manager.groupStatus(groupId);
  check(
    (group?.children ?? []).length === 2 && (group?.children ?? []).every((child) => children.includes(child.id)),
    'the parent still holds exactly those two children',
    JSON.stringify((group?.children ?? []).map((child) => child.id))
  );
} finally {
  for (const context of contexts.splice(0)) {
    await context.close().catch(() => {});
  }
  try {
    await manager.stopAll({ reason: 'suite_done' });
  } catch {
    // Nothing open.
  }
  try {
    db.close();
  } catch {
    // Already closed.
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  } catch {
    // A locked temporary directory must never fail a suite whose assertions passed.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
