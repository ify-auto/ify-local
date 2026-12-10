/**
 * Unit test: THE PASTED PROXY LIST — ITS FORMAT, AND THE POOL IT REPLACES.
 *
 * The Proxies page asks WHICH SHAPE the pasted data is in and sends that choice with the text. This suite pins the whole
 * contract around it:
 *
 *   [1] every advertised format parses exactly as its label says — and nothing else does;
 *   [2] the selected format is a PROMISE: a line in another shape is refused, never reinterpreted;
 *   [3] credentials: delimiters inside them, URL-decoding where it applies, and never a leak;
 *   [4] the list as a WHOLE: blank lines, padding, duplicates, one bad line refusing everything;
 *   [5] there is NO COUNT CEILING: a large list is stored whole, never truncated;
 *   [6] a submission REPLACES the pool, and a refused one changes nothing;
 *   [7] removal: one proxy, every proxy, an empty pool, and a run in flight refusing both;
 *   [8] the page defers the grammar to the server (no rule, no format list, no ceiling of its own).
 *
 * Run with: node test/unit/proxy-paste.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const here = dirname(fileURLToPath(import.meta.url));

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const { createProxyController, parsePastedList, maskInput, inputFormats, inputFormat, PROXY_ERRORS, PROXY_INPUT_FORMATS } =
  await import('../../src/proxy/index.js');

/** Dummy credentials only: a real pool must never be reproduced with a real password. */
const USER = 'PROXY_USERNAME';
const SECRET = 'PROXY_PASSWORD';
const HOST = '203.0.113.10';
const PORT = '8080';

/** One accepted line, normalized as the record stores it. */
const read = (line, format) => {
  const parsed = parsePastedList(line, { format });
  if (parsed.ok !== true) return { problem: parsed.invalid?.[0]?.problems?.[0] ?? parsed.message ?? 'refused' };
  const entry = parsed.entries[0];
  return {
    scheme: entry.record.scheme,
    host: entry.record.host,
    port: entry.record.port,
    username: entry.record.username,
    password: entry.record.password
  };
};

/** The reason one line is refused, or null when it is accepted. */
const refusedBy = (line, format = 'host-port-user-pass') => {
  const parsed = parsePastedList(line, { format });
  return parsed.ok === true ? null : parsed.invalid?.[0]?.problems?.[0] ?? parsed.message ?? 'refused';
};

/** Every format, with a line written in it and the record it must produce. */
const FORMAT_CASES = [
  {
    format: 'host-port-user-pass',
    label: 'host:port:user:pass',
    line: `${HOST}:${PORT}:${USER}:${SECRET}`,
    expect: { scheme: 'http', host: HOST, port: 8080, username: USER, password: SECRET }
  },
  {
    format: 'host-port-at-user-pass',
    label: 'host:port@user:pass',
    line: `${HOST}:${PORT}@${USER}:${SECRET}`,
    expect: { scheme: 'http', host: HOST, port: 8080, username: USER, password: SECRET }
  },
  {
    format: 'scheme-host-port-user-pass',
    label: 'scheme://host:port:user:pass',
    line: `socks5://${HOST}:${PORT}:${USER}:${SECRET}`,
    expect: { scheme: 'socks5', host: HOST, port: 8080, username: USER, password: SECRET }
  },
  {
    format: 'scheme-user-pass-at-host-port',
    label: 'scheme://user:pass@host:port',
    line: `https://${USER}:${SECRET}@${HOST}:${PORT}`,
    expect: { scheme: 'https', host: HOST, port: 8080, username: USER, password: SECRET }
  },
  {
    format: 'scheme-host-port-at-user-pass',
    label: 'scheme://host:port@user:pass',
    line: `socks4://${HOST}:${PORT}@${USER}:${SECRET}`,
    expect: { scheme: 'socks4', host: HOST, port: 8080, username: USER, password: SECRET }
  },
  {
    format: 'user-pass-at-host-port',
    label: 'user:pass@host:port',
    line: `${USER}:${SECRET}@${HOST}:${PORT}`,
    expect: { scheme: 'http', host: HOST, port: 8080, username: USER, password: SECRET }
  },
  {
    format: 'host-port',
    label: 'host:port',
    line: `${HOST}:${PORT}`,
    expect: { scheme: 'http', host: HOST, port: 8080, username: '', password: '' }
  }
];

// ------------------------------------------------------------------ [1] the formats
section(1, 'every advertised format parses exactly as its label says');

check(
  PROXY_INPUT_FORMATS.length === FORMAT_CASES.length,
  'the suite covers EVERY format the client advertises',
  `${FORMAT_CASES.length} of ${PROXY_INPUT_FORMATS.length}`
);
check(
  inputFormats()
    .map((entry) => entry.label)
    .join(' | ') === FORMAT_CASES.map((entry) => entry.label).join(' | '),
  'and in the order the page offers them',
  inputFormats().map((entry) => entry.label).join(' | ')
);

for (const entry of FORMAT_CASES) {
  const result = read(entry.line, entry.format);
  check(
    result.problem === undefined &&
      result.scheme === entry.expect.scheme &&
      result.host === entry.expect.host &&
      result.port === entry.expect.port &&
      result.username === entry.expect.username &&
      result.password === entry.expect.password,
    `${entry.label} is read as that shape`,
    JSON.stringify(result)
  );
}

check(inputFormat('host-port')?.credentials === false, 'the shape without credentials says so');
check(inputFormat('scheme-user-pass-at-host-port')?.scheme === true, 'a scheme shape says it keeps the scheme');
check(inputFormat('scheme-user-pass-at-host-port')?.decoded === true, 'a userinfo shape says its credentials are decoded');
check(inputFormat('host-port-user-pass')?.decoded === false, 'a colon-field shape does not decode');
check(inputFormat('not-a-format') === null, 'an unknown format is not a format');

// ------------------------------------------------------------------ [2] a format is a promise
section(2, 'the selected format is the ONLY interpretation — another shape is refused, never repaired');

/** Each line is a DIFFERENT advertised format from the one being read. */
const MISMATCHES = [
  { format: 'host-port-user-pass', line: `http://${HOST}:${PORT}:${USER}:${SECRET}`, because: /no scheme/i },
  { format: 'host-port-user-pass', line: `${HOST}:${PORT}@${USER}:${SECRET}`, because: /@ is not part of this format/i },
  { format: 'host-port-user-pass', line: `${HOST}:${PORT}`, because: /four colon-separated fields/i },
  { format: 'host-port', line: `${HOST}:${PORT}:${USER}:${SECRET}`, because: /host:port/i },
  { format: 'host-port', line: `http://${HOST}:${PORT}`, because: /no scheme/i },
  { format: 'scheme-user-pass-at-host-port', line: `${USER}:${SECRET}@${HOST}:${PORT}`, because: /scheme:\/\//i },
  { format: 'scheme-user-pass-at-host-port', line: `${HOST}:${PORT}:${USER}:${SECRET}`, because: /scheme:\/\//i },
  { format: 'scheme-host-port-user-pass', line: `${USER}:${SECRET}@${HOST}:${PORT}`, because: /scheme:\/\//i },
  { format: 'user-pass-at-host-port', line: `${HOST}:${PORT}:${USER}:${SECRET}`, because: /@/i },
  { format: 'host-port-at-user-pass', line: `${USER}:${SECRET}@${HOST}:${PORT}`, because: /address BEFORE the @/i }
];

for (const entry of MISMATCHES) {
  const problem = refusedBy(entry.line, entry.format) ?? '';
  check(
    entry.because.test(problem),
    `${entry.format} refuses a line written another way`,
    `${entry.line} -> ${problem}`
  );
}

check(
  /is not an input format this client reads/.test(refusedBy(`${HOST}:${PORT}`, 'host:port:user') ?? ''),
  'an unknown format is refused as a format, not as a line',
  String(refusedBy(`${HOST}:${PORT}`, 'host:port:user'))
);
check(
  (parsePastedList('x', { format: 'nope' }).formats ?? []).length === PROXY_INPUT_FORMATS.length,
  'and the refusal offers the formats this client does read'
);
check(refusedBy(`http://${HOST}:${PORT}`) !== null, 'the DEFAULT format is the historical one, so an old caller behaves as before');

// ------------------------------------------------------------------ [3] credentials
section(3, 'credentials: delimiters inside them, URL-decoding where it applies, and never a leak');

check(read(`${HOST}:${PORT}:${USER}:pa:ss`, 'host-port-user-pass').password === 'pa:ss', 'a colon shape keeps a `:` in the password');
check(read(`${HOST}:${PORT}:${USER}:pa@ss`, 'host-port-user-pass').password === 'pa@ss', 'and an `@` too');
check(read(`${HOST}:${PORT}@${USER}:pa@ss`, 'host-port-at-user-pass').password === 'pa@ss', 'the host-first @ shape keeps an `@` in the password');
check(read(`http://${USER}:pa@ss@${HOST}:${PORT}`, 'scheme-user-pass-at-host-port').password === 'pa@ss', 'the userinfo shape keeps an `@` in the password (split at the LAST @)');
check(read(`http://${USER}:pa:ss@${HOST}:${PORT}`, 'scheme-user-pass-at-host-port').password === 'pa:ss', 'and a `:` in it');

const encoded = read(`http://${USER}:p%40ss%3Aword@${HOST}:${PORT}`, 'scheme-user-pass-at-host-port');
check(encoded.password === 'p@ss:word', 'a userinfo password is URL-DECODED', String(encoded.password));
check(read(`${HOST}:${PORT}:${USER}:p%40ss`, 'host-port-user-pass').password === 'p%40ss', 'a colon FIELD is literal, so `%40` stays `%40`');
check(
  /not a usable value/.test(refusedBy(`http://${USER}:100%@${HOST}:${PORT}`, 'scheme-user-pass-at-host-port') ?? ''),
  'a `%` that is not an encoding is refused where credentials are DECODED, never silently mangled',
  String(refusedBy(`http://${USER}:100%@${HOST}:${PORT}`, 'scheme-user-pass-at-host-port'))
);
check(refusedBy(`${HOST}:${PORT}:`, 'host-port-user-pass') !== null, 'an empty password is refused');

// NOTHING A SURFACE READS MAY CARRY THE SECRET.
const brokenList = parsePastedList(`http://${USER}:${SECRET}@${HOST}:0\n${HOST}:${PORT}:${USER}:${SECRET}:extra`, {
  format: 'scheme-user-pass-at-host-port'
});
check(JSON.stringify(brokenList).includes(SECRET) === false, 'a refusal never repeats the password');
check(JSON.stringify(brokenList).includes(USER) === false, 'nor the username');
check(maskInput(`http://${USER}:${SECRET}@${HOST}:${PORT}`, 'scheme-user-pass-at-host-port') === `http://***@${HOST}:${PORT}`, 'a masked line keeps the address and hides the credentials', maskInput(`http://${USER}:${SECRET}@${HOST}:${PORT}`, 'scheme-user-pass-at-host-port'));
check(maskInput(`${HOST}:${PORT}:${USER}:${SECRET}`, 'host-port-user-pass') === `${HOST}:${PORT}:***`, 'a colon shape is masked by position');
check(!maskInput(`${USER}:${SECRET}`, 'host-port-user-pass').includes(SECRET), 'a line that fits no shape shows no credential', maskInput(`${USER}:${SECRET}`, 'host-port-user-pass'));

// ------------------------------------------------------------------ [4] the list as a whole
section(4, 'the list: blank lines ignored, padding trimmed, duplicates reported, one bad line refusing all');

{
  const text = [
    '',
    `  203.0.113.10:8080:${USER}:${SECRET}  `,
    '   ',
    `203.0.113.11:3128:${USER}:${SECRET}`,
    '',
    `203.0.113.10:8080:${USER}:${SECRET}`,
    ''
  ].join('\n');

  const parsed = parsePastedList(text, { format: 'host-port-user-pass' });
  check(parsed.ok === true, 'a list with blank lines and padding is accepted', parsed.message ?? '');
  check(parsed.counts.blank === 4, 'every blank line is counted and ignored', String(parsed.counts.blank));
  check(parsed.counts.valid === 2, 'the two real lines are stored', String(parsed.counts.valid));
  check(parsed.counts.duplicates === 1, 'the repeated proxy is a duplicate, not a third entry', String(parsed.counts.duplicates));
  check(parsed.duplicates[0]?.line === 6 && parsed.duplicates[0]?.firstLine === 2, 'and it is reported against the line it repeats');
  check(parsed.entries[0].record.host === '203.0.113.10', 'the surrounding whitespace was trimmed from the host');
  check(parsed.format === 'host:port:user:pass', 'and the format it was read as is part of the answer', String(parsed.format));

  const empty = parsePastedList('\n   \n\n', { format: 'host-port-user-pass' });
  check(empty.ok === false && /contains no proxies/.test(empty.message ?? ''), 'an empty list is refused as holding nothing', String(empty.message));

  const mixed = parsePastedList(`203.0.113.10:8080:${USER}:${SECRET}\n203.0.113.11:80\n`, { format: 'host-port-user-pass' });
  check(mixed.ok === false, 'one unusable line refuses the list as a whole');
  check(mixed.invalid.length === 1 && mixed.invalid[0].line === 2, 'the bad line is named by number', JSON.stringify(mixed.invalid));
  check(/nothing has been written/.test(mixed.message ?? ''), 'and the refusal says nothing was written', mixed.message);

  // MIXED FORMATS UNDER ONE SELECTION: every line in the OTHER shape is reported, and none is guessed.
  const mixture = parsePastedList(
    [`http://${HOST}:${PORT}:${USER}:${SECRET}`, `${HOST}:${PORT}:${USER}:${SECRET}`].join('\n'),
    { format: 'host-port-user-pass' }
  );
  check(mixture.ok === false && mixture.invalid.length === 1, 'a mixed list fails on the line that does not fit', JSON.stringify(mixture.counts));
  check(mixture.entries.length === 1, 'while the line that fits is still parsed and counted', String(mixture.entries.length));
}

// ------------------------------------------------------------------ [5] no ceiling
section(5, 'NO COUNT CEILING: a large list is stored whole, never truncated');

{
  const controller = createProxyController({});
  const SIZE = 5000;

  // ONE AT A TIME is uncapped too (and it is cleared first, because this suite shares one database).
  const single = controller.add({ url: `http://${HOST}:${PORT}` });
  check(single.ok === true, 'a proxy can still be added one at a time', JSON.stringify(single.error ?? ''));
  controller.removeAll();

  const big = Array.from({ length: SIZE }, (_, index) => `10.${Math.floor(index / 250)}.${index % 250}.1:8080:${USER}:${SECRET}`).join('\n');

  const applied = controller.replaceFromText(big, 'host-port-user-pass');
  check(applied.ok === true, `a list of ${SIZE} proxies is accepted`, JSON.stringify(applied.error ?? applied.message));
  check(applied.imported === SIZE, 'and EVERY entry is stored — nothing is truncated', String(applied.imported));
  check(controller.list().proxies.length === SIZE, 'the pool really holds them all', String(controller.list().proxies.length));
  check(!('limit' in controller.list()), 'the list document carries no limit any more', JSON.stringify(Object.keys(controller.list())));

  // THE DATABASE IS SHARED BY THIS SUITE, so the 5000 rows are cleared before the next section reads it.
  const cleared = controller.removeAll();
  check(cleared.ok === true && cleared.removed === SIZE, 'and the whole pool can be removed again', String(cleared.removed));
}

// ------------------------------------------------------------------ [6] replace, never merge
section(6, 'a submission REPLACES the pool; a refused one changes nothing');

{
  const controller = createProxyController({});
  controller.add({ url: '198.51.100.1:8080' });
  controller.add({ url: '198.51.100.2:8080' });
  check(controller.list().proxies.length === 2, 'two proxies are stored first', String(controller.list().proxies.length));

  // A REFUSED list: the stored pool must be untouched.
  const refused = controller.replaceFromText(`203.0.113.10:8080:${USER}:${SECRET}\nnot-a-proxy\n`, 'host-port-user-pass');
  check(refused.ok === false && refused.replaced === false, 'an invalid list is refused and reports nothing replaced', JSON.stringify(refused.error));
  check(controller.list().proxies.length === 2, 'the stored pool is untouched after a refusal');
  check(
    controller.list().proxies.map((row) => row.host).join(',') === '198.51.100.1,198.51.100.2',
    'with the same two proxies, in order',
    controller.list().proxies.map((row) => row.host).join(',')
  );

  // THE PREVIEW writes nothing either, and states the format it was read as.
  const preview = controller.replacePreview(`203.0.113.10:8080:${USER}:${SECRET}\n`, 'host-port-user-pass');
  check(preview.ok === true && preview.format === 'host:port:user:pass', 'a usable list previews as usable, in its format', String(preview.format));
  check(preview.replacement.stored === 2 && preview.replacement.removesAll === true, 'and the preview states that the two stored proxies are removed', JSON.stringify(preview.replacement));
  check(!('capacity' in preview), 'with no capacity arithmetic in the report', JSON.stringify(Object.keys(preview)));
  check(controller.list().proxies.length === 2, 'the preview wrote nothing');

  // A USABLE list, in a SCHEME format: the pool becomes exactly that list, and the scheme is KEPT.
  const applied = controller.replaceFromText(
    [
      `socks5://203.0.113.20:1080:${USER}:${SECRET}`,
      `socks5://203.0.113.21:1081:${USER}:${SECRET}`,
      `socks5://203.0.113.22:1082:${USER}:${SECRET}`
    ].join('\n'),
    'scheme-host-port-user-pass'
  );
  check(applied.ok === true, 'a usable list is stored', JSON.stringify(applied.error ?? ''));
  check(applied.replaced === true && applied.removed === 2 && applied.imported === 3, 'removing the two and storing the three', `${applied.removed}/${applied.imported}`);

  const after = controller.list();
  check(after.proxies.length === 3, 'the pool holds exactly the pasted entries', String(after.proxies.length));
  check(
    after.proxies.map((row) => row.host).join(',') === '203.0.113.20,203.0.113.21,203.0.113.22',
    'in the pasted order',
    after.proxies.map((row) => row.host).join(',')
  );
  check(after.proxies.every((row) => row.scheme === 'socks5'), 'with the scheme each line declared', after.proxies.map((row) => row.scheme).join(','));
  check(after.proxies.every((row) => row.hasPassword === true), 'and each carries a stored credential');
  check(after.proxies[0].url === 'socks5://203.0.113.20:1080', 'the address a surface shows keeps the scheme', after.proxies[0].url);
  check(after.selected === null, 'the old default was cleared with the record it named', String(after.selected));
}

// ------------------------------------------------------------------ [7] removal
section(7, 'removal: one proxy, every proxy, an empty pool, and a run in flight');

{
  let active = false;
  const controller = createProxyController({ sessionActive: () => active });
  controller.replaceFromText(
    [`203.0.113.30:8080:${USER}:${SECRET}`, `203.0.113.31:8080:${USER}:${SECRET}`].join('\n'),
    'host-port-user-pass'
  );

  const pool = controller.list();
  const [kept, doomed] = pool.proxies.map((row) => row.id);

  // ONE. A proxy a session is HOLDING is removed, and the answer says who lost it.
  controller.claim(doomed, 'PROFILE-AAAA', { sessionId: 'SESSION-AAAA1111' });
  check(controller.ownerOf(doomed) !== null, 'a proxy is held by a session');
  const one = controller.remove(doomed);
  check(one.ok === true && one.removed === doomed, 'removing one takes exactly that record', JSON.stringify(one.removed));
  check(one.releasedOwner?.sessionId === 'SESSION-AAAA1111', 'and names the session whose reservation went with it', JSON.stringify(one.releasedOwner));
  check(controller.list().proxies.length === 1 && controller.list().proxies[0].id === kept, 'the other proxy is untouched');
  check(controller.ownerOf(doomed) === null, 'and the reservation is gone with the row');
  check(controller.list().inUse.length === 0, 'so nothing is reported as in use');

  // REMOVE ALL, with a reservation on the remaining one.
  controller.claim(kept, 'PROFILE-BBBB', { sessionId: 'SESSION-BBBB2222' });
  controller.select(kept);
  const all = controller.removeAll();
  check(all.ok === true && all.removed === 1, 'remove all reports how many went', JSON.stringify(all.removed));
  check(all.released === 1 && all.releasedOwners[0].sessionId === 'SESSION-BBBB2222', 'and every reservation it released', JSON.stringify(all.releasedOwners));
  check(all.selected === null, 'the default is cleared with the pool', String(all.selected));
  const empty = controller.list();
  check(empty.proxies.length === 0, 'the pool is empty', String(empty.proxies.length));
  check(
    empty.selected === null && empty.inUse.length === 0 && empty.owners.length === 0,
    'and nothing else is left behind',
    JSON.stringify({ selected: empty.selected, inUse: empty.inUse, owners: empty.owners })
  );

  // AN EMPTY POOL IS NOT AN ERROR.
  const again = controller.removeAll();
  check(again.ok === true && again.removed === 0, 'removing an empty pool succeeds with nothing removed', JSON.stringify(again));

  // A RUN IN FLIGHT OWNS ITS EGRESS: both removals are refused, and nothing changes.
  controller.add({ url: '203.0.113.40:8080' });
  controller.add({ url: '203.0.113.41:8080' });
  const [victim] = controller.list().proxies;
  active = true;
  const attempt = (operation) => {
    try {
      operation();
      return null;
    } catch (error) {
      return error;
    }
  };
  const singleRefusal = attempt(() => controller.remove(victim.id));
  const bulkRefusal = attempt(() => controller.removeAll());
  active = false;

  check(singleRefusal?.code === PROXY_ERRORS.session_active, 'removing one is refused while a run is in flight', String(singleRefusal?.code));
  check(/in use/.test(String(singleRefusal?.message)), 'and the refusal says how many proxies are held', String(singleRefusal?.message));
  check(bulkRefusal?.code === PROXY_ERRORS.session_active, 'removing all is refused too', String(bulkRefusal?.code));
  check(controller.list().proxies.length === 2, 'with the pool exactly as it was', String(controller.list().proxies.length));

  const unknown = attempt(() => controller.remove('PRX-NOT-THERE'));
  check(unknown?.code === PROXY_ERRORS.not_found, 'removing a proxy that does not exist is its own refusal', String(unknown?.code));
}

// ------------------------------------------------------------------ [8] the page defers to the server
section(8, 'the page composes the shared components, and the FORMAT is the server’s to define');

{
  const page = readFileSync(join(here, '..', '..', 'public', 'js', 'pages', 'proxies.js'), 'utf8');
  const server = readFileSync(join(here, '..', '..', 'src', 'server.js'), 'utf8');
  /** The source WITHOUT its commentary: a doc block may name what was removed; code may not contain it. */
  const codeOf = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const pageCode = codeOf(page);

  check(/\/api\/proxies\/replace\/preview/.test(page), 'the page previews and replaces through the API');
  check(/\/api\/proxies\/replace['"]/.test(page), 'and sends the replacement to its own route');
  check(/createDropdown\(/.test(page), 'the format is chosen with the shared dropdown');
  check(/formats \?\? \[\]/.test(page), 'and the options come from the SERVER’s list, not a constant here');
  check(/\{ text: pasted, format \}/.test(page), 'the selected format travels with the text', '');
  check(!/host:port:user:pass/.test(pageCode), 'the page hard-codes NO format of its own', '');
  check(!/Use as default|Clear default|Rotate default/.test(pageCode), 'and offers none of the removed default actions', '');
  check(!/api\.post\(`?\/api\/proxies\/(rotate|select-none)/.test(pageCode), 'nor calls an endpoint that no longer exists');
  check(/confirmModal\(/.test(pageCode), 'confirmation is the shared dialog, never a browser prompt');
  check(/Remove all/.test(pageCode) && /actionButton\('Remove'/.test(pageCode), 'both removals are offered: the pool and a single card');
  check(/dropFromPool\(/.test(pageCode) && /change: \{ type: 'remove', id \}/.test(pageCode), 'a single removal patches the gallery in place');
  check(/createCardGallery\(/.test(pageCode) && /cardShell\(/.test(pageCode), 'with the shared gallery and card shell');
  check(!/MutationObserver|setInterval/.test(pageCode), 'no observer and no timer');

  // THE ENDPOINTS THE REMOVED ACTIONS USED ARE GONE, and remove-all is the one that replaced them.
  check(
    !/server\.post\('\/api\/proxies\/(:id\/select|select-none|rotate)'/.test(codeOf(server)),
    'the server registers no default-selection endpoint'
  );
  check(/server\.delete\('\/api\/proxies',/.test(server), 'and DELETE /api/proxies is the collection’s own route');
  check(
    /replacePreview\(text, format\)/.test(server) && /replaceFromText\(text, format\)/.test(server),
    'the preview and replace routes pass the format through'
  );
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
