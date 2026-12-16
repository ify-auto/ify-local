/**
 * The local server's own identity — read from `local/package.json`, never written twice.
 *
 * THE VERSION IS THE MANIFEST ENGINE VERSION. A payload manifest declares the `engine` it was built
 * for, and this process is that engine: the number a surface shows must be the number the package
 * declares. So it is read from `package.json` ONCE, at load, and published by `GET /api/status` — the
 * one document the top bar, the sidebar footer, the Dashboard and the Account chain all render.
 *
 * A literal anywhere else would drift the moment the package is bumped, and a display that disagrees
 * with the package an operator is running is worse than no display at all. A missing name or version
 * is a broken package file, not a state to render: the load refuses instead of showing "—" on a
 * process that is running.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { localRoot } from './paths.js';

/** The ONE source of this identity. */
const packageFile = resolve(localRoot, 'package.json');

const manifest = JSON.parse(readFileSync(packageFile, 'utf8'));

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** The package name this process serves as (`ify-local`). */
export const SERVICE_NAME = text(manifest.name);

/** The package version — the manifest ENGINE version a payload declares. */
export const SERVICE_VERSION = text(manifest.version);

if (!SERVICE_NAME || !SERVICE_VERSION) {
  throw new Error('local/package.json must declare a name and a version: the runtime identity is read from it');
}
