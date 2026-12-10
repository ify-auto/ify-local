/**
 * Payload verification — the client half of the server's signing contract.
 *
 * PURE: no storage, no network, no filesystem. It takes delivered bytes and returns a verdict.
 *
 * BYTE-FOR-BYTE WITH `server/src/services/signing.js`
 * ---------------------------------------------------
 *   canonical(hashes) = Object.keys(hashes).sort().map(k => `${k}:${hashes[k]}`).join('\n')
 *   digest(hashes)    = SHA-256(utf8(canonical)) as lowercase HEX
 *   sign / verify     = Ed25519 over the RAW DIGEST BYTES (hex decoded), base64
 *
 * This is the same rule the retired `client/payload/verify.js` implemented with WebCrypto. The local
 * application runs in Node, so the SAME maths is done with `node:crypto` — one digest, one
 * signature check, no second interpretation of the contract.
 *
 * The server signs the DELIVERED `hashes` map of `GET /api/payload/:id` and puts the result in
 * `payload.meta.signature.delivery`; that is the signature verified here.
 * `meta.signature.token` is the recorded SOURCE signature and is NOT verifiable client-side (no
 * source hashes are delivered) — it is never treated as proof of anything.
 *
 * A matching hash is NOT authenticity: `hashes` arrives in the same response as the scripts, so
 * whoever rewrites a script and its recorded hash passes a hash check. The signature is what
 * proves the key holder released exactly these hashes — which is why an unsigned or
 * unverifiable payload is refused outright, with no fallback.
 */

import { createHash, createPublicKey, verify as edVerify } from 'node:crypto';

import TRUSTED_KEYS from '../../keys/trusted-signing-keys.js';
import { isVersionLabel, validateManifest } from './manifest.js';

/** The only signature algorithm this client accepts. */
export const ALGORITHM = 'Ed25519';

/** The hash key the manifest occupies in the delivered `hashes` map. */
export const MANIFEST_HASH_KEY = 'manifest.json';

/** A lowercase SHA-256 hex digest. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** A logical script name, mirroring `server/src/services/payload.js isScriptName`. */
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

/** A refusal in one shape, so every caller branches on the same fields. */
const refuse = (error, message) => ({ ok: false, error, message });

/**
 * Whether a manifest script entry is a valid logical script name.
 *
 * The manifest says `login`; a path (`scripts/login.js`), a traversal or an extension is
 * refused rather than normalised — the server's own allowlist.
 */
export function isScriptName(value) {
  if (typeof value !== 'string' || !value) return false;
  if (value.includes('/') || value.includes('\\')) return false;
  if (value.includes('..') || value.toLowerCase().includes('.js')) return false;
  return SCRIPT_NAME.test(value);
}

/** The exact bytes the server signs: sorted `key:value` lines joined by `\n`. */
export function canonical(hashes) {
  return Object.keys(hashes ?? {})
    .sort()
    .map((key) => `${key}:${hashes[key]}`)
    .join('\n');
}

/** SHA-256 of a string, as lowercase hex. */
export function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** SHA-256 of the canonical form, as lowercase hex. This is what is signed. */
export function digest(hashes) {
  return sha256Hex(canonical(hashes));
}

/** Hex -> bytes. Refuses anything that is not an even-length hex string. */
export function fromHex(hex) {
  const clean = String(hex ?? '');
  if (clean.length === 0 || clean.length % 2 !== 0 || /[^0-9a-f]/i.test(clean)) {
    throw new Error('not a hex digest');
  }
  return Buffer.from(clean, 'hex');
}

/** Base64 (or base64url) -> bytes. Refuses an empty value. */
export function fromBase64(value) {
  const clean = String(value ?? '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  if (!clean) throw new Error('empty base64 value');
  const padded = clean.padEnd(clean.length + ((4 - (clean.length % 4)) % 4), '=');
  return Buffer.from(padded, 'base64');
}

let keyCache = null;

/**
 * Imports the pinned public keys, once per key-list identity.
 *
 * Node wants the raw 32-byte Ed25519 public key, which is exactly the JWK `x` member. A
 * malformed entry is skipped rather than trusted.
 */
function importKeys(keys) {
  if (keyCache && keyCache.source === keys) return keyCache.keys;

  const imported = [];
  for (const entry of keys ?? []) {
    const raw = entry?.jwk?.x;
    if (!raw) continue;
    try {
      imported.push({
        id: entry.id ?? 'unknown',
        key: createPublicKey({
          key: { crv: entry.jwk.crv ?? 'Ed25519', kty: 'OKP', x: raw },
          format: 'jwk'
        })
      });
    } catch {
      // A key that cannot be imported can never verify anything.
    }
  }

  keyCache = { source: keys, keys: imported };
  return imported;
}

/**
 * Verifies a delivery signature over a delivered `hashes` map.
 *
 * @returns {{ok: true, keyId: string} | {ok: false, error, message}}
 */
export function verifyDeliverySignature(hashes, signature, { keys = TRUSTED_KEYS } = {}) {
  if (!isNonEmptyString(signature)) {
    return refuse('signature_missing', 'the payload carries no delivery signature');
  }
  if (!isPlainObject(hashes) || Object.keys(hashes).length === 0) {
    return refuse('signature_unverifiable', 'there are no hashes to verify a signature over');
  }

  let rawDigest;
  let rawSignature;
  try {
    rawDigest = fromHex(digest(hashes));
    rawSignature = fromBase64(signature);
  } catch (error) {
    return refuse('signature_invalid', error?.message ?? 'the signature could not be read');
  }

  const imported = importKeys(keys);
  if (imported.length === 0) return refuse('signature_unverifiable', 'no trusted signing key is pinned');

  for (const candidate of imported) {
    try {
      if (edVerify(null, rawDigest, candidate.key, rawSignature)) return { ok: true, keyId: candidate.id };
    } catch {
      // Try the next pinned key; a failing key never aborts the search.
    }
  }

  return refuse('signature_invalid', 'the delivery signature does not match the delivered hashes');
}

/**
 * Validates the `GET /api/payload/:id` success SHAPE (structure only).
 *
 * The success shape is exactly `{ ok: true, payload }` with the four payload keys the server
 * always sends. A response that does not match it is refused, never interpreted — a malformed
 * answer must not become a success.
 */
export function validatePayloadResponse(body) {
  if (!isPlainObject(body) || body.ok !== true) {
    return refuse('payload_unavailable', 'the server did not return a payload');
  }

  const payload = body.payload;
  if (!isPlainObject(payload)) return refuse('payload_invalid', 'the response carries no payload object');
  if (!isPlainObject(payload.manifest)) return refuse('payload_invalid', 'the payload carries no manifest object');
  if (!isPlainObject(payload.scripts)) return refuse('payload_invalid', 'the payload carries no scripts map');
  if (!isPlainObject(payload.hashes)) return refuse('payload_invalid', 'the payload carries no hashes map');
  if (!isPlainObject(payload.meta)) return refuse('payload_invalid', 'the payload carries no meta object');

  const signature = payload.meta.signature;
  if (!isPlainObject(signature)) return refuse('payload_invalid', 'the payload carries no meta.signature object');
  if (!isNonEmptyString(signature.delivery)) {
    return refuse('signature_missing', 'the payload carries no meta.signature.delivery');
  }

  // The scripts/hashes maps must be keyed by LOGICAL name only: a path (`scripts/login.js`) is
  // not the delivery contract, and `manifest.json` keeps its bare key.
  for (const name of Object.keys(payload.scripts)) {
    if (!isScriptName(name)) {
      return refuse('payload_invalid', `the scripts map is not keyed by logical name: ${name}`);
    }
  }

  const scriptNames = Object.keys(payload.scripts);
  const hashNames = Object.keys(payload.hashes);
  const expected = [MANIFEST_HASH_KEY, ...scriptNames].sort();
  const actual = [...hashNames].sort();
  if (expected.length !== actual.length || expected.some((name, i) => name !== actual[i])) {
    return refuse('payload_invalid', 'hashes must hold exactly "manifest.json" and one entry per delivered script');
  }

  return { ok: true, payload };
}

/**
 * Re-hashes every delivered script over its EXACT delivered bytes and compares it with the
 * recorded hash. No normalisation of any kind: the server hashed the delivered line, so the
 * client must too.
 */
export function verifyScriptHashes(scripts, hashes) {
  for (const [name, source] of Object.entries(scripts ?? {})) {
    const recorded = hashes?.[name];
    if (!isNonEmptyString(recorded)) return refuse('hash_missing', `script ${name} has no recorded hash`);
    if (!SHA256_HEX.test(recorded)) return refuse('hash_invalid', `script ${name} has a malformed hash`);

    const actual = sha256Hex(source);
    if (actual !== recorded) return refuse('hash_mismatch', `script ${name} does not match its recorded hash`);
  }

  return { ok: true };
}

/**
 * Validates the delivered manifest STRUCTURE and its relationship to the delivered scripts.
 *
 * `hashes['manifest.json']` is deliberately NOT checked here: the server sends the parsed
 * manifest object and the hash of the STORED manifest FILE, so the client holds no bytes to
 * recompute it from. The entry is still covered by the delivery signature, so its VALUE is
 * authenticated even though the object cannot be independently verified.
 */
export function validateDeliveredManifest(manifest, { expectedId, scripts, hashes } = {}) {
  // The top-level contract is the mirror of `server/src/config.js` — reused, never restated.
  try {
    validateManifest(manifest);
  } catch (error) {
    return refuse('payload_invalid', error?.message ?? 'the manifest violates the top-level contract');
  }

  if (expectedId !== undefined && manifest.id !== expectedId) {
    return refuse('payload_mismatch', `the manifest names payload "${manifest.id}", not "${expectedId}"`);
  }
  // THE MAIN SERVER DECIDES WHICH VERSION IS ACTIVE, AND EVERY VERSION IT DELIVERS IS ACCEPTED — a newer
  // release, a rollback to an older one, a pre-release label. This is deliberately NOT an ordering and NOT
  // a format: the only rule is that the label can name the directory the record is stored in
  // (`./manifest.js isVersionLabel`). A value that cannot is refused, because it would escape or collide
  // with a stored version rather than become one.
  if (!isVersionLabel(manifest.version)) {
    return refuse('payload_invalid', `manifest.version is not a usable version label: ${manifest.version}`);
  }

  const delivered = new Set(Object.keys(scripts ?? {}));
  const seen = new Set();

  for (const page of manifest.pages) {
    if (!isPlainObject(page)) return refuse('payload_invalid', 'a page entry is not an object');
    if (!isNonEmptyString(page.id)) return refuse('payload_invalid', 'a page entry has no id');
    if (seen.has(page.id)) return refuse('payload_invalid', `two pages share the id "${page.id}"`);
    seen.add(page.id);

    // `match` is part of the client's page contract (the routing rule lives in ./pages.js). The
    // server does not require it; the delivered payload carries it, so a page without it cannot
    // be routed later.
    if (!Array.isArray(page.match)) return refuse('payload_invalid', `page ${page.id} has no match array`);
    for (const pattern of page.match) {
      if (!isNonEmptyString(pattern)) {
        return refuse('payload_invalid', `page ${page.id} has an empty match entry`);
      }
    }

    const names = Array.isArray(page.script) ? page.script : null;
    if (!names) return refuse('payload_invalid', `page ${page.id} has no script array`);
    if (names.length === 0) return refuse('payload_invalid', `page ${page.id} declares no script`);

    for (const name of names) {
      if (!isScriptName(name)) {
        return refuse('payload_invalid', `page ${page.id} references an invalid script name: ${name}`);
      }
      if (!delivered.has(name)) {
        return refuse('payload_invalid', `page ${page.id} references a script that was not delivered: ${name}`);
      }
      if (!isNonEmptyString(hashes?.[name])) {
        return refuse('payload_invalid', `script ${name} has no recorded hash`);
      }
    }
  }

  return { ok: true, id: manifest.id, version: manifest.version, engine: manifest.engine };
}
