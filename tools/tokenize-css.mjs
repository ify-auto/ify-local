/**
 * One-off migration: replace raw colour literals in the panel's stylesheets with the IFY design tokens.
 *
 * Run from `local/`:  node tools/tokenize-css.mjs
 *
 * The mapping is EXPLICIT (no regex guessing): every literal the stylesheets used is listed with the token
 * that now owns it, so a value can never be "close enough". `tokens.css` is the source of the tokens and is
 * never touched. The script is idempotent: a second run finds nothing to replace.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CSS = join(process.cwd(), 'public', 'css');

/** literal → token. Ordered: longer/more specific values first. */
const MAP = [
  // ---- the interactive accent (was a generic cyan, now IFY waypoint teal) ----
  ['rgba(34, 211, 238, 0.5)', 'color-mix(in srgb, var(--accent) 50%, transparent)'],
  ['rgba(34, 211, 238, 0.35)', 'color-mix(in srgb, var(--accent) 35%, transparent)'],
  ['rgba(34, 211, 238, 0.3)', 'var(--accent-line)'],
  ['rgba(34, 211, 238, 0.25)', 'color-mix(in srgb, var(--accent) 25%, transparent)'],
  ['rgba(34, 211, 238, 0.16)', 'color-mix(in srgb, var(--accent) 16%, transparent)'],
  ['rgba(34, 211, 238, 0.14)', 'var(--accent-soft-strong)'],
  ['rgba(34, 211, 238, 0.12)', 'var(--accent-soft)'],
  ['rgba(34, 211, 238, 0.11)', 'var(--accent-soft)'],
  ['rgba(34, 211, 238, 0.1)', 'var(--accent-soft)'],
  ['rgba(34, 211, 238, 0.08)', 'color-mix(in srgb, var(--accent) 8%, transparent)'],
  ['rgba(34, 211, 238, 0.03)', 'color-mix(in srgb, var(--accent) 3%, transparent)'],
  ['rgba(34, 211, 238, 0)', 'color-mix(in srgb, var(--accent) 0%, transparent)'],
  ['#67e8f9', 'var(--accent-strong)'],
  ['#0b7f92', 'var(--accent-deep)'],
  ['#04222a', 'var(--on-accent)'],

  // ---- error / danger ----
  ['rgba(239, 68, 68, 0.4)', 'var(--error-line)'],
  ['rgba(239, 68, 68, 0.35)', 'var(--error-line)'],
  ['rgba(239, 68, 68, 0.2)', 'color-mix(in srgb, var(--error) 20%, transparent)'],
  ['rgba(239, 68, 68, 0.12)', 'var(--error-soft)'],
  ['rgba(239, 68, 68, 0.1)', 'var(--error-soft)'],
  ['rgba(239, 68, 68, 0.05)', 'color-mix(in srgb, var(--error) 5%, transparent)'],
  ['#fca5a5', 'var(--error-text)'],
  ['#ffd7d7', 'var(--error-text)'],
  ['#ff8f8f', 'var(--danger)'],

  // ---- warning ----
  ['rgba(245, 158, 11, 0.35)', 'var(--warning-line)'],
  ['rgba(245, 158, 11, 0.1)', 'var(--warning-soft)'],
  ['rgba(245, 158, 11, 0.08)', 'var(--warning-soft)'],
  ['#fcd34d', 'var(--warning-text)'],
  ['#ffe6bd', 'var(--warning-text)'],
  ['#f0c674', 'var(--warning)'],

  // ---- success / idle / disabled ----
  ['rgba(34, 197, 94, 0.1)', 'var(--success-soft)'],
  ['rgba(139, 152, 168, 0.12)', 'var(--idle-soft)'],
  ['rgba(71, 85, 105, 0.25)', 'var(--disabled-soft)'],

  // ---- surfaces ----
  ['rgba(16, 43, 78, 0.35)', 'color-mix(in srgb, var(--ify-navy) 35%, transparent)'],
  ['rgba(21, 28, 37, 0.4)', 'color-mix(in srgb, var(--surface) 40%, transparent)'],
  ['rgba(4, 6, 9, 0.72)', 'var(--overlay)'],
  ['rgba(4, 7, 11, 0.72)', 'var(--overlay)'],
  ['rgba(8, 11, 16, 0.9)', 'var(--overlay)'],
  ['rgba(255, 255, 255, 0.06)', 'color-mix(in srgb, var(--white) 6%, transparent)'],
  ['rgba(255, 255, 255, 0.03)', 'color-mix(in srgb, var(--white) 3%, transparent)'],
  ['rgba(255, 255, 255, 0.025)', 'color-mix(in srgb, var(--white) 2.5%, transparent)'],
  ['rgba(255, 255, 255, 0.022)', 'color-mix(in srgb, var(--white) 2.2%, transparent)'],
  ['rgba(255, 255, 255, 0)', 'color-mix(in srgb, var(--white) 0%, transparent)']
];

const FILES = ['base.css', 'layout.css', 'components.css', 'pages.css', 'app.css', 'cards.css'];

/**
 * Radii, on the same terms: a literal rounds onto the nearest token step, so 7/9/10px collapse onto the
 * scale instead of living beside it. `50%` becomes the named circle token.
 */
const RADII = [
  ['border-radius: 999px;', 'border-radius: var(--radius-pill);'],
  ['border-radius: 50%;', 'border-radius: var(--radius-circle);'],
  ['border-radius: 16px;', 'border-radius: var(--radius-xl);'],
  ['border-radius: 12px;', 'border-radius: var(--radius-lg);'],
  ['border-radius: 10px;', 'border-radius: var(--radius-md);'],
  ['border-radius: 9px;', 'border-radius: var(--radius-md);'],
  ['border-radius: 8px;', 'border-radius: var(--radius-md);'],
  ['border-radius: 7px;', 'border-radius: var(--radius-sm);'],
  ['border-radius: 6px;', 'border-radius: var(--radius-sm);'],
  ['border-radius: 4px;', 'border-radius: var(--radius-sm);'],
  ['border-radius: var(--radius-sm, 8px);', 'border-radius: var(--radius-sm);']
];

let changed = 0;
for (const name of FILES) {
  const path = join(CSS, name);
  let source = readFileSync(path, 'utf8');
  const before = source;
  for (const [literal, token] of MAP) {
    source = source.split(literal).join(token);
  }
  for (const [literal, token] of RADII) {
    source = source.split(literal).join(token);
  }
  if (source !== before) {
    writeFileSync(path, source);
    changed += 1;
    console.log(`rewrote ${name}`);
  }
}
console.log(changed ? `${changed} stylesheet(s) updated` : 'nothing to change');
