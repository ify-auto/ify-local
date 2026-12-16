/**
 * Unit test: A CHILD'S PROGRESS REACHES ITS PARENT — the wiring, not the arithmetic.
 *
 * `test/unit/progress-group.test.js` proves what the aggregate IS. This proves the other half: that a child
 * reporting progress makes the registry recompute and ANNOUNCE its parent's aggregate, on the stream the panel
 * already reads (`session.group`), and that a duplicate report announces nothing a second time.
 *
 * NO CHROME: a session is created (its profile directory is a temp path) and its progress is fed through the
 * REAL `setProgress` → the manager's `onProgress` → `groupStatus()` → the observer.
 *
 * Run with: node test/unit/session-group-progress.test.js
 */
import { mkdtempSync } from 'node:fs';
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
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const quiet = { info() {}, warn() {}, problem() {}, error() {} };
const scratch = mkdtempSync(join(tmpdir(), 'ify-group-progress-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'group-progress.db'));

const { SessionManager } = await import('../../src/session/manager.js');
const { createBrowserManager } = await import('../../src/browser/manager.js');
const { createSessionBridge } = await import('../../src/browser/bridge.js');
const { createProxyController } = await import('../../src/proxy/index.js');
const { normalizeProgress } = await import('../../src/session/progress.js');
const store = await import('../../src/session/store.js');

const browser = createBrowserManager({
  root: join(scratch, 'chrome-profiles'),
  launcher: async () => {
    throw new Error('this suite never launches a browser');
  },
  log: quiet
});

const active = {
  ok: true,
  id: 'blsify',
  version: '0.0.0-group',
  record: {
    manifest: {
      id: 'blsify',
      pages: [{ id: 'IFY-PAGE', target: 'https://example.test/app', match: ['example.test'], script: ['MAIN'] }]
    },
    scripts: { MAIN: 'window.__ran = true;' }
  }
};
const payloads = {
  active: () => active,
  gate: () => ({ ready: true }),
  status: () => ({ ready: true, payloadId: active.id, version: active.version }),
  id: active.id
};

const frames = [];
const manager = new SessionManager({
  payloads,
  auth: { status: () => ({ state: 'signed_in', profileId: 'PROF-GROUP' }), hasCredentials: () => true },
  proxy: createProxyController({ log: quiet }),
  browser,
  bridge: (input) =>
    createSessionBridge({
      ...input,
      dataScope: { forSession: () => ({ ok: false, error: 'profile_required', message: 'no profile in this suite' }) },
      mail: null,
      events: { dispatch: async () => ({ ok: true, delivery: 'local' }) },
      sessions: manager,
      payloads,
      ops: input.ops,
      log: quiet
    }),
  localProfileExists: () => true,
  settings: () => ({ defaultMode: 'headless', runOnNavigation: true }),
  defaultTarget: () => 'https://example.test/app',
  manifestTargets: () => [{ pageId: 'IFY-PAGE', target: 'https://example.test/app' }],
  browserSettings: () => ({ payloadTimeoutMs: 15000, navigationTimeoutMs: 15000 }),
  schedule: () => null,
  log: quiet
});
manager.subscribe((event) => frames.push(event));

/** ONE parent row, and two children under it — exactly what a batch creation produces. */
const groupId = store.newGroupId();
store.saveGroup({
  id: groupId,
  label: 'Group progress',
  mode: 'headless',
  localProfileId: null,
  includeProxy: false,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString()
});

const make = (index) =>
  manager.get(manager.create({ localProfileId: null, groupId, mode: 'headless', label: `child ${index}` }).session.id);
const first = make(1);
const second = make(2);

const groupFrames = () => frames.filter((one) => one.type === 'session.group' && one.groupId === groupId);

/** One progress report, through the same normalizer the manager uses. */
const report = (session, data) => {
  const normalized = normalizeProgress(data);
  if (normalized.ok !== true) throw new Error(`refused: ${normalized.error}`);
  return session.setProgress(normalized.progress);
};

section(1, 'a child`s progress recomputes and announces its parent`s aggregate');

frames.length = 0;
report(first, { status: 'success', message: 'AUTH', current: 1, total: 3, audio: 'success' });

const announced = groupFrames();
check(announced.length === 1, 'one group frame is announced', String(announced.length));
const group = announced.at(-1)?.group ?? null;
check(!!group && !!group.progress, 'and it carries the parent`s own progress');
equal(group?.progress?.children?.total, 2, 'with both children counted');
equal(group?.progress?.steps?.success, 1, 'and the step the child reported');
equal(group?.progress?.steps?.total, 3, 'the denominator is the child`s declared total');
equal(group?.progress?.percent, (1 / 3) * 100, 'and the percentage is the real one');
check(/step 1 of 3/.test(group?.progress?.message ?? ''), 'the message says where the group is', group?.progress?.message);

section(2, 'a second child moves the same aggregate');

frames.length = 0;
report(second, { status: 'success', message: 'AUTH', current: 1, total: 2, audio: 'success' });
const both = groupFrames().at(-1)?.group?.progress ?? null;
equal(both?.children?.total, 2, 'both children are still counted');
equal(both?.steps?.success, 2, 'and now two steps are done');
equal(both?.steps?.total, 5, 'over both children`s declared totals');
equal(both?.current, 2, 'with two decided units');

section(3, 'a duplicate report changes nothing, and announces nothing');

frames.length = 0;
const same = report(second, { status: 'success', message: 'AUTH', current: 1, total: 2, audio: 'success' });
equal(same.ok, true, 'the duplicate is accepted as a report');
equal(groupFrames().length, 0, 'but the parent is NOT announced again for an unchanged aggregate');
equal(manager.groupStatus(groupId)?.progress?.steps?.success, 2, 'and the numbers did not double');

section(4, 'a child that goes away takes its work with it');

frames.length = 0;
await manager.remove(second.id, { reason: 'suite' });
const after = manager.groupStatus(groupId);
equal(after?.progress?.children?.total, 1, 'the removed child is no longer counted');
equal(after?.progress?.steps?.total, 3, 'its declared work went with it');
equal(after?.progress?.steps?.success, 1, 'and its success is no longer part of the group');
check(groupFrames().length >= 1, 'the parent was announced when its roster changed', String(groupFrames().length));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
