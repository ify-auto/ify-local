/**
 * Unit tests: the payload contract, on its own.
 *
 * Covers the delivered-shape gate, the script-hash rule, the delivery signature, the manifest and page
 * contracts, the lockout/gate state machine, and the filesystem + SQLite store (including that an
 * unchanged version is not rewritten and a half-written version is never readable).
 *
 * The signature is exercised with a REAL Ed25519 keypair generated here, so nothing about verification
 * is stubbed.
 *
 * Run with: node test/unit/payload.test.js
 */

import { generateKeyPairSync, sign as edSign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../../src/sqlite/index.js';
import {
  canonical,
  digest,
  fromBase64,
  fromHex,
  sha256Hex,
  validateDeliveredManifest,
  validatePayloadResponse,
  verifyDeliverySignature,
  verifyScriptHashes
} from '../../src/payload/verify.js';
import { validateManifest } from '../../src/payload/manifest.js';
import { describePages, matchPage, resolvePage } from '../../src/payload/pages.js';
import {
  GATE_BLOCKERS,
  createState,
  gate,
  markIntegrity,
  markPendingUpdate,
  markVerified,
  referenceStatus
} from '../../src/payload/state.js';
import { createPayloadStore } from '../../src/payload/store.js';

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-local-payload-'));

/** A real Ed25519 keypair, usable as a pinned key plus a signer. */
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    keys: [{ id: 'test-key', jwk: publicKey.export({ format: 'jwk' }) }],
    sign: (hashes) => edSign(null, fromHex(digest(hashes)), privateKey).toString('base64')
  };
}

/** One delivered payload body for `version`, signed by `sign`. */
function delivered(sign, { version = '1.0.0', script = 'void 0;', scriptName = 'home-page' } = {}) {
  const scripts = { [scriptName]: script };
  const hashes = { 'manifest.json': 'a'.repeat(64), [scriptName]: sha256Hex(script) };
  return {
    ok: true,
    payload: {
      manifest: {
        id: 'blsify',
        version,
        engine: '1.0.0',
        schema: { events: [{ type: 'event-health', name: 'EVNT-[0-9A-Z]{4}' }] },
        pages: [{ id: 'HOME', match: ['/ify-test'], script: [scriptName] }]
      },
      scripts,
      hashes,
      meta: { signature: { token: 'source', delivery: sign(hashes) } }
    }
  };
}

try {
  // ------------------------------------------------------------------ [1] canonical form
  section(1, 'the canonical form matches the server');
  const hashes = { b: '2'.repeat(64), a: '1'.repeat(64), 'manifest.json': '3'.repeat(64) };
  check(
    canonical(hashes) === `a:${'1'.repeat(64)}\nb:${'2'.repeat(64)}\nmanifest.json:${'3'.repeat(64)}`,
    'the canonical form is the sorted key:value lines joined by a newline'
  );
  check(digest(hashes) === sha256Hex(canonical(hashes)), 'the digest is the SHA-256 of that text, lowercase hex');
  check(fromHex(digest(hashes)).length === 32, 'the raw digest is 32 bytes (what is signed)');
  check(fromBase64(keypair().sign(hashes)).length === 64, 'an Ed25519 signature is 64 bytes');

  // ------------------------------------------------------------------ [2] signature
  section(2, 'the delivery signature');
  const pair = keypair();
  const body = delivered(pair.sign);
  const good = verifyDeliverySignature(body.payload.hashes, body.payload.meta.signature.delivery, { keys: pair.keys });
  check(good.ok === true && good.keyId === 'test-key', 'a signature from the pinned key verifies');
  const tampered = { ...body.payload.hashes, 'home-page': sha256Hex('alert(1)') };
  check(
    verifyDeliverySignature(tampered, body.payload.meta.signature.delivery, { keys: pair.keys }).error ===
      'signature_invalid',
    'a hash changed after signing is refused'
  );
  check(
    verifyDeliverySignature(body.payload.hashes, '', { keys: pair.keys }).error === 'signature_missing',
    'a missing delivery signature is refused'
  );
  check(
    verifyDeliverySignature(body.payload.hashes, body.payload.meta.signature.delivery, { keys: [] }).error ===
      'signature_unverifiable',
    'with no pinned key nothing can be verified'
  );
  const other = keypair();
  check(
    verifyDeliverySignature(body.payload.hashes, body.payload.meta.signature.delivery, { keys: other.keys }).error ===
      'signature_invalid',
    'a signature from an unrelated key is refused'
  );

  // ------------------------------------------------------------------ [3] hashes
  section(3, 'script hashes over the delivered bytes');
  check(verifyScriptHashes(body.payload.scripts, body.payload.hashes).ok === true, 'the delivered bytes match');
  check(
    verifyScriptHashes({ 'home-page': 'alert(1)' }, body.payload.hashes).error === 'hash_mismatch',
    'changed bytes are refused'
  );
  check(
    verifyScriptHashes({ 'home-page': 'x' }, { 'home-page': 'nothex' }).error === 'hash_invalid',
    'a malformed hash is refused'
  );
  check(verifyScriptHashes({ login: 'x' }, {}).error === 'hash_missing', 'a missing hash is refused');

  // ------------------------------------------------------------------ [4] shape
  section(4, 'the delivery shape');
  check(validatePayloadResponse(body).ok === true, 'the canonical success shape is accepted');
  check(validatePayloadResponse({ ok: false }).error === 'payload_unavailable', 'an unsuccessful body is refused');
  check(
    validatePayloadResponse({
      ok: true,
      payload: { ...body.payload, hashes: { 'manifest.json': 'a'.repeat(64) } }
    }).error === 'payload_invalid',
    'a hashes map without the script entry is refused'
  );
  check(
    validatePayloadResponse({
      ok: true,
      payload: { ...body.payload, scripts: { 'scripts/home-page.js': 'x' } }
    }).error === 'payload_invalid',
    'a path-keyed scripts map is refused'
  );
  check(
    validatePayloadResponse({ ok: true, payload: { ...body.payload, meta: { signature: {} } } }).error ===
      'signature_missing',
    'a missing delivery signature fails the shape check'
  );

  // ------------------------------------------------------------------ [5] manifest + pages
  section(5, 'the manifest and page contracts');
  check(validateManifest(body.payload.manifest).id === 'blsify', 'a valid manifest passes unchanged');

  let threw = false;
  try {
    validateManifest({ ...body.payload.manifest, extra: true });
  } catch {
    threw = true;
  }
  check(threw, 'an unknown top-level key is refused');

  threw = false;
  try {
    validateManifest({ id: 'blsify' });
  } catch {
    threw = true;
  }
  check(threw, 'a manifest missing required keys is refused');

  check(
    validateDeliveredManifest(body.payload.manifest, {
      expectedId: 'blsify',
      scripts: body.payload.scripts,
      hashes: body.payload.hashes
    }).ok === true,
    'the delivered manifest agrees with its scripts'
  );

  // EVERY version the main server delivers is accepted — the local client never compares versions and
  // never imposes a format. The only rule is that the label can name the directory the record lives in.
  for (const label of ['3.0.0', '3.0.0-rc.1', '2026.11.18', 'v3']) {
    check(
      validateDeliveredManifest(
        { ...body.payload.manifest, version: label },
        { expectedId: 'blsify', scripts: body.payload.scripts, hashes: body.payload.hashes }
      ).ok === true,
      `the delivered version ${label} is accepted (no format, no ordering)`
    );
  }
  for (const label of ['../2.0.0', '1.0.0/2', '1.0.0 ', '']) {
    check(
      validateDeliveredManifest(
        { ...body.payload.manifest, version: label },
        { expectedId: 'blsify', scripts: body.payload.scripts, hashes: body.payload.hashes }
      ).error === 'payload_invalid',
      `a version that cannot name a directory is refused: ${JSON.stringify(label)}`
    );
  }
  check(
    validateDeliveredManifest(body.payload.manifest, {
      expectedId: 'another',
      scripts: body.payload.scripts,
      hashes: body.payload.hashes
    }).error === 'payload_mismatch',
    'a manifest for another payload id is refused'
  );
  check(
    validateDeliveredManifest(
      { ...body.payload.manifest, pages: [{ id: 'HOME', match: ['/x'], script: ['missing'] }] },
      { expectedId: 'blsify', scripts: body.payload.scripts, hashes: body.payload.hashes }
    ).error === 'payload_invalid',
    'a page that names an undelivered script is refused'
  );

  check(
    matchPage('https://site.test/ify-test?x=1', body.payload.manifest.pages)?.id === 'HOME',
    'a substring match routes'
  );
  check(matchPage('https://site.test/elsewhere', body.payload.manifest.pages) === null, 'no match means no page');
  const routed = resolvePage('https://site.test/ify-test', body.payload.manifest.pages, body.payload.scripts);
  check(
    routed.ok === true && routed.sources['home-page'] === body.payload.scripts['home-page'],
    'the page sources resolve'
  );
  check(
    resolvePage('https://site.test/anything', body.payload.manifest.pages, body.payload.scripts).error ===
      'page_not_found',
    'an unrouted url is refused'
  );
  check(
    describePages(body.payload.manifest.pages)[0].script[0] === 'home-page',
    'a described page carries names, not source'
  );

  // ------------------------------------------------------------------ [6] gate
  section(6, 'the reference, the lockouts and the gate');
  check(
    gate(createState({}), { storedVersion: null }).blocked === GATE_BLOCKERS.no_payload,
    'nothing stored -> no_payload'
  );
  const verified = markVerified(createState({}), { version: '1.0.0', keyId: 'test-key' });
  check(gate(verified, { storedVersion: '1.0.0' }).ready === true, 'a matching reference and record are ready');
  check(
    gate(verified, { storedVersion: '2.0.0' }).blocked === GATE_BLOCKERS.incompatible,
    'a disagreement is incompatible, never repaired'
  );
  check(referenceStatus(verified, '2.0.0') === 'mismatch', 'the reference reports the mismatch');
  check(
    gate(markPendingUpdate(verified, { version: '2.0.0' }), { storedVersion: '1.0.0' }).blocked ===
      GATE_BLOCKERS.update_pending,
    'a notified update blocks a new session'
  );
  check(
    gate(markIntegrity(verified, { code: 'hash_mismatch' }), { storedVersion: '1.0.0' }).blocked ===
      GATE_BLOCKERS.integrity,
    'a cryptographic failure blocks until a verified payload replaces it'
  );
  check(
    markVerified(markIntegrity(verified, {}), { version: '1.0.0' }).integrity === null,
    'only a verified payload clears a lockout'
  );

  // ------------------------------------------------------------------ [7] the store
  section(7, 'the filesystem + SQLite payload store');
  db.open(':memory:');
  const store = createPayloadStore({ root: join(scratch, 'payloads') });

  const written = store.write(body.payload);
  check(written.manifest.version === '1.0.0', 'a verified record is written');
  check(existsSync(join(store.directoryOf('blsify', '1.0.0'), 'manifest.json')), 'the manifest is a file on disk');
  check(
    existsSync(join(store.directoryOf('blsify', '1.0.0'), 'scripts', 'home-page.js')),
    'each script is its own file'
  );

  const read = store.read('blsify', '1.0.0');
  check(read && read.scripts['home-page'] === body.payload.scripts['home-page'], 'the record reads back exactly');
  check(store.current('blsify') === '1.0.0', 'the current version is the one just committed');
  check(store.isComplete('blsify', '1.0.0') === true, 'a complete version reports complete');
  check(store.versions('blsify').length === 1, 'one cached version is recorded in SQLite');

  const fingerprint = store.fingerprint('blsify', '1.0.0');
  const again = store.write(body.payload);
  check(store.fingerprint('blsify', '1.0.0') === fingerprint && again.manifest.version === '1.0.0', 'rewriting an unchanged version is idempotent');

  // A HALF-WRITTEN version is never readable: removing a script file makes the record incomplete.
  rmSync(join(store.directoryOf('blsify', '1.0.0'), 'scripts', 'home-page.js'));
  check(store.isComplete('blsify', '1.0.0') === false, 'a version missing a script is not complete');

  // An interrupted commit leaves a temporary directory behind; the sweep removes it.
  const stray = join(scratch, 'payloads', '.tmp-interrupted');
  db.open(':memory:');
  const store2 = createPayloadStore({ root: join(scratch, 'payloads') });
  store2.write(delivered(pair.sign, { version: '2.0.0' }).payload);
  mkdirSyncSafe(stray);
  check(store2.sweep() >= 1, 'a leftover temporary directory is swept');
  check(store2.current('blsify') === '2.0.0', 'the newer version becomes the current one');
  check(
    store2.read('blsify', '1.0.0') === null,
    'a damaged older version reads as null, never as a partial record'
  );

  // A label that is not x.y.z is a directory name like any other.
  store2.write(delivered(pair.sign, { version: '3.0.0-rc.1' }).payload);
  check(store2.current('blsify') === '3.0.0-rc.1', 'a pre-release version becomes the current one');
  check(store2.isComplete('blsify', '3.0.0-rc.1') === true, 'and its record is complete');

  // A ROLLBACK: an older version delivered again is committed and becomes the current one.
  store2.write(delivered(pair.sign, { version: '1.0.0' }).payload);
  check(store2.current('blsify') === '1.0.0', 'an older version delivered again becomes the current one');
  check(store2.isComplete('blsify', '1.0.0') === true, 'and its record is complete');

  // ---------------------------------------------------------- [7b] ACTIVE-ONLY RETENTION
  section('7b', 'one version is retained on this machine: the ACTIVE one');

  const root2 = join(scratch, 'retain-payloads');
  db.open(':memory:');
  const keeper = createPayloadStore({ root: root2 });
  const onDisk = () => (existsSync(join(root2, 'blsify')) ? readdirSync(join(root2, 'blsify')).sort() : []);

  keeper.write(delivered(pair.sign, { version: '1.0.0' }).payload);
  keeper.noteKey('blsify', '1.0.0', 'KEY-1');
  check(onDisk().join(',') === '1.0.0', 'a first install leaves exactly one version', onDisk().join(','));

  keeper.write(delivered(pair.sign, { version: '1.1.0' }).payload);
  check(
    onDisk().includes('1.0.0') && onDisk().includes('1.1.0'),
    'a committed update keeps the ACTIVE version beside the new one until it is activated',
    onDisk().join(',')
  );
  check(keeper.current('blsify') === '1.0.0', 'and the active reference has not moved yet');

  keeper.noteKey('blsify', '1.1.0', 'KEY-1');
  const removedVersions = keeper.retain('blsify', '1.1.0');
  check(removedVersions.join(',') === '1.0.0', 'after activation the previous version is removed', removedVersions.join(','));
  check(onDisk().join(',') === '1.1.0', 'so exactly ONE version remains on disk', onDisk().join(','));
  check(keeper.read('blsify', '1.1.0') !== null, 'the active version is intact');
  check(keeper.current('blsify') === '1.1.0', 'and still the active reference');
  check(keeper.versions('blsify').length === 1, 'with one metadata row, not two');

  check(keeper.retain('blsify', '1.1.0').length === 0, 'a second cleanup removes nothing (idempotent)');

  // An ORPHAN directory — no metadata row knows about it — is not the active version either.
  mkdirSyncSafe(join(root2, 'blsify', '0.9.0'));
  keeper.retain('blsify', '1.1.0');
  check(!onDisk().includes('0.9.0'), 'a version directory no metadata knows about is removed too', onDisk().join(','));

  // The active version is never a candidate, even when the caller names a version it does not have.
  keeper.retain('blsify', '9.9.9');
  check(onDisk().join(',') === '1.1.0', 'the active version survives a cleanup that names another', onDisk().join(','));

  // And nothing outside the payload root is reachable, whatever the id says.
  const outside = join(scratch, 'not-a-payload');
  mkdirSyncSafe(outside);
  keeper.retain('..', '..');
  keeper.retain('blsify', '../../not-a-payload');
  check(existsSync(outside), 'a cleanup cannot escape the payload root');
  check(existsSync(join(scratch, 'payloads')), 'and never reaches a sibling directory');
} finally {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

/** A small local helper so a stray directory can be created without another import block. */
function mkdirSyncSafe(path) {
  mkdirSync(path, { recursive: true });
}
