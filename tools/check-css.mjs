import fs from 'node:fs';
import path from 'node:path';

function walkDir(dir, found = []) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walkDir(full, found);
    else if (name.endsWith('.css')) found.push(full);
  }
  return found;
}

const files = walkDir('public/css');
for (const f of files) {
  const s = fs.readFileSync(f, 'utf8');
  const open = (s.match(/\{/g) || []).length;
  const close = (s.match(/\}/g) || []).length;
  console.log(open === close ? 'OK' : 'UNBALANCED', f, '{=' + open, '}=' + close);
}
