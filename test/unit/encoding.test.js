/**
 * Unit test: the panel's own text is clean UTF-8 — no mojibake, no replacement characters.
 *
 * WHY THIS EXISTS: an editor round-trip (read a UTF-8 file as Windows-1252, write it back as UTF-8) turned
 * "·" into "Â·" and "—" into "â€”" in dozens of files. It is invisible in a diff and only shows up in the
 * running interface, so it is guarded here: every source file must decode as valid UTF-8 and must not
 * contain the byte patterns that mis-decoding produces.
 *
 * Run with: node test/unit/encoding.test.js
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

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

/** The sequences a CP1252 round-trip leaves behind, plus the replacement character. */
const MOJIBAKE = /\u00c2[\u00a0-\u00bf]|\u00e2\u20ac|\u00c3[\u0080-\u00bf]|\ufffd/;

const walk = (dir, out = []) => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(js|css|html)$/.test(entry)) out.push(full);
  }
  return out;
};

const files = [...walk('public'), ...walk('src')];

// ------------------------------------------------------------------ [1] bytes
section(1, 'every frontend and backend source is valid UTF-8');

const decoder = new TextDecoder('utf-8', { fatal: true });
const invalid = [];
for (const file of files) {
  try {
    decoder.decode(readFileSync(file));
  } catch {
    invalid.push(file);
  }
}
check(invalid.length === 0, `all ${files.length} files decode as UTF-8`, invalid.join(', '));

// --------------------------------------------------------------- [2] mojibake
section(2, 'no file carries the scars of a bad re-encode');

const damaged = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  text.split(/\r?\n/).forEach((line, index) => {
    if (MOJIBAKE.test(line)) damaged.push(`${file}:${index + 1}`);
  });
}
check(damaged.length === 0, 'no mojibake marker anywhere', damaged.slice(0, 5).join(' | '));

// --------------------------------------------------------------- [3] the shell
section(3, 'the document declares its encoding');

const html = readFileSync('public/index.html', 'utf8');
check(/<meta\s+charset="utf-8"/i.test(html), 'index.html declares UTF-8 in the document head');
check(html.indexOf('<meta charset="utf-8"') < html.indexOf('<link rel="stylesheet"'), 'before any stylesheet or script is parsed');

// ------------------------------------------------- [4] the strings users read
section(4, 'the punctuation the interface relies on is real');

const profiles = readFileSync('public/js/pages/profiles.js', 'utf8');
check(profiles.includes('…') || profiles.includes('\\u2026'), 'the panel uses a real ellipsis (or its escape)');
check(!profiles.includes('Â'), 'and no mis-decoded character survives in the profiles page');
check(/[\u2014\u2013]/.test(readFileSync('public/js/pages/dashboard.js', 'utf8')), 'an em dash renders as an em dash');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
