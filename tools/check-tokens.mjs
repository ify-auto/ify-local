/**
 * Guard: every custom property a stylesheet READS must be defined by one it ships — or it is a typo that
 * silently does nothing (which is how `var(--amber)` once lost a notice's warning tone).
 *
 * Run from `local/`:  node tools/check-tokens.mjs
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readdirSync, statSync } from 'node:fs';

const CSS = join(process.cwd(), 'public', 'css');
const JS = join(process.cwd(), 'public', 'js');
const FILES = ['tokens.css', 'base.css', 'layout.css', 'components.css', 'pages.css', 'app.css', 'cards.css'];

const sources = FILES.map((name) => ({ name, text: readFileSync(join(CSS, name), 'utf8') }));
const all = sources.map((entry) => entry.text).join('\n');

/** Every custom property this panel DEFINES — in CSS, or from JS through `style.setProperty`/`style="…"`. */
const declared = new Set([...all.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((match) => match[1]));

function walk(dir, found = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, found);
    else if (name.endsWith('.js')) found.push(full);
  }
  return found;
}
for (const file of walk(JS)) {
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(/setProperty\(\s*['"](--[a-zA-Z0-9-]+)['"]/g)) declared.add(match[1]);
  for (const match of text.matchAll(/['"`](--[a-zA-Z0-9-]+)\s*:/g)) declared.add(match[1]);
}

let problems = 0;
for (const { name, text } of sources) {
  for (const match of text.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
    if (declared.has(match[1])) continue;
    // A component-level token that a page may set inline (e.g. `--card-field-columns`) is exempt only
    // when the stylesheet supplies a fallback; an unfallback'd unknown is the typo this guard is for.
    const fallback = text.slice(match.index).includes('var(' + match[1]);
    problems += 1;
    console.log(`  ${name}: var(${match[1]}) is never defined${fallback ? '' : ''}`);
  }
}

console.log(problems === 0 ? 'all custom properties resolve' : `${problems} unresolved custom properties`);
process.exitCode = problems === 0 ? 0 : 1;
