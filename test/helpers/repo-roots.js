/**
 * WHERE THE SIBLING CHECKOUTS ARE.
 *
 * The platform is published as three repositories (`ify-server`, `ify-local`, `ify-extension`) split from
 * one working tree, and a few suites span two of them ON PURPOSE: a contract test is worth its name only
 * when both halves are the real thing. In the monorepo the sibling is a directory next door; in a split
 * checkout it is a separate clone, and this file is the one place that says where to look.
 *
 *   BLS_SERVER_ROOT      the main-server checkout    (default: `../server` beside this repository)
 *   BLS_EXTENSION_ROOT   the extension checkout      (default: `../extension`)
 *
 * A suite that needs a sibling calls `has…()` first and `skip()` when it is absent — the run says
 * `SKIP` and WHY, with exit code 78 (`run-all.js` reports it as skipped, never as passed), so a green
 * run in a split repository never hides a test that never ran.
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The exit code a skipped suite uses; `run-all.js` reports it as SKIP. */
export const SKIP_EXIT = 78;

/** This repository's root — the directory that holds `src/`, `public/` and `package.json`. */
export const localRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * One sibling checkout: the environment variable when it names a directory, otherwise the directory
 * next to this repository. Never a guess about the layout of somebody else's machine.
 */
function sibling(envName, fallback) {
  const named = typeof process.env[envName] === 'string' ? process.env[envName].trim() : '';
  return named ? resolve(named) : resolve(localRoot, '..', fallback);
}

/** The main-server checkout, as this suite should read it. */
export const serverRoot = sibling('BLS_SERVER_ROOT', 'server');

/** The extension checkout, as this suite should read it. */
export const extensionRoot = sibling('BLS_EXTENSION_ROOT', 'extension');

/** Whether the main-server checkout is here (its composition root is the marker). */
export const hasServer = () => existsSync(resolve(serverRoot, 'src', 'app.js'));

/** Whether the extension checkout is here (its live harness is the marker). */
export const hasExtension = () => existsSync(resolve(extensionRoot, 'test', 'live', 'harness.js'));

/**
 * Announces that this suite cannot run here, and ends it as SKIPPED.
 *
 * @param {string} needs - what is missing, in the suite's own words
 */
export function skip(needs) {
  console.log(`\nSKIP  ${needs}`);
  console.log('      point BLS_SERVER_ROOT / BLS_EXTENSION_ROOT at the sibling checkout to run it');
  process.exit(SKIP_EXIT);
}
