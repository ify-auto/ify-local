/**
 * Unit test: the Payload page, and the local API document it renders.
 *
 * Two halves, one question — does the page tell the truth about the payload chain?
 *
 *   1. SOURCE: the page asks the documented route, renders the gate's own fields, has a loading and an
 *      error state with a retry, and NAMES EVERY state the upstream socket can report. A partial mapping
 *      used to fall through to "Idle", so a live connection was shown as doing nothing.
 *   2. CONTRACT: the closed set of connection states the pipeline accepts, and the real application's
 *      answer for `{ payloads, status }` — including the CONNECTION state when no payload is active yet,
 *      which is exactly the case a fresh installation is in.
 *
 * Run with: node test/unit/payload-page.test.js
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const pageSource = readFileSync(join(here, '..', '..', 'public', 'js', 'pages', 'payload.js'), 'utf8');

/**
 * The page's CODE, without its prose: the comments deliberately explain what the old mapping got wrong,
 * so a scan for those words has to read the code they describe.
 */
const pageCode = pageSource.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

// ------------------------------------------------------------------ [1] the page
section(1, 'the page asks the documented route and renders the gate');

check(/api\.get\('\/api\/payloads'\)/.test(pageCode), 'it reads GET /api/payloads (the inventory + status document)');
check(/api\.post\('\/api\/payloads\/refresh'/.test(pageCode), 'and re-checks through POST /api/payloads/refresh');
check(!/api\.get\('\/api\/payload\/?['"]/.test(pageCode), 'it never asks for a payload itself: the server chooses the version');

for (const field of ['status.ready', 'status.blocked', 'status.reason', 'status.version', 'status.pendingUpdate', 'status.integrity', 'status.lastError']) {
  check(pageCode.includes(field), `it renders ${field}`);
}
check(/describeStream|stream\.state/.test(pageCode), 'and it renders the upstream connection state');

check(/loadingState\(/.test(pageCode), 'a loading state is shown while the document is read');
check(/errorState\(/.test(pageCode), 'a failure is shown as an error state, not an empty inventory');
check(/onRetry:\s*\(\)\s*=>\s*paint\(\)/.test(pageCode), 'the error state can be retried');
check(/dataTable\(/.test(pageCode), 'the installed versions are a table');
check(/empty:/.test(pageCode), 'and the empty case is explained');

section(2, 'every state the socket can report has a name');

const { STREAM_STATES: PIPELINE_STATES, normalizeStream } = await import('../../src/payload/state.js');

const mapBlock = pageCode.match(/const STREAM_STATES = Object\.freeze\(\{([\s\S]*?)\n\}\)/);
check(mapBlock !== null, 'the page declares its own label map');

const mapped = mapBlock ? [...mapBlock[1].matchAll(/^\s{2}([a-z_]+):/gm)].map((match) => match[1]) : [];
const expected = [...PIPELINE_STATES].sort();

check(
  JSON.stringify([...mapped].sort()) === JSON.stringify(expected),
  'the page maps exactly the states the pipeline accepts',
  `page=${JSON.stringify([...mapped].sort())} pipeline=${JSON.stringify(expected)}`
);
check(!mapped.includes('live') && !mapped.includes('closed'), 'and none of the states nothing produces');
check(/Unknown/.test(pageCode), 'an unrecognised state is reported as unknown, never mislabelled as idle');

section(3, 'the closed set of connection states');

check(PIPELINE_STATES.includes('open'), 'a live connection is "open"');
check(PIPELINE_STATES.includes('retrying'), 'a dropped connection is "retrying"');
check(!PIPELINE_STATES.includes('live') && !PIPELINE_STATES.includes('closed'), 'and neither legacy word is a state');
check(normalizeStream({ state: 'open' }).state === 'open', 'a normaliser keeps "open"');
check(normalizeStream({ state: 'nonsense' }).state === 'idle', 'and coerces an unknown state instead of storing it');


// ------------------------------------------------------------------ [4] the real application
section(4, 'the application answers the shape the page reads');

const scratch = mkdtempSync(join(tmpdir(), 'ify-payload-page-'));
process.env.LOCAL_DATA_DIR = scratch;

try {
  const { createApplication } = await import('../../src/app.js');
  const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');
  const quiet = { info() {}, warn() {}, problem() {}, error() {}, debug() {} };
  const app = createApplication({ serverApi: authorizedApi(), log: quiet });
  await authorize(app);

  const before = app.payloads.status();
  check(before.payloadId === null, 'a fresh client runs no payload yet');
  check(before.ready === false && before.blocked === 'no_payload', 'and says so structurally, not by omission');
  check(typeof before.reason === 'string' && before.reason.length > 0, 'with a reason a person can read');
  check(Array.isArray(app.payloads.versions()) && app.payloads.versions().length === 0, 'its inventory is empty, not broken');

  // THE CONNECTION IS NOT THE PAYLOAD: it is reported even when nothing is active.
  app.payloads.noteStream({ state: 'open', reconnects: 0, lastEventAt: '2026-01-01T00:00:00.000Z', error: null });
  const connected = app.payloads.status();
  check(connected.stream?.state === 'open', 'the socket state reaches the page with no payload active', JSON.stringify(connected.stream));
  check(connected.payloadId === null, 'and it does not invent a payload to go with it');

  app.payloads.noteStream({ state: 'retrying', reconnects: 2, error: 'the socket closed (1006)' });
  check(app.payloads.status().stream?.state === 'retrying', 'a dropped connection is reported as such');
  check(app.payloads.status().stream?.error === 'the socket closed (1006)', 'with the reason it dropped');

  // THE FIRST ANNOUNCEMENT IS THE SELECTION: a fresh client has no id in its configuration, so the
  // notification names the payload it runs. It cannot be fetched here (nothing is signed in), which is
  // reported rather than pretended.
  const announced = await app.payloads.noteUpdate({ kind: 'activate', payloadId: 'proof-payload', version: '1.0.0' });
  check(app.payloads.id === 'proof-payload', 'an announcement selects the payload when none is selected', String(app.payloads.id));
  check(announced.ok === false, 'an unfetchable announcement is reported, never claimed as applied', JSON.stringify(announced));

  // A notification for a payload this client does not run is not ours to apply.
  const foreign = await app.payloads.noteUpdate({ kind: 'activate', payloadId: 'someone-else', version: '9.9.9' });
  check(foreign.ok === false && foreign.error === 'not_our_payload', 'a notification for another payload is refused', JSON.stringify(foreign));

  // Nothing above may have created a payload: a refusal must not leave an inventory behind.
  check(app.payloads.versions().length === 0, 'and no payload was stored by any of it');
  check(app.payloads.status().ready === false, 'so the gate is still closed');

  await app.shutdown?.();
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
