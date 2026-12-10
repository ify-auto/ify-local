/**
 * Unit test: THE PROXY CONTRACT, AND THE POOL AS A TXT FILE.
 *
 * The contract REPLACED the previous one: a proxy is a LINE, in exactly one of two forms
 * (`host:port`, or `scheme://user:pass@host:port`), and a `.txt` file of those lines IS the pool — an
 * import replaces it, an export writes it back. This suite pins:
 *
 *   - both accepted forms, and the refusals (a path, a query, a space, a missing port, credentials
 *     without a scheme, an unsupported scheme);
 *   - one parser for the input, the import and the export, so a written file re-imports exactly;
 *   - blank lines ignored, malformed lines named by NUMBER and reason, and a file refused whole rather
 *     than half-imported;
 *   - IMPORT REPLACES: the stored pool is removed and the file's entries are stored in its order;
 *   - the removal of Test Proxy: no probe, no test action, no availability state in the public shape.
 *
 * Run with: node test/unit/proxy-import.test.js
 */

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` - ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const db = await import('../../src/sqlite/index.js');
db.open(':memory:');

const module_ = await import('../../src/proxy/index.js');
const {
  PROXY_ERRORS,
  PROXY_SCHEMES,
  buildExport,
  createProxyController,
  maskLine,
  parseImportFile,
  parseProxy,
  publicConfig,
  toLine,
  toUrl,
  validateConfig
} = module_;

/** Dummy credentials only: a real pool must never be reproduced with a real password. */
const USER = 'PROXY_USERNAME';
const SECRET = 'PROXY_PASSWORD';
const LEAK = 'NEVER-PRINT-THIS-SECRET';

/** The reason one line is refused, or null when it is accepted. */
const refusalOf = (line) => {
  try {
    parseProxy(line);
    return null;
  } catch (error) {
    return error?.message ?? 'refused';
  }
};

/** Every human-readable reason a parse result carries (never a credential, by contract). */
const reasonsOf = (parsed) => [
  parsed?.message ?? '',
  ...(parsed?.invalid ?? []).flatMap((entry) => entry.problems ?? [])
];


// --------------------------------------------------------------------------- [1] the two forms
section(1, 'exactly two forms: host:port, and scheme://user:pass@host:port');

const plain = parseProxy('10.0.0.1:8080');
check(
  plain.scheme === 'http' && plain.host === '10.0.0.1' && plain.port === 8080,
  'host:port is an http proxy with no credentials',
  JSON.stringify(plain)
);
check(plain.username === '' && plain.password === '', 'and carries no credential');

const authenticated = parseProxy('https://user:secret@gateway.example.test:8443');
check(
  authenticated.scheme === 'https' &&
    authenticated.host === 'gateway.example.test' &&
    authenticated.port === 8443,
  'scheme://user:pass@host:port keeps the scheme, host and port',
  JSON.stringify(authenticated)
);
check(
  authenticated.username === 'user' && authenticated.password === 'secret',
  'and keeps both credentials',
  JSON.stringify({ username: authenticated.username })
);

for (const scheme of PROXY_SCHEMES) {
  const parsed = parseProxy(`${scheme}://h.example.test:1080`);
  check(parsed.scheme === scheme, `${scheme} is an accepted scheme (a scheme alone needs no credential)`);
}
check(parseProxy('SOCKS5://h.example.test:1080').scheme === 'socks5', 'the scheme is case-insensitive');

const encoded = parseProxy('socks5://user%40name:p%40ss%3Aword@h.example.test:1080');
check(
  encoded.username === 'user@name' && encoded.password === 'p@ss:word',
  'percent-encoded credentials are decoded exactly once',
  JSON.stringify(encoded.username)
);

const atInPassword = parseProxy('http://user:p@ss@h.example.test:8080');
check(atInPassword.username === 'user' && atInPassword.password === 'p@ss', 'the userinfo ends at the LAST @');

const ipv6 = parseProxy('[::1]:1080');
check(ipv6.host === '[::1]' && ipv6.port === 1080, 'a bracketed IPv6 host parses');

// --------------------------------------------------------------------------- [2] what is refused
section(2, 'nothing else is accepted, and every refusal explains itself');

for (const [line, expected] of [
  ['http://h.example.test:8080/path', /host:port or scheme/],
  ['http://h.example.test:8080?x=1', /host:port or scheme/],
  ['h.example.test', /host:port or scheme/],
  ['h.example.test:8080/', /host:port or scheme/],
  ['user:pass@h.example.test:8080', /credentials need a scheme/],
  ['ftp://h.example.test:21', /unsupported proxy scheme: ftp/],
  ['http://', /needs a host/],
  ['h.example.test:0', /between 1 and 65535/],
  ['h.example.test:70000', /between 1 and 65535/],
  ['h.example.test:8080:90', /host:port or scheme|between 1 and 65535/],
  ['a b:80', /no spaces/]
]) {
  const reason = refusalOf(line);
  check(typeof reason === 'string' && expected.test(reason), `refused: ${line}`, String(reason));
}
check(refusalOf('') === 'a proxy is required', 'an empty line is refused');


// --------------------------------------------------------------------------- [3] the line and back
section(3, 'ONE formatter: a stored proxy writes the line the parser reads');

const stored = (overrides) => ({
  scheme: 'http',
  host: '10.0.0.1',
  port: 8080,
  username: '',
  password: '',
  ...overrides
});
check(toLine(stored({})) === '10.0.0.1:8080', 'a plain http proxy exports as host:port');
check(
  toLine(stored({ username: USER, password: SECRET })) === `http://${USER}:${SECRET}@10.0.0.1:8080`,
  'credentials force the full form, even on http'
);
check(
  toLine(stored({ scheme: 'socks5', port: 1080 })) === 'socks5://10.0.0.1:1080',
  'another scheme exports with its scheme'
);
const roundTripLine = toLine(stored({ scheme: 'socks5', username: 'u@x', password: 'p:y' }));
check(
  JSON.stringify(parseProxy(roundTripLine)) ===
    JSON.stringify({ scheme: 'socks5', host: '10.0.0.1', port: 8080, username: 'u@x', password: 'p:y' }),
  'every line this module writes is a line it parses back, credentials included',
  roundTripLine
);
check(toUrl(stored({ username: USER })) === 'http://10.0.0.1:8080', 'the DISPLAY address never carries a credential');

// --------------------------------------------------------------------------- [4] a TXT file
section(4, 'a TXT file: one proxy per line, blanks ignored, bad lines named by number');

const file = [
  '#1.1.1.1:80'.slice(1),
  '',
  '2.2.2.2:8080',
  '',
  'socks5://u:p@3.3.3.3:1080',
  '1.1.1.1:80',
  ''
].join('\r\n');
const parsed = parseImportFile(file);
check(parsed.ok === true, 'a file of three usable lines is accepted', parsed.message ?? '');
check(
  parsed.counts.lines === 4 && parsed.counts.valid === 3 && parsed.counts.blank === 3,
  'four non-blank lines, three proxies, three blanks',
  JSON.stringify(parsed.counts)
);
check(parsed.counts.duplicates === 1, 'the repeated line is reported as a duplicate');
check(
  parsed.duplicates[0].line === 6 && parsed.duplicates[0].firstLine === 1,
  'and it names both lines',
  JSON.stringify(parsed.duplicates[0])
);
check(
  parsed.entries.map((entry) => entry.line).join(',') === '1,3,5',
  'each entry keeps the line it came from',
  parsed.entries.map((entry) => entry.line).join(',')
);
check(
  parsed.entries[2].record.scheme === 'socks5' && parsed.entries[2].password === 'p',
  'scheme and credentials survive the import'
);
check(parseImportFile('\uFEFF1.1.1.1:80\n').counts.valid === 1, 'a byte-order mark is not part of the first proxy');

const withJunk = parseImportFile('1.1.1.1:80\nnot a proxy\n2.2.2.2:80\nftp://h:21\n');
check(withJunk.ok === false && withJunk.error === PROXY_ERRORS.invalid_file, 'any unusable line refuses the WHOLE file');
check(
  withJunk.invalid.map((entry) => entry.line).join(',') === '2,4',
  'both bad lines are reported, with their numbers',
  JSON.stringify(withJunk.invalid)
);
check(
  withJunk.invalid.every((entry) => (entry.problems ?? []).length > 0),
  'and each carries a reason'
);
check(/line 2/.test(withJunk.message ?? '') && /nothing has been written/.test(withJunk.message ?? ''), 'the message says which line and that nothing was written', withJunk.message);
check(withJunk.entries.length === 2, 'the report still describes the usable lines');

check(parseImportFile('').ok === false, 'an empty file is refused');
check(parseImportFile('\n\n \n').message === 'the file contains no proxies', 'a file of blank lines has no proxies');


// --------------------------------------------------------------------------- [5] import REPLACES
section(5, 'an import REPLACES the pool: removed, then stored in the file order');

const controller = createProxyController({});
check(controller.add({ url: '9.9.9.9:3128', label: 'old one' }).ok === true, 'one proxy is stored first');
controller.add({ url: 'http://u:p@8.8.8.8:8080', label: 'old two' });
check(controller.list().proxies.length === 2, 'the pool holds both');
controller.select(controller.list().proxies[0].id);
check(controller.list().selected !== null, 'and one is the default');

const replaced = controller.importApply('1.1.1.1:80\nsocks5://user:secret@2.2.2.2:1080\n');
check(replaced.ok === true && replaced.replaced === true, 'the import applies as a replacement', JSON.stringify(replaced).slice(0, 160));
check(replaced.removed === 2 && replaced.imported === 2, 'two removed, two imported', JSON.stringify({ removed: replaced.removed, imported: replaced.imported }));
const after = controller.list();
check(after.proxies.length === 2, 'the pool holds exactly the file');
check(
  after.proxies.map((row) => row.line).join(' | ') === '1.1.1.1:80 | socks5://2.2.2.2:1080',
  'in the file order, with the credentials not shown',
  after.proxies.map((row) => row.line).join(' | ')
);
check(after.proxies.every((row) => row.source === 'import'), 'each entry is marked as an import');
check(after.selected === null, 'the selection is cleared, because it named a removed proxy');
check(
  controller.record(after.proxies[1].id).password === 'secret',
  'and the credential reached the STORE (internal record only)'
);
check(!('password' in after.proxies[1]), 'while the public shape never carries it');
check(after.proxies[1].hasPassword === true, 'it says a password is present instead');

const refused = controller.importApply('1.1.1.1:80\nbroken line\n');
check(refused.ok === false && refused.imported === 0 && refused.removed === 0, 'a file with a bad line writes nothing');
check(
  controller.list().proxies.map((row) => row.line).join(' | ') === '1.1.1.1:80 | socks5://2.2.2.2:1080',
  'and the pool is untouched',
  controller.list().proxies.map((row) => row.line).join(' | ')
);
check(refused.invalidEntries?.[0]?.line === 2, 'the refusal names the offending line');

// --------------------------------------------------------------------------- [6] export
section(6, 'the export is the file the import reads');

const exported = controller.exportText();
check(exported.filename === 'proxies.txt', 'the file is named .txt');
check(
  exported.text === '1.1.1.1:80\nsocks5://user:secret@2.2.2.2:1080\n',
  'one line per proxy, credentials included, in the stored order',
  JSON.stringify(exported.text)
);
check(exported.count === 2 && exported.withPassword === 1, 'the counts say how many and how many carry a password');
check(!exported.text.includes('label') && !exported.text.includes('enabled'), 'no labels, no metadata, only proxies');

const reimport = parseImportFile(exported.text);
check(reimport.ok === true && reimport.counts.valid === 2, 'the export re-imports as a valid file');
check(
  reimport.entries[0].record.host === '1.1.1.1' && reimport.entries[1].password === 'secret',
  'with the same addresses and the same credentials'
);

const emptyExport = buildExport({ records: [] });
check(emptyExport.text === '' && emptyExport.count === 0, 'an empty pool exports an empty file, not a stray newline');


// --------------------------------------------------------------------------- [7] no capacity, and no leaks
section(7, 'there is NO capacity ceiling, and a reason never quotes a credential');

// A file far larger than any previous cap is stored WHOLE: nothing is truncated, and nothing is refused for size.
const big = createProxyController({});
const BIG = 2000;
const huge = Array.from({ length: BIG }, (_, index) => `10.${Math.floor(index / 250)}.${index % 250}.9:80`).join('\n');
const bigApplied = big.importApply(huge);
check(bigApplied.ok === true, `a file of ${BIG} proxies is imported`, JSON.stringify(bigApplied.error ?? bigApplied.message));
check(bigApplied.imported === BIG, 'every line is stored — no truncation, no ceiling', String(bigApplied.imported));
check(big.list().proxies.length === BIG, 'and the pool holds all of them', String(big.list().proxies.length));
check(!('limit' in big.list()), 'the list document carries no limit', JSON.stringify(Object.keys(big.list())));
check(!('capacity' in bigApplied), 'and the import answer carries no capacity', JSON.stringify(Object.keys(bigApplied)));
check(!('too_large' in PROXY_ERRORS), 'the "too large" refusal code is gone with the ceiling', JSON.stringify(Object.keys(PROXY_ERRORS)));
big.removeAll();

const leaky = parseImportFile(`http://${USER}:${LEAK}@h.example.test:8080\nhttp://${USER}:${LEAK}@h.example.test:0\n`);
check(leaky.counts.valid === 1 && leaky.counts.invalid === 1, 'the good line survives, the bad one is reported');
check(!reasonsOf(leaky).join(' | ').includes(LEAK), 'no reason contains the password', reasonsOf(leaky).join(' | '));
check(leaky.invalid[0].text.includes('***@'), 'the quoted line is MASKED', leaky.invalid[0].text);

const previewController = createProxyController({});
previewController.removeAll();
previewController.add({ url: `http://${USER}:${LEAK}@p.example.test:8080` });
const previewJson = JSON.stringify(previewController.importPreview(`http://${USER}:${LEAK}@q.example.test:8080\n`));
check(!previewJson.includes(LEAK), 'a preview never carries the password');
check(/"hasPassword":true/.test(previewJson), 'it says a password is present instead');
check(
  previewController.importPreview('1.1.1.1:80\n').replacement.stored === previewController.list().proxies.length,
  'the preview states how many stored proxies it would replace'
);
check(maskLine(`http://${USER}:${SECRET}@h:80`) === 'http://***@h:80', 'the mask helper is the one the report uses');

// --------------------------------------------------------------------------- [8] Test Proxy is gone
section(8, 'TEST PROXY IS REMOVED: no probe, no test action, no availability state');

check(!('AVAILABILITY' in module_), 'the availability vocabulary no longer exists');
check(!('availabilityOf' in module_) && !('publicTest' in module_), 'nor its helpers');
check(typeof module_.parseProxy === 'function', 'the ONE parser is what the module exports');

const shape = publicConfig({ ...stored({ username: USER }), id: 'PRX-X', enabled: true }, true);
check(!('status' in shape) && !('test' in shape), 'the public proxy shape carries no availability or test', JSON.stringify(Object.keys(shape)));
check(shape.line === '10.0.0.1:8080' && shape.url === 'http://10.0.0.1:8080', 'it carries the display address and the credential-free line');

const surface = createProxyController({});
check(!('test' in surface) && !('testAll' in surface) && !('probe' in surface), 'the controller exposes no test action', Object.keys(surface).filter((key) => /test|probe/i.test(key)).join(','));
check(!('exportDocument' in surface), 'and no export document any more (the export is TXT)');
const mine = surface.add({ url: '7.7.7.7:80' }).proxy;
surface.select(mine.id);
check(surface.requirement().ready === true, 'a stored, enabled proxy is ready for a run');

surface.update(mine.id, { enabled: false });
check(
  surface.requirement().ready === false && surface.requirement().reason === PROXY_ERRORS.unavailable,
  'a DISABLED one is not'
);

const added = surface.add({ url: `http://${USER}:${SECRET}@6.6.6.6:3128` });
check(!('test' in added) && !('status' in added.proxy), 'adding a proxy reports no test result', JSON.stringify(Object.keys(added)));
check(added.proxy.hasPassword === true, 'only that a credential is stored');

const rows = surface.list().proxies;
check(rows.some((row) => row.id === mine.id && row.enabled === false), 'the disabled one stays disabled in the pool');
check(rows.some((row) => row.id === added.proxy.id && row.hasPassword === true), 'and the credentialed one is in the pool');
check(validateConfig('3.3.3.3:80').record.scheme === 'http', 'the validating helper takes a line too');

console.log(`\n${pass} passed, ${fail} failed`);
db.close();
process.exit(fail === 0 ? 0 : 1);
