/**
 * Unit test: the Payload page as a RESTRICTED COMPONENT — its shape, and what it may never say.
 *
 * The payload is a built-in automation component, not a user-managed resource. Two questions are pinned here, and
 * neither of them is about pixels:
 *
 *   1. IS THE DOCUMENT HARMLESS? `publicStatus()` is the only payload document a browser receives, so it is read
 *      here key by key: the operational facts are present, and a script name, a hash, a signing key, a manifest, an
 *      internal id or a raw verifier sentence cannot be, because they are not in it.
 *   2. IS THE PAGE HARMLESS WITH IT? The page draws that document and nothing else: no table, no inventory, no
 *      download, no markup from data, and no forbidden word anywhere in its source.
 *
 * WHAT IS REAL HERE: the modules as the client serves them, and the runtime's own status normaliser.
 * WHAT IS NOT: a browser. What a rendered DOM contains is checked in `test/integration/payload-page.test.js`.
 *
 * Run with: node test/unit/payload-page.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { UPDATE_STAGES, createState, describe, markStage, publicStatus } from '../../src/payload/state.js';
import { RETAINED_VERSIONS } from '../../src/payload/store.js';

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

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');

const pageSource = read('public', 'js', 'pages', 'payload.js');
const pageCode = codeOf(pageSource);
const stateSource = read('src', 'payload', 'state.js');
const storeSource = read('src', 'payload', 'store.js');
const serverCode = codeOf(read('src', 'server.js'));
const pipelineCode = codeOf(read('src', 'payload', 'pipeline.js'));
const dashboardCode = codeOf(read('public', 'js', 'pages', 'dashboard.js'));

// ------------------------------------------------------------------ [1] the page's shape
section(1, 'the page: one component, one action, and the shared components it is built from');

check(/api\.get\('\/api\/payloads'\)/.test(pageCode), 'it reads GET /api/payloads');
check(/api\.post\('\/api\/payloads\/refresh'/.test(pageCode), 'and its one action asks the component to check');
check(/pageHeader\(/.test(pageCode), 'the page header is the shared one');
check(/panel\(/.test(pageCode), 'and the surface is the shared panel');
check(/actionButton\(/.test(pageSource), 'its control is the shared action button');
check(/statusBadge\(/.test(pageSource), 'its state is a shared badge');
check(/loadingState\(/.test(pageCode) && /errorState\(/.test(pageCode), 'loading and failure use the shared states');
check(
  /from '..\/core\/motion\.js'/.test(pageSource) && /enter\(/.test(pageCode) && /flash\(/.test(pageCode),
  'and motion comes from core/motion.js'
);
check(!/dataTable\(/.test(pageCode), 'there is NO versions table');
check(!/versions\(/.test(pageCode), 'and nothing reads a version inventory');
check(!/innerHTML|insertAdjacentHTML/.test(pageCode), 'no markup is built from data');
check((pageCode.match(/actionButton\(/g) ?? []).length === 1, 'exactly ONE action on the page');

// ------------------------------------------------------------------ [2] confidentiality, in the page
section(2, 'the page cannot say what it was never allowed to know');

for (const word of ['scriptNames', 'scripts', 'manifest', 'hashCount', 'hashes', 'keyId', 'payloadId']) {
  check(!new RegExp(word, 'i').test(pageCode), `it never mentions ${word}`);
}
check(!/(?<!query)selector/i.test(pageCode), 'it names no selector');
check(
  !/createObjectURL|new Blob|download=|href\s*[:=]/.test(pageCode),
  'it offers no download link, no blob and no href (a sentence may still say "download")'
);
check(!/setAttribute\('data-/.test(pageCode), 'it sets no data attribute that could carry an internal value');
check(!/title:\s*[^,\n]*(keyId|payloadId|manifest|hash|scripts)/i.test(pageCode), 'and no tooltip carries an internal value');

// ------------------------------------------------------------------ [3] the document the API answers
section(3, 'publicStatus(): the operational facts, and nothing internal');

const internal = {
  payloadId: 'proof-payload',
  version: '1.2.0',
  verifiedAt: '2026-11-28T09:00:00.000Z',
  keyId: 'KEY-SECRET-01',
  lastCheckAt: '2026-11-28T09:05:00.000Z',
  stage: null,
  ready: true,
  blocked: null,
  reason: null,
  pendingUpdate: { kind: 'activate', version: '1.3.0', previous: '1.2.0', at: 'now', notifiedAt: 'now' },
  integrity: null,
  lastError: { code: 'hash_mismatch', message: 'script hashes do not match the signed manifest', at: 'now' },
  stream: { state: 'open', reconnects: 4, lastEventAt: 'now', error: 'the socket closed (1006)' }
};

const view = publicStatus(internal);
const keys = Object.keys(view).sort();

check(
  keys.join(',') ===
    ['blocked', 'checkedAt', 'error', 'installed', 'integrity', 'listening', 'ready', 'reason', 'stage', 'update', 'updatedAt', 'version'].join(','),
  'the document has exactly these keys',
  keys.join(',')
);
check(view.installed === true && view.version === '1.2.0', 'it states what is installed and which version');
check(view.ready === true, 'and whether the component may run');
check(view.integrity === 'verified', 'a verified version reads as a word, not a digest');
check(view.update?.version === '1.3.0' && Object.keys(view.update).length === 1, 'an announced update is its version, nothing else');
check(view.listening === true, 'connectivity is one boolean, not a socket log');
check(!JSON.stringify(view).includes('KEY-SECRET-01'), 'the signing key is NOT in the document');
check(!JSON.stringify(view).includes('proof-payload'), 'the internal payload id is NOT in the document');
check(!/hash/i.test(JSON.stringify(view)), 'no verification detail is in the document');

const failed = publicStatus({
  ...internal,
  ready: false,
  blocked: 'integrity',
  integrity: { code: 'hash_mismatch', message: 'script a.js hash differs' }
});
check(failed.reason === 'the last download failed a safety check', 'a blocker is restated as one safe sentence', String(failed.reason));
check(!/hash|script a\.js/i.test(JSON.stringify(failed)), 'and the verifier words never reach the document');

const refused = publicStatus({ ...internal, lastError: { code: 'payload_refresh_failed', message: 'EACCES .../scripts/login.js' } });
check(refused.error.message === 'the update could not be completed', 'a failure is restated, never quoted', String(refused.error?.message));

const none = publicStatus({});
check(none.installed === false && none.version === null && none.integrity === null, 'an empty client says nothing it does not know');


// ------------------------------------------------------------------ [4] stage reporting
section(4, 'the update stages are RECORDED, never estimated');

check(UPDATE_STAGES.join(',') === 'downloading,verifying,activating,completing', 'four stages, in order', UPDATE_STAGES.join(','));
check(createState({}).stage === null, 'a fresh record is in no stage');
check(markStage(createState({}), 'verifying').stage === 'verifying', 'a real stage is stored');
check(markStage(createState({}), 'inventing').stage === null, 'an invented stage is refused');
check(markStage(markStage(createState({}), 'downloading'), null).stage === null, 'and the end of an attempt clears it');
check(describe(markStage(createState({}), 'activating'), null).stage === 'activating', 'the internal status carries it too');
check(!/setInterval|setTimeout/.test(codeOf(stateSource)), 'nothing in the state module advances a stage on a timer');
check(/noteStage\('downloading'\)/.test(pipelineCode) && /noteStage\('verifying'\)/.test(pipelineCode), 'the pipeline records the stages it reaches');
check(/noteStage\('activating'\)/.test(pipelineCode) && /noteStage\('completing'\)/.test(pipelineCode), 'all four of them');
check(/noteStage\(null\)/.test(pipelineCode), 'and clears the stage however the attempt ends');

// ------------------------------------------------------------------ [5] the API boundary
section(5, 'no route hands a browser a payload inventory');

check(
  /server\.get\('\/api\/payloads',[\s\S]{0,500}payload: app\.payloads\.publicStatus\(\)/.test(serverCode),
  'GET /api/payloads answers the curated document'
);
check(!/res\.json\(\{\s*ok: true,\s*payloads:/.test(serverCode), 'and no longer a version list');
check(/payload: app\.payloads\.publicStatus\(\)/.test(serverCode), '/api/status carries the same curated document');
check(!/payload: app\.payloads\.status\(\)/.test(serverCode), 'never the internal one');
check(!/server\.(get|post)\('\/api\/payloads\/:/.test(serverCode), 'there is no per-payload route');
check(!/payloadId/.test(dashboardCode), 'and the Dashboard no longer reads an internal payload id');

// ------------------------------------------------------------------ [6] the storage contract
section(6, 'one version is retained: the active one');

check(RETAINED_VERSIONS === 1, 'the store declares a single retained version', String(RETAINED_VERSIONS));
const storeCode = codeOf(storeSource);
check(
  /retain: \(payloadId, keepVersion = null\) => \{/.test(storeCode) && /prune\(payloadId, keepVersion\)/.test(storeCode),
  'and exposes the cleanup the pipeline calls'
);
check(/readdirSync\(parent\)/.test(storeCode), 'which also sweeps a version directory no metadata knows about');
check(/const keep = new Set\(\[current\(payloadId\), keepVersion\]/.test(storeCode), 'which keeps the ACTIVE version and the one just written');
check(/startsWith\(`\$\{base\}\$\{sep\}`\)/.test(storeCode), 'every removal is confined to the payload root');
check(/function dropVersion\(payloadId, version\)/.test(storeCode), 'and goes through one guarded door');
check(!/KEEP_VERSIONS/.test(storeSource), 'the old three-version window is gone');
check(/store\.retain\(id, verified\.version\)/.test(pipelineCode), 'the pipeline cleans up only AFTER activation');
check(/step: 'retain-failed'/.test(read('src', 'payload', 'pipeline.js')), 'and a failed cleanup never fails the update');

// ------------------------------------------------------------------ summary
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

