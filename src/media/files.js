/**
 * FILE VARIABLES — the bytes a manifest declares with `type: "file"`.
 *
 * A file variable is CLIENT DATA, but its contents never belong in the data document: the JSON in
 * `profile_data` (or `client_data`) carries a small reference, and the bytes live under
 * `<data>/media/files/<profile-id>/`. That split is what lets the Profiles page show a name, the
 * local server restart without losing the upload, and a payload receive a resolved local path it can
 * hand to the browser's file-input machinery.
 *
 * STORAGE RULES, and why each one exists:
 *
 *   - the directory is the LOCAL PROFILE id, never a display label; an invalid id has no directory;
 *   - the stored name is generated here (random + a safe extension), so an upload can never choose a
 *     path, overwrite another variable, or escape the profile directory;
 *   - writes are atomic (temporary sibling + rename), so a failed upload leaves no half file;
 *   - a reference is metadata only: `kind`, original `name`, `mime`, `fileType`, `size`, `stored`;
 *   - `resolveFile` is the ONE place that turns that reference into an absolute path, and it checks
 *     that the resolved file still exists inside the profile's own directory.
 *
 * The preferred `fileType` is presentation metadata (`image` by default). It never restricts what a
 * user may choose; `accept` is the manifest's own optional picker hint.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve, sep } from 'node:path';

import { uploadedFilesDir } from '../paths.js';
import { PROFILE_ID_PATTERN } from '../profiles/store.js';

/** The discriminator a stored file reference carries. */
export const FILE_KIND = 'file';

/** The preferred type a declaration gets when it does not name one. */
export const DEFAULT_FILE_TYPE = 'image';

/** The installation-root segment, used when a session has no local profile. */
export const ROOT_FILE_SEGMENT = 'root';

/** The one megabyte every bound below is stated in. */
const MB = 1024 * 1024;

/** A byte bound as a message states it: whole megabytes when it is one, bytes otherwise. */
function describeBytes(value) {
  return Number.isInteger(value) && value >= MB && value % MB === 0 ? `${value / MB} MB` : `${value} bytes`;
}

/** Bounds, so one upload cannot fill the disk or a reference cannot be used as a path. */
export const FILE_LIMITS = Object.freeze({
  /** The largest file one declaration may hold — and therefore the largest a payload can ever be handed. */
  bytes: 1 * MB,
  name: 180,
  mime: 120,
  stored: 96,
  /**
   * HOW BIG a file may be to be DELIVERED INTO THE PAGE as a data URL.
   *
   * A payload script cannot open a local path — the bytes have to reach the page, and they travel as base64
   * inside one bridge answer. This is the same ceiling as the stored file, so a photo that was accepted on
   * the Profiles page is a photo the payload can actually send; anything larger is refused BY NAME rather
   * than truncated or shipped as a path the caller cannot use.
   */
  deliver: 1 * MB
});

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** A filename as a filename — never a path. */
function baseName(value) {
  return String(value ?? '')
    .split(/[\\/]/)
    .pop();
}

/** The display name kept in the reference. Unsafe characters become `_`; the extension is kept. */
export function safeFileName(value) {
  const leaf = baseName(value)
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  const name = leaf || 'file';
  return name.slice(0, FILE_LIMITS.name);
}

/** The lowercase extension of a display name, or the empty string. */
function extensionOf(name) {
  const match = /\.([A-Za-z0-9]{1,12})$/.exec(name);
  return match ? `.${match[1].toLowerCase()}` : '';
}

/** A preferred type as one short lowercase word (`image/jpeg` → `image`). */
export function normalizeFileType(value) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw) return DEFAULT_FILE_TYPE;
  const first = raw.split('/')[0].replace(/[^a-z0-9._+-]/g, '').slice(0, 24);
  return first || DEFAULT_FILE_TYPE;
}

/** The preferred type a `type: "file"` declaration states, or `image`. */
export function preferredFileType(spec) {
  if (!spec || typeof spec !== 'object') return DEFAULT_FILE_TYPE;
  for (const key of ['fileType', 'mediaType', 'preferredType']) {
    if (typeof spec[key] === 'string' && spec[key].trim()) return normalizeFileType(spec[key]);
  }
  return DEFAULT_FILE_TYPE;
}

/**
 * The picker hint a declaration states. Absent means EVERY file type is offered, deliberately: the
 * default `image` is metadata about what the file is for, not a restriction on what may be uploaded.
 */
export function fileAccept(spec) {
  const declared = typeof spec?.accept === 'string' ? spec.accept.trim() : '';
  return declared ? declared.slice(0, 160) : '*/*';
}

/** Whether a value carries this server's file-reference shape. */
export function isFileReference(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    value.kind === FILE_KIND &&
    typeof value.name === 'string' &&
    value.name.trim().length > 0 &&
    typeof value.stored === 'string' &&
    value.stored.trim().length > 0 &&
    value.stored === baseName(value.stored) &&
    !value.stored.includes('\u0000') &&
    (value.size === undefined || (Number.isInteger(value.size) && value.size >= 0))
  );
}


/**
 * The directory for one profile. `null`/empty means the installation root; a malformed id is refused
 * rather than translated into a path.
 */
export function filesDirectoryFor(profileId) {
  const segment =
    profileId === null || profileId === undefined || profileId === ''
      ? ROOT_FILE_SEGMENT
      : PROFILE_ID_PATTERN.test(String(profileId))
        ? String(profileId)
        : null;
  return segment ? join(uploadedFilesDir, segment) : null;
}

/** Persist one upload under the profile's directory and return its metadata-only reference. */
export function storeFile(
  profileId,
  { name = '', mime = '', fileType = DEFAULT_FILE_TYPE, data = null, now = () => new Date() } = {}
) {
  const directory = filesDirectoryFor(profileId);
  if (!directory) {
    return refusal('profile_invalid', 'That profile id cannot own a file directory.');
  }

  const bytes = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data)
      : null;
  if (!bytes || bytes.length === 0) {
    return refusal('file_required', 'Choose a file to upload.');
  }
  if (bytes.length > FILE_LIMITS.bytes) {
    return refusal('file_too_large', `A file variable may be at most ${describeBytes(FILE_LIMITS.bytes)}.`, {
      limit: FILE_LIMITS.bytes
    });
  }

  const display = safeFileName(name);
  const stored = `${Date.now().toString(36)}-${randomBytes(10).toString('hex')}${extensionOf(display)}`;
  if (stored.length > FILE_LIMITS.stored) {
    return refusal('file_name_invalid', 'That file name is too long to store.');
  }

  const filePath = join(directory, stored);
  const temporary = join(directory, `.upload-${randomBytes(8).toString('hex')}`);
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(temporary, bytes, { flag: 'wx' });
    renameSync(temporary, filePath);
  } catch (error) {
    try {
      if (existsSync(temporary)) rmSync(temporary, { force: true });
    } catch {
      // A leftover temporary file is harmless; the upload is still refused below.
    }
    return refusal('storage_failed', 'The file could not be stored.', {
      detail: String(error?.code ?? error?.message ?? error).slice(0, 80)
    });
  }

  const contentType =
    typeof mime === 'string' && mime.trim()
      ? mime.trim().slice(0, FILE_LIMITS.mime)
      : 'application/octet-stream';

  return {
    ok: true,
    file: {
      kind: FILE_KIND,
      name: display,
      mime: contentType,
      fileType: normalizeFileType(fileType),
      size: bytes.length,
      stored,
      uploadedAt: now().toISOString()
    }
  };
}

/**
 * Turn a stored reference into the resolved value a payload reads.
 *
 * The reference in `profile_data` deliberately has no absolute path: it would be stale after a data
 * directory move. This check makes the path from the CURRENT profile directory and confirms the file
 * is really there, so a deleted upload is reported as `data_missing` rather than handed to the
 * browser as a path that cannot be opened.
 *
 * `bytes: true` IS FOR THE PAYLOAD. A payload script runs in the page and cannot open a local path: the
 * bytes have to arrive with the value, so the same resolution also returns a `dataUrl`
 * (`data:<mime>;base64,…`) the script can turn into the `Blob`/`File` a form upload needs. The bytes are
 * read ONLY when asked for — the panel lists variables and wants the name, not megabytes — and a file
 * larger than `limit` is REFUSED by name instead of being truncated or silently sent as a path.
 *
 * @param {string|null} profileId
 * @param {object} reference - the stored `{ kind, name, mime, stored, … }`
 * @param {{bytes?: boolean, limit?: number}} [options]
 */
export function resolveFile(profileId, reference, { bytes = false, limit = FILE_LIMITS.deliver } = {}) {
  if (!isFileReference(reference)) {
    return refusal('invalid_file_reference', 'The stored value is not a file reference.');
  }

  const directory = filesDirectoryFor(profileId);
  if (!directory) return refusal('profile_invalid', 'That profile id cannot own a file directory.');

  const stored = String(reference.stored);
  if (stored !== baseName(stored) || stored.includes('\u0000') || stored.length > FILE_LIMITS.stored) {
    return refusal('invalid_file_reference', 'The stored file reference is not safe.');
  }

  const filePath = resolve(directory, stored);
  if (!filePath.startsWith(`${resolve(directory)}${sep}`)) {
    return refusal('invalid_file_reference', 'The stored file reference leaves its profile directory.');
  }

  let details;
  try {
    details = statSync(filePath);
  } catch {
    return refusal('file_missing', 'The stored file no longer exists. Upload it again.');
  }
  if (!details.isFile()) {
    return refusal('file_missing', 'The stored file no longer exists. Upload it again.');
  }

  const file = {
    ...reference,
    path: filePath,
    size: details.size
  };

  if (bytes !== true) return { ok: true, file };

  const cap = Number.isFinite(limit) && limit > 0 ? limit : FILE_LIMITS.deliver;
  if (details.size > cap) {
    return refusal(
      'file_too_large',
      `the stored file is ${describeBytes(details.size)}; a payload can carry at most ${describeBytes(cap)}`,
      { size: details.size, limit: cap }
    );
  }

  let data;
  try {
    data = readFileSync(filePath);
  } catch (error) {
    return refusal('file_missing', 'The stored file could not be read. Upload it again.', {
      detail: String(error?.code ?? error?.message ?? error).slice(0, 80)
    });
  }

  const mime = typeof reference.mime === 'string' && reference.mime.trim() ? reference.mime.trim() : 'application/octet-stream';
  file.mime = mime;
  file.dataUrl = `data:${mime};base64,${data.toString('base64')}`;
  return { ok: true, file };
}

/** Remove one reference's bytes. Absence is success: cleanup is idempotent. */
export function removeFile(profileId, reference) {
  if (!isFileReference(reference)) return { ok: true, removed: false };
  const directory = filesDirectoryFor(profileId);
  if (!directory) return { ok: true, removed: false };

  const stored = String(reference.stored);
  if (stored !== baseName(stored) || stored.includes('\u0000')) return { ok: true, removed: false };
  const filePath = resolve(directory, stored);
  if (!filePath.startsWith(`${resolve(directory)}${sep}`)) return { ok: true, removed: false };

  try {
    if (existsSync(filePath)) rmSync(filePath, { force: true });
    return { ok: true, removed: true };
  } catch {
    return { ok: false, removed: false };
  }
}

/** Remove every uploaded file belonging to one deleted profile. */
export function removeProfileFiles(profileId) {
  const key = String(profileId ?? '');
  if (!PROFILE_ID_PATTERN.test(key)) return { ok: true, removed: false };
  const directory = filesDirectoryFor(key);
  if (!directory || !existsSync(directory)) return { ok: true, removed: false };

  try {
    rmSync(directory, { recursive: true, force: true });
    return { ok: true, removed: true };
  } catch {
    return { ok: false, removed: false };
  }
}
