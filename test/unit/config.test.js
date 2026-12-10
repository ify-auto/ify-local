/**
 * Unit tests: local configuration.
 *
 * Covers the main-server URL resolution (one place, validated), the local settings, the proxy model
 * (validation, duplicate rule, availability, export/import), the proxy controller over SQLite, and the
 * client-data controller (declarations, read/write rules, validation, refusals).
 *
 * Run with: node test/unit/config.test.js
 */

import * as db from '../../src/sqlite/index.js';
import { DEFAULT_MAIN_URL, describeMainUrl, normalizeMainUrl, resolveMainUrl } from '../../src/config/main-server.js';
import * as settings from '../../src/config/settings.js';
import {
  buildExport,
  createProxyController,
  identityOf,
  parseImportFile,
  parseProxy,
  publicConfig,
  toLine,
  validateConfig
} from '../../src/proxy/index.js';
import { createDataController, parseDataPath, validateValues } from '../../src/data/index.js';

let pass = 0;
let fail = 0;
const ok = (label) => {
  pass += 1;
  console.log(`  PASS  ${label}`);
};
const bad = (label, detail = '') => {
  fail += 1;
  console.log(`  FAIL  ${label}${detail ? ` â€” ${detail}` : ''}`);
};
const check = (condition, label, detail = '') => (condition ? ok(label) : bad(label, detail));
const section = (n, title) => console.log(`\n[${n}] ${title}`);

/** A refusal helper: true when `fn` throws. */
function throws(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

/** The active-payload stub the data controller needs. */
function payloadsWith(manifest) {
  return {
    active: () =>
      manifest
        ? { ok: true, id: manifest.id, version: manifest.version, keyId: 'test-key', record: { manifest } }
        : { ok: false, error: 'no_payload', message: 'no verified payload is stored', blocked: 'no_payload' }
  };
}

const MANIFEST = {
  id: 'blsify',
  version: '1.2.6',
  engine: '1.0.0',
  schema: {
    variables: {
      account: {
        email: { type: 'string', required: true },
        password: { type: 'string', required: true },
        attempts: { type: 'number' }
      },
      visa: {
        phase: { type: 'string', required: true, enum: ['TYPE B1', 'TYPE C1'] },
        type: { type: 'string', required: true, enum: ['VISA-FAMILY', 'VISA-TOURIST'] }
      }
    },
    events: [{ type: 'event-health', name: 'EVNT-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}' }]
  },
  pages: []
};

try {
  db.open(':memory:');

  // ------------------------------------------------------------------ [1] the main-server URL
  section(1, 'the main-server URL, in one place');
  check(DEFAULT_MAIN_URL === 'http://127.0.0.1:3000', 'the shipped default is the documented local server');
  check(
    normalizeMainUrl('https://api.example.test/') === 'https://api.example.test',
    'a trailing slash is normalised away'
  );
  check(
    normalizeMainUrl('https://api.example.test/base//') === 'https://api.example.test/base',
    'a nested base keeps its path'
  );
  check(throws(() => normalizeMainUrl('ftp://example.test')), 'a non-http scheme is refused');
  check(throws(() => normalizeMainUrl('https://user:pass@example.test')), 'a credential in the URL is refused');
  check(throws(() => normalizeMainUrl('https://example.test/?a=1')), 'a query is refused');
  check(throws(() => normalizeMainUrl('not a url')), 'an unusable address is refused');

  check(resolveMainUrl({ env: {} }) === DEFAULT_MAIN_URL, 'with nothing configured the default is used');
  check(
    resolveMainUrl({ override: 'https://stored.example.test/', env: {} }) === 'https://stored.example.test',
    'a stored override is used and normalised'
  );
  check(
    resolveMainUrl({ override: 'https://stored.example.test', env: { MAIN_URL: 'https://env.example.test' } }) ===
      'https://env.example.test',
    'MAIN_URL wins over the stored override'
  );
  check(
    describeMainUrl({ env: { MAIN_URL: 'https://env.example.test' } }) === 'environment',
    'the source is reported'
  );
  check(
    describeMainUrl({ override: 'https://stored.example.test', env: {} }) === 'setting',
    'a stored override reports as a setting'
  );
  check(describeMainUrl({ env: {} }) === 'default', 'nothing configured reports as the default');

  // ------------------------------------------------------------------ [2] local settings
  section(2, 'the local settings');

  // THE MANIFEST DECIDES THE EXECUTION TARGET, so the settings must not offer one at all: a stored
  // `execution.targetUrl` is refused by name rather than ignored, because an ignored setting looks like a
  // setting and quietly does nothing.
  check(
    !Object.prototype.hasOwnProperty.call(settings.executionSettings(), 'targetUrl'),
    'the execution settings carry NO target'
  );
  check(settings.executionSettings().runOnNavigation === true, 'but they do carry the navigation policy');
  check(
    throws(() => settings.update({ execution: { targetUrl: 'https://example.test/app' } })),
    'a local navigation target is REFUSED, because the manifest declares it'
  );

  // NO DEFAULT PAYLOAD ID: nothing selected means nothing selected, and the payload layer reports that
  // instead of being handed a literal.
  check(settings.payloadId() === null, 'no payload id is selected by default', String(settings.payloadId()));
  check(settings.update({ selectedPayload: 'some-payload' }).selectedPayload === 'some-payload', 'a selected payload is stored');
  check(settings.payloadId() === 'some-payload', 'and it is what the payload layer is told');
  check(settings.update({ selectedPayload: null }).selectedPayload === null, 'and clearing it leaves nothing selected');
  check(settings.payloadId() === null, 'rather than falling back to a literal');

  check(throws(() => settings.update({ nothing: true })), 'an unknown setting is refused');
  check(
    settings.update({ mainUrl: 'https://api.example.test/' }).mainUrl.override === 'https://api.example.test',
    'a main URL override is stored normalised'
  );
  check(throws(() => settings.update({ mainUrl: 'ftp://x.test' })), 'an invalid main URL override is refused');
  check(settings.update({ mainUrl: null }).mainUrl.override === null, 'the override can be cleared');

  // THE REGION THE PORTAL EXPECTS, in the settings the browser is launched from.
  const region = settings.browserSettings();
  check(
    region.timezoneId === 'Africa/Casablanca',
    'the browser settings carry the Moroccan time zone',
    String(region.timezoneId)
  );
  check(region.locale === 'en-MA', 'and a locale that names Morocco', String(region.locale));
  check(
    `${region.geolocation.latitude},${region.geolocation.longitude}` === '33.5731,-7.5898',
    'and Casablanca’s coordinates',
    JSON.stringify(region.geolocation)
  );
  check(
    throws(() => settings.update({ browser: { geolocation: { latitude: 48.8566, longitude: 2.3522 } } })),
    'a coordinate outside Morocco is REFUSED, by name'
  );
  check(
    throws(() => settings.update({ browser: { geolocation: { latitude: 'north', longitude: 'west' } } })),
    'and so is a coordinate that is not numeric'
  );
  check(
    settings.update({ browser: { geolocation: { latitude: 31.6295, longitude: -7.9811 } } }).browser?.geolocation?.latitude ===
      31.6295,
    'a Moroccan coordinate is accepted'
  );
  settings.update({ browser: null });

  // ------------------------------------------------------------------ [3] the proxy model
  section(3, 'the proxy model: a line, in one of two forms');

  const parsed = parseProxy('socks5://user:pass@127.0.0.1:1080');
  check(
    parsed.scheme === 'socks5' &&
      parsed.host === '127.0.0.1' &&
      parsed.port === 1080 &&
      parsed.username === 'user',
    'scheme://user:pass@host:port parses with its scheme and credentials'
  );
  check(parseProxy('proxy.example.test:8080').scheme === 'http', 'host:port means http');
  check(throws(() => parseProxy('proxy.example.test')), 'a missing port is refused');
  check(throws(() => parseProxy('gopher://x.test:70')), 'an unsupported scheme is refused');
  check(throws(() => parseProxy('http://x.test:8080/a/path')), 'a path is refused, never repaired');
  check(throws(() => parseProxy('u:p@x.test:8080')), 'credentials without a scheme are refused');
  check(
    toLine({ scheme: 'http', host: 'x.test', port: 8080, username: '', password: '' }) === 'x.test:8080',
    'a plain proxy writes host:port'
  );

  const validated = validateConfig({
    scheme: 'http',
    host: 'proxy.example.test',
    port: 8080,
    username: 'u',
    password: 'p'
  });
  check(validated.password === 'p' && !('status' in validated.record), 'a manual record carries no availability state');
  check(publicConfig(validated.record, true).hasPassword === true, 'the public shape reports that a password exists');
  check(!('password' in publicConfig(validated.record, true)), 'the public shape never carries the password');
  check(!('test' in publicConfig(validated.record, true)), 'and never a test result');
  check(
    identityOf(validated.record) === 'http://proxy.example.test:8080#u',
    'the identity is scheme/host/port/username'
  );
  check(
    identityOf({ ...validated.record, password: 'different' }) === identityOf(validated.record),
    'the password is never part of the identity'
  );
  check(
    throws(() => validateConfig({ scheme: 'http', host: 'no dots', port: 8080 })),
    'an unusable host is refused'
  );
  check(
    throws(() => validateConfig({ scheme: 'http', host: 'proxy.example.test', port: 70000 })),
    'a port out of range is refused'
  );

  const exported = buildExport({ records: [{ ...validated.record, password: 'p', id: 'P1', enabled: true }] });
  check(
    exported.text === 'http://u:p@proxy.example.test:8080\n' && exported.withPassword === 1,
    'the export is TXT: one line, credentials included',
    JSON.stringify(exported.text)
  );
  check(exported.filename === 'proxies.txt', 'and it is named as a .txt file');

  const parsedFile = parseImportFile(exported.text, { limit: 10 });
  check(parsedFile.ok === true && parsedFile.counts.valid === 1, 'an exported file re-imports');
  check(
    parseImportFile('not a proxy', { limit: 10 }).error === 'proxy_invalid_file',
    'an unusable line is a file-level error'
  );
  check(parseImportFile('', { limit: 10 }).ok === false, 'an empty file is refused');

  const mixed = 'a.example.test:1\n\na.example.test:1\nnope\n';
  const mixedParsed = parseImportFile(mixed, { limit: 10 });
  check(
    mixedParsed.counts.valid === 1 && mixedParsed.counts.duplicates === 1 && mixedParsed.counts.invalid === 1,
    'valid, duplicate and invalid lines are counted apart'
  );
  check(mixedParsed.ok === false, 'and one bad line refuses the whole file');

  // ------------------------------------------------------------------ [4] the proxy controller
  section(4, 'the proxy controller over SQLite (no test action)');

  const proxy = createProxyController();

  const added = await proxy.add({ url: 'http://proxy.example.test:8080', label: 'first' });
  check(added.ok === true && added.proxy.url === 'http://proxy.example.test:8080', 'a new proxy is stored');
  check(added.proxy.hasPassword === false && !('password' in added.proxy), 'the API shape never carries the password');
  check(!('test' in added.proxy) && !('status' in added.proxy), 'and carries no test result or availability');

  let duplicate = false;
  try {
    await proxy.add({ url: 'http://proxy.example.test:8080' });
  } catch (error) {
    duplicate = error.code === 'proxy_duplicate';
  }
  check(duplicate, 'a duplicate address is refused');

  const second = await proxy.add({ url: 'http://second.example.test:9090' });
  proxy.select(second.proxy.id);
  check(
    proxy.requirement().required === true && proxy.requirement().ready === true,
    'a stored, enabled selection is ready (there is no test to wait for)'
  );
  proxy.update(second.proxy.id, { enabled: false });
  check(proxy.requirement().ready === false, 'a DISABLED selection blocks a run');
  proxy.update(second.proxy.id, { enabled: true });
  proxy.select(null);
  check(proxy.requirement().required === false, 'no selection never blocks a run');

  check(proxy.select(added.proxy.id).selected === added.proxy.id, 'a selection is recorded');
  /**
   * THE POOL HAS NO "ROTATE THE DEFAULT" ANY MORE.
   *
   * That action (and its `/api/proxies/rotate` endpoint) is gone; a RUN's next egress is the proxy component's
   * decision, asked for through `nextFor` — which is what the payload's rotation uses, and what this checks instead.
   */
  check(!('rotate' in proxy), 'the page-level default rotation is gone from the controller');
  const next = proxy.nextFor('root', added.proxy.id, { exclude: [added.proxy.id] });
  check(next?.id === second.proxy.id, 'while the NEXT egress for a run still walks the pool', String(next?.id));
  check(proxy.list().selected === added.proxy.id, 'and asking it does not move the selection', String(proxy.list().selected));

  const removal = proxy.remove(second.proxy.id);
  check(
    removal.ok === true && proxy.list().selected === added.proxy.id,
    'removing one proxy leaves a selection that names another',
    String(proxy.list().selected)
  );

  // AND REMOVING THE SELECTED ONE CLEARS IT, because the selection names a record that is gone.
  const scratch = (await proxy.add({ url: 'http://scratch.example.test:1234' })).proxy;
  proxy.select(scratch.id);
  const cleared = proxy.remove(scratch.id);
  check(cleared.ok === true && proxy.list().selected === null, 'removing the SELECTED proxy clears the selection', String(proxy.list().selected));
  proxy.select(added.proxy.id);

  const connection = proxy.connection(added.proxy.id);
  check(
    connection.server === 'http://proxy.example.test:8080' && connection.bypass.includes('127.0.0.1'),
    'the connection points at the proxy and bypasses local addresses'
  );

  const importFile = 'http://third.example.test:3128\nhttp://proxy.example.test:8080\n';
  const preview = proxy.importPreview(importFile);
  check(
    preview.ok === true && preview.counts.valid === 2 && preview.replacement.stored === 1,
    'an import preview writes nothing and states what it would replace'
  );
  check(proxy.list().proxies.length === 1, 'the preview really wrote nothing');

  const applied = await proxy.importApply(importFile);
  check(
    applied.ok === true && applied.replaced === true && applied.removed === 1 && applied.imported === 2,
    'an import REPLACES the pool'
  );
  check(
    proxy.list().proxies.map((row) => row.line).join(' | ') ===
      'third.example.test:3128 | proxy.example.test:8080',
    'and the pool is the file, in its order (a plain http proxy is written host:port)',
    proxy.list().proxies.map((row) => row.line).join(' | ')
  );
  check((await proxy.importApply('not a proxy')).ok === false, 'a file with a bad line is refused as a whole');
  check(proxy.list().proxies.length === 2, 'a refused import writes nothing');

  // ------------------------------------------------------------------ [5] client data
  section(5, 'the declarations, the values and their validation');
  const data = createDataController({
    payloads: payloadsWith(MANIFEST),
    auth: { status: () => ({ state: 'signed_in', profileId: 'PROF-1' }) },
    sessions: {
      ownerFor: () => ({
        sessionId: 'SESS-AAAA-BBBB-CCCC-DDDD',
        executionId: 'EXEC-AAAA-BBBB-CCCC',
        profileId: 'PROF-1',
        url: 'https://site.test/app',
        tabId: 1,
        frameId: 0
      })
    }
  });

  check(parseDataPath('schema.variables.account.email').ok === true, 'a declared path parses');
  check(parseDataPath('schema..email').ok === false, 'an empty segment is refused');
  check(parseDataPath('__proto__.x').ok === false, 'a prototype name is refused');

  const emptySnapshot = data.snapshot();
  check(
    emptySnapshot.ok === true && emptySnapshot.declared.account.email.type === 'string',
    'the declarations are reported'
  );
  check(emptySnapshot.values === null, 'no stored values means values is null, not an empty pretence');
  check(emptySnapshot.validation.ok === false, 'the required fields are reported missing');

  check(
    (await data.set({ path: 'schema.variables.account.email', value: 'person@example.test' })).ok === true,
    'a declared value is stored'
  );
  check(
    (await data.set({ path: 'schema.variables.account.email', value: 25 })).error === 'data_invalid',
    'a value of the wrong declared type is refused, never coerced'
  );
  check(
    (await data.set({ path: 'schema.variables.visa.phase', value: 'TYPE Z9' })).error === 'data_invalid',
    'a value outside its enum is refused'
  );
  check(
    (await data.set({ path: 'schema.variables.account', value: {} })).error === 'invalid_manifest_path',
    'a group path has no value to write'
  );
  check(
    (await data.set({ path: 'schema.events', value: {} })).error === 'unsupported_data_path',
    'manifest metadata is not client data'
  );
  check(
    (await data.set({ path: 'schema.variables.visa.type', value: 'VISA-TOURIST' })).ok === true,
    'a group that declares a field named "type" is still walked'
  );

  const context = {
    tabId: 1,
    frameId: 0,
    url: 'https://site.test/app',
    executionId: 'EXEC-AAAA-BBBB-CCCC',
    payloadId: 'blsify',
    payloadVersion: '1.2.6'
  };
  const read = await data.get({ path: 'schema.variables.account.email', context });
  check(
    read.ok === true && read.value === 'person@example.test',
    'a declared value is readable through the facade path'
  );
  check(
    (await data.get({ path: 'schema.variables.account.phone', context })).error === 'invalid_manifest_path',
    'an undeclared path is refused'
  );
  check(
    (await data.get({ path: 'schema.variables.account.email', context: { ...context, executionId: 'EXEC-OTHER' } }))
      .error === 'unauthorized',
    'another execution cannot read through this frame'
  );
  // THE ADDRESS IS NOT AN IDENTITY: the request comes from the same running browser profile (its tab and
  // frame are this session's), so a document that navigated elsewhere inside that frame still reads.
  const otherDocument = await data.get({
    path: 'schema.variables.account.email',
    context: { ...context, url: 'https://other.test/app' }
  });
  check(
    otherDocument.ok === true && otherDocument.value === 'person@example.test',
    'a document on another address in the SAME frame may read (the profile is the boundary)',
    JSON.stringify(otherDocument).slice(0, 160)
  );
  check(
    (await data.get({ path: 'schema.variables.account.email', context: { ...context, payloadVersion: '9.9.9' } }))
      .error === 'unauthorized',
    'a claim about another payload version is refused'
  );

  check((await data.remove({ path: 'schema.variables.account.email' })).removed === true, 'a value can be removed');
  // A REMOVED VALUE IS AN UNPOPULATED DECLARATION AGAIN, and an unpopulated declaration is NOT an error: the
  // read answers with the empty value of its declared `type` (`''` for a string) and says so, so a payload's
  // `IFY.variables.get` always resolves with the shape it expects. `data_missing` is kept for the two cases
  // that have NO empty value — a `file` (a pointer to bytes that would not exist) and a path naming a GROUP
  // of declarations — and this is neither of them.
  const removed = await data.get({ path: 'schema.variables.account.email', context });
  check(
    removed.ok === true && removed.value === '' && removed.empty === true,
    'a removed value reads as the empty value of its declared type',
    JSON.stringify(removed).slice(0, 160)
  );
  check(
    (await data.remove({ path: 'schema.variables.account.email' })).removed === false,
    'removing a value that is not there is not an error'
  );

  const offline = createDataController({ payloads: payloadsWith(null) });
  check(offline.snapshot().error === 'payload_unavailable', 'with no active payload nothing is declared');
  check(
    validateValues({ a: { type: 'array', enum: ['x'] } }, { a: ['x', 'y'] }).ok === false,
    'an array enum checks its items'
  );
  check(
    validateValues({ a: { type: 'object', enum: ['k'] } }, { a: { other: 1 } }).ok === false,
    'an object enum checks its keys'
  );
} finally {
  db.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
