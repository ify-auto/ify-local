/**
 * One-off structural edit: replace a contiguous line range of a file with the text of another file.
 *
 *   node tools/splice.mjs <target> <replacement> <fromLine> <toLine>   (1-based, inclusive)
 *
 * Used for the Sessions page's live-update refactor, where the range is large and the replacement must
 * land exactly in place.
 */

import { readFileSync, writeFileSync } from 'node:fs';

const [target, replacementFile, fromArg, toArg] = process.argv.slice(2);
if (!target || !replacementFile || !fromArg || !toArg) {
  console.error('usage: node tools/splice.mjs <target> <replacement> <fromLine> <toLine>');
  process.exit(2);
}

const lines = readFileSync(target, 'utf8').split(/\r?\n/);
const replacement = readFileSync(replacementFile, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
const from = Number(fromArg);
const to = Number(toArg);

const next = [...lines.slice(0, from - 1), ...replacement, ...lines.slice(to)];
writeFileSync(target, next.join('\n'));
console.log(`${target}: replaced lines ${from}..${to} with ${replacement.length} line(s)`);
