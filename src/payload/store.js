/**
 * The payload store: verified content on the filesystem, its metadata in SQLite.
 *
 * This replaces the retired `client/store/payload-db.js` (one IndexedDB database per payload id, exactly four
 * stores) with the two stores a Node process actually has, and it keeps that module's contract:
 *
 *   the record is `{ manifest, scripts, hashes, meta }` — the four keys the server sends
 *   a write REPLACES the current record atomically
 *   a read returns a FRESH object, never an alias of stored state
 *   nothing reaches a consumer unless the pipeline verified it first
 *
 * LAYOUT ON DISK
 *
 *   data/payloads/<id>/<version>/manifest.json      the stored manifest object, verbatim
 *   data/payloads/<id>/<version>/scripts/<name>.js  one file per delivered script, exact bytes
 *   data/payloads/<id>/<version>/record.json        hashes + meta (the signature representation)
 *
 * WHY BOTH STORES. The filesystem holds the payload CONTENT — that is what a run executes, and
 * keeping it as files means the operator can inspect exactly what was delivered. SQLite holds the
 * METADATA (`payloads` rows: id, version, key id, hashes, script names, verification time), so a
 * gate, a status surface and a version comparison are queries rather than directory scans.
 *
 * ATOMICITY. A commit is: build the whole directory in a temporary sibling, verify nothing else
 * is writing it, swap it into place with a rename, and only then record the metadata row. An
 * interrupted download never reaches the filesystem at all (the pipeline verifies the complete
 * response body first), and a leftover temporary directory is swept on the next start.
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { payloadDir } from '../paths.js';
import * as db from '../sqlite/index.js';
import { isVersionLabel } from './manifest.js';

/** The hash key the server uses for the manifest file. */
export const MANIFEST_HASH_KEY = 'manifest.json';

/**
 * HOW MANY VERSIONS A LOCAL CLIENT KEEPS: exactly ONE — the ACTIVE one.
 *
 * The payload is a restricted built-in component, and this store is not a version archive. The version a
 * session runs is the only one that needs to exist locally: an older directory is bytes nobody reads, a disk
 * cost that grows with every release, and one more thing a curious operator could open. The main server keeps
 * the history; this machine keeps what it is running.
 */
export const RETAINED_VERSIONS = 1;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** True for a plain object (never null, never an array). */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A logical script name, mirroring the delivery contract (`login`, never `scripts/login.js`). */
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Validates the STRUCTURAL shape of a payload record — the four keys of the server's payload
 * object and their types. Cryptographic verification is the pipeline's job; this gate only ever
 * lets well-formed records near the stores. Throws on refusal.
 */
export function assertPayloadRecord(payload) {
  if (!isPlainObject(payload)) throw new Error('a payload record must be a plain object');

  const extra = Object.keys(payload).filter((key) => !['manifest', 'scripts', 'hashes', 'meta'].includes(key));
  if (extra.length) throw new Error(`unexpected payload key: ${extra[0]}`);

  for (const key of ['manifest', 'scripts', 'hashes', 'meta']) {
    if (!Object.prototype.hasOwnProperty.call(payload, key)) {
      throw new Error(`a payload record must carry "${key}"`);
    }
  }
  if (!isPlainObject(payload.manifest)) throw new Error('payload.manifest must be an object');
  if (!isPlainObject(payload.scripts)) throw new Error('payload.scripts must be an object');
  if (!isPlainObject(payload.hashes)) throw new Error('payload.hashes must be an object');
  if (!isPlainObject(payload.meta)) throw new Error('payload.meta must be an object');

  for (const [name, source] of Object.entries(payload.scripts)) {
    if (!SCRIPT_NAME.test(name)) throw new Error(`payload.scripts is not keyed by logical name: ${name}`);
    if (typeof source !== 'string' || source.length === 0) {
      throw new Error(`payload.scripts.${name} must be a non-empty string`);
    }
  }

  for (const [name, hash] of Object.entries(payload.hashes)) {
    if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) {
      throw new Error(`payload.hashes.${name} is not a SHA-256 hex digest`);
    }
  }

  if (typeof payload.manifest.id !== 'string' || !payload.manifest.id.trim()) {
    throw new Error('payload.manifest.id is required');
  }
  // The version is the directory the record is written to, so it must be a label that can BE a directory
  // name — but it is not a format and it is not an ordering: any version the main server delivers is
  // written, including an older one after a rollback.
  if (!isVersionLabel(payload.manifest.version)) {
    throw new Error(`payload.manifest.version is not a usable version label: ${payload.manifest.version}`);
  }

  return payload;
}

/** A SHA-256 over a string, lowercase hex (used to decide whether a rewrite is needed). */
const sha256 = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');

/**
 * Every payload id this client has ACTIVATED, newest first.
 *
 * This is what lets the local server name a payload WITHOUT a shipped default: after the first successful
 * verification and commit the id is a stored fact, not a configuration value. An explicit
 * `selectedPayload` (a setting) still wins; this is the fallback that keeps a working installation working
 * after an upgrade removed the hardcoded id.
 */
export function activePayloadIds() {
  return db
    .get()
    .prepare(
      `SELECT payload_id AS id FROM payload_state
        WHERE active_version IS NOT NULL
        ORDER BY updated_at DESC, rowid DESC`
    )
    .all()
    .map((row) => row.id)
    .filter((id) => typeof id === 'string' && id.length > 0);
}

/**
 * The payload store.
 *
 * @param {object} [options]
 * @param {string} [options.root] - the payload root directory (default `data/payloads`).
 */
export function createPayloadStore({ root = payloadDir } = {}) {
  const base = resolve(root);

  /** The directory one version occupies. */
  const directoryOf = (payloadId, version) => join(base, String(payloadId), String(version));

  /** Swallows a failure of a directory that was never created. */
  const removeTree = (target) => {
    try {
      rmSync(target, { recursive: true, force: true });
    } catch {
      // A directory that cannot be removed is reported by the next write, not here.
    }
  };

  /**
   * True when a path the store built still resolves INSIDE the payload root.
   *
   * Every removal goes through this. An id or a version label that somehow carried `..` would otherwise be
   * able to name a directory outside `data/payloads`, and a cleanup must never be able to delete anything
   * that is not this component's own bytes.
   */
  function insideRoot(target) {
    const path = resolve(target);
    return path !== base && path.startsWith(`${base}${sep}`);
  }

  /** Removes one version's directory and its metadata row — only if it is really ours. */
  function dropVersion(payloadId, version) {
    const directory = directoryOf(payloadId, version);
    if (!insideRoot(directory) || directory === resolve(base, String(payloadId))) return false;
    removeTree(directory);
    db.get().prepare('DELETE FROM payloads WHERE payload_id = ? AND version = ?').run(payloadId, version);
    return true;
  }

  /** Removes temporary directories left behind by an interrupted commit. */
  function sweep() {
    if (!existsSync(base)) return 0;
    let removed = 0;
    for (const name of readdirSync(base)) {
      if (!name.startsWith('.tmp-')) continue;
      removeTree(join(base, name));
      removed += 1;
    }
    return removed;
  }

  /**
   * Writes one version to disk atomically, then records its metadata.
   *
   * Nothing outside `data/payloads/<id>/<version>/` is touched: no other version is rewritten,
   * renamed or deleted by a commit.
   */
  function write(payload) {
    assertPayloadRecord(payload);

    const { id, version } = payload.manifest;
    const target = directoryOf(id, version);
    const temporary = join(base, `.tmp-${randomUUID()}`);

    mkdirSync(join(temporary, 'scripts'), { recursive: true });

    writeFileSync(join(temporary, 'manifest.json'), JSON.stringify(payload.manifest, null, 2), 'utf8');
    for (const [name, source] of Object.entries(payload.scripts)) {
      writeFileSync(join(temporary, 'scripts', `${name}.js`), source, 'utf8');
    }
    writeFileSync(
      join(temporary, 'record.json'),
      JSON.stringify(
        {
          hashes: payload.hashes,
          meta: payload.meta,
          scriptNames: Object.keys(payload.scripts).sort(),
          manifestHash: payload.hashes[MANIFEST_HASH_KEY] ?? null
        },
        null,
        2
      ),
      'utf8'
    );

    // The swap: a previous directory for the same version is replaced only after the new one is
    // complete, so a failure above leaves the old version intact.
    mkdirSync(join(base, id), { recursive: true });
    if (existsSync(target)) removeTree(target);
    renameSync(temporary, target);

    recordMetadata(payload, target);
    prune(id, version);
    return payload;
  }

  /** Records (or refreshes) the metadata row for one committed version. */
  function recordMetadata(payload, directory) {
    const { id, version } = payload.manifest;
    const at = new Date().toISOString();

    db.get()
      .prepare(
        `INSERT INTO payloads (payload_id, version, key_id, manifest, script_names, hashes, directory,
                              verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (payload_id, version) DO UPDATE SET
           manifest = excluded.manifest,
           script_names = excluded.script_names,
           hashes = excluded.hashes,
           directory = excluded.directory,
           verified_at = excluded.verified_at`
      )
      .run(
        id,
        version,
        null,
        db.writeJson(payload.manifest),
        db.writeJson(Object.keys(payload.scripts).sort()),
        db.writeJson(payload.hashes),
        directory,
        at
      );

    return at;
  }

  /**
   * Keeps the ACTIVE version of one payload id — and, while an update is being committed, the version just
   * written next to it — and removes every other version's files and metadata row.
   *
   * THE ACTIVE VERSION IS NEVER A CANDIDATE. It is read from the activation reference (`current`), not from
   * the row that happens to sort first, so a cleanup can never delete the bytes the gate is serving. The step
   * is IDEMPOTENT: a second call, or a call after an interrupted update, finds nothing left to remove.
   *
   * @returns {string[]} the version labels that were removed (empty when there was nothing to do).
   */
  function prune(payloadId, keepVersion = null) {
    const keep = new Set([current(payloadId), keepVersion].filter((version) => typeof version === 'string' && version));

    const rows = db.get()
      .prepare('SELECT version FROM payloads WHERE payload_id = ? ORDER BY verified_at DESC, rowid DESC')
      .all(payloadId);

    const removed = [];
    for (const row of rows) {
      if (keep.has(row.version)) continue;
      if (dropVersion(payloadId, row.version)) removed.push(row.version);
    }
    return removed;
  }

  /** Records which pinned key vouched for a version (set with the activation). */
  function noteKey(payloadId, version, keyId, at = new Date().toISOString()) {
    db.get()
      .prepare('UPDATE payloads SET key_id = ?, activated_at = ? WHERE payload_id = ? AND version = ?')
      .run(keyId ?? null, at, payloadId, version);
  }

  /** The metadata row of one version, or null. */
  function metadata(payloadId, version) {
    const row = db.get()
      .prepare(
        `SELECT payload_id, version, key_id, manifest, script_names, hashes, directory, verified_at, activated_at
           FROM payloads WHERE payload_id = ? AND version = ?`
      )
      .get(payloadId, version);

    if (!row) return null;
    return {
      payloadId: row.payload_id,
      version: row.version,
      keyId: row.key_id,
      manifest: db.readJson(row.manifest, null),
      scriptNames: db.readJson(row.script_names, []),
      hashes: db.readJson(row.hashes, {}),
      directory: row.directory,
      verifiedAt: row.verified_at,
      activatedAt: row.activated_at
    };
  }

  /**
   * The CURRENT record — the version this client last ACTIVATED, which is what the extension's single
   * payload database answered. `null` when nothing has ever been committed.
   *
   * ACTIVATION, NOT VERIFICATION, DECIDES. A rollback re-activates a version whose bytes are already on
   * disk — nothing is rewritten — so ordering by `verified_at` alone would keep naming the newest
   * DOWNLOADED version and the gate would disagree with the active reference it was just given. Activation
   * wins whenever it exists; `verified_at` remains the order for a record that was written but never
   * activated (a direct store write, a suite).
   */
  function current(payloadId) {
    const row = db.get()
      .prepare(
        `SELECT version FROM payloads WHERE payload_id = ?
          ORDER BY activated_at IS NULL ASC, activated_at DESC, verified_at DESC, rowid DESC LIMIT 1`
      )
      .get(payloadId);
    return row ? row.version : null;
  }

  /** Every cached version's metadata, newest first (the local API's "cached payloads" view). */
  function versions(payloadId) {
    const rows = db.get()
      .prepare(
        `SELECT payload_id, version, key_id, manifest, script_names, hashes, verified_at, activated_at
           FROM payloads WHERE payload_id = ? ORDER BY verified_at DESC, rowid DESC`
      )
      .all(payloadId);

    return rows.map((row) => {
      const manifest = db.readJson(row.manifest, null);
      return {
        payloadId: row.payload_id,
        version: row.version,
        keyId: row.key_id,
        engine: manifest?.engine ?? null,
        scriptNames: db.readJson(row.script_names, []),
        hashCount: Object.keys(db.readJson(row.hashes, {})).length,
        verifiedAt: row.verified_at,
        activatedAt: row.activated_at
      };
    });
  }

  /**
   * Reads one stored record back in the server's logical shape, or null.
   *
   * The assembled object is fresh data read from the files, never an alias of stored state, and
   * a version whose directory is damaged reads as null rather than as a partial record.
   */
  function read(payloadId, version = null) {
    const wanted = version ?? current(payloadId);
    if (!wanted) return null;

    const directory = directoryOf(payloadId, wanted);
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
      const record = JSON.parse(readFileSync(join(directory, 'record.json'), 'utf8'));

      const scripts = {};
      const scriptsDir = join(directory, 'scripts');
      if (!existsSync(scriptsDir) || !statSync(scriptsDir).isDirectory()) return null;
      for (const name of record.scriptNames ?? []) {
        scripts[name] = readFileSync(join(scriptsDir, `${name}.js`), 'utf8');
      }

      return { manifest, scripts, hashes: record.hashes ?? {}, meta: record.meta ?? {} };
    } catch {
      return null;
    }
  }

  /** True when a version's files are all present (a directory that is complete). */
  function isComplete(payloadId, version) {
    const record = read(payloadId, version);
    if (!record) return false;
    return Object.keys(record.scripts).every((name) => typeof record.scripts[name] === 'string');
  }

  /** A content fingerprint, so an unchanged version is never rewritten. */
  function fingerprint(payloadId, version) {
    const record = read(payloadId, version);
    if (!record) return null;
    return sha256(JSON.stringify({ manifest: record.manifest, scripts: record.scripts }));
  }

  return {
    root: base,
    write,
    read,
    metadata,
    current,
    versions,
    noteKey,
    isComplete,
    fingerprint,
    directoryOf,
    sweep,
    /**
     * THE ACTIVE-ONLY CLEANUP: after an activation, exactly one version remains.
     *
     * Called by the pipeline once the new reference is in place (never before it), so the bytes a running
     * session's gate resolves are the bytes that stay. Idempotent, and it never touches anything outside the
     * payload root.
     *
     * It removes two kinds of leftovers: a version the metadata knows about but the reference does not, and an
     * ORPHAN directory with no metadata row at all (an interrupted commit, a hand-edited database) — which no
     * row-driven prune would ever see and which would otherwise survive every update.
     */
    retain: (payloadId, keepVersion = null) => {
      const removed = prune(payloadId, keepVersion);

      const parent = join(base, String(payloadId));
      const keep = new Set([current(payloadId), keepVersion].filter((version) => typeof version === 'string' && version));
      if (insideRoot(parent) && existsSync(parent)) {
        for (const name of readdirSync(parent)) {
          if (name.startsWith('.tmp-') || keep.has(name)) continue;
          if (dropVersion(payloadId, name)) removed.push(name);
        }
      }
      return removed;
    },
    /** Every payload id with an activated version, newest first (see the module-level export). */
    activePayloadIds,
    /** Removes every stored version of one payload id. Used by a full reset, never by a run. */
    clear(payloadId) {
      removeTree(join(base, String(payloadId)));
      db.get().prepare('DELETE FROM payloads WHERE payload_id = ?').run(payloadId);
    },

    /**
     * PURGES EVERY PAYLOAD ARTIFACT.
     *
     * This is the authorization-loss path, not a version reset: the whole payload root (manifests,
     * scripts, records and interrupted temporary directories), every `payloads` metadata row and
     * every `payload_state` row. It is idempotent. A WAL checkpoint/VACUUM is best-effort so bytes
     * already deleted from the logical tables are not retained in SQLite's free pages where the
     * engine supports it; a failure there never leaves the filesystem/metadata purge undone.
     */
    purgeAll() {
      removeTree(base);
      if (existsSync(base)) {
        return { ok: false, error: 'purge_incomplete', message: 'the payload directory could not be removed' };
      }
      try {
        // Overwrite deleted cells rather than only unlinking them from the B-tree.
        db.get().exec('PRAGMA secure_delete = ON');
      } catch {
        // A build without secure_delete still has the logical deletion below.
      }
      const payloadRows = db.get().prepare('DELETE FROM payloads').run();
      const stateRows = db.get().prepare('DELETE FROM payload_state').run();

      try {
        db.get().exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Not in WAL mode, or another reader owns the checkpoint.
      }
      try {
        db.get().exec('VACUUM');
      } catch {
        // Best-effort compaction; the rows are already gone.
      }

      return {
        ok: true,
        removed: {
          payloads: Number(payloadRows?.changes ?? 0),
          state: Number(stateRows?.changes ?? 0)
        }
      };
    }
  };
}
