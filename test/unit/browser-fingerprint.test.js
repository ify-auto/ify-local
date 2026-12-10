/**
 * Unit tests: THE BROWSER'S OWN SHAPE — and the one thing this client must NOT do to it.
 *
 * THE BUG THIS SUITE PINS (measured with `tools/probe-guard.mjs`, one plain Chrome and one driven by this
 * client): the client used to answer `false` for `navigator.webdriver` and to rewrite `navigator.userAgent`
 * from a document-start script. The VALUES were what a person's browser reports, but the ACCESSORS were not:
 *
 *   Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver').get.toString()
 *     plain Chrome   "function () { [native code] }"
 *     this client    "get() { return false; }"        ← a spoof, and a guard reads exactly this
 *
 * So the value can be right and the fingerprint still be a confession. The corrections moved to the layer
 * that leaves no trace in JavaScript:
 *
 *   webdriver   `--disable-blink-features=AutomationControlled` (the ENGINE reports `false`, the accessor
 *               stays native)
 *   user agent  `Emulation.setUserAgentOverride` on the page's CDP session (`manager.js`)
 *
 * Run with: node test/unit/browser-fingerprint.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0;
let fail = 0;
const ok = (label) => {
  pass += 1;
  console.log(`  PASS  ${label}`);
};
const bad = (label, detail = '') => {
  fail += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
};
const check = (condition, label, detail = '') => (condition ? ok(label) : bad(label, detail));
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, '..', '..', 'src', 'browser', 'fingerprint.js'), 'utf8');
const managerSource = readFileSync(join(here, '..', '..', 'src', 'browser', 'manager.js'), 'utf8');
/** The module's CODE, without its prose: the comments name the old patch on purpose. */
const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

const fingerprint = await import('../../src/browser/fingerprint.js');
const { launchOptions } = await import('../../src/browser/chrome.js');

section(1, 'nothing is patched in the page — that was the fingerprint');
{
  equal(fingerprint.fingerprintScript, undefined, 'there is no page-patching script any more');
  check(!/Object\.defineProperty/.test(code), 'and the module defines no property on any page object');
  check(!/Navigator\b/.test(code), 'so no accessor of the platform is replaced by a JavaScript one');
  check(
    /native/i.test(source),
    'the module states why a non-native accessor is the tell, so nobody re-adds one by accident'
  );
}

section(2, 'the corrections live in the launch and in CDP, not in JavaScript');
{
  const options = launchOptions({});
  check(
    options.args.includes('--disable-blink-features=AutomationControlled'),
    'the launch turns the AutomationControlled blink feature OFF, so the engine reports webdriver:false',
    JSON.stringify(options.args)
  );
  equal(
    options.ignoreDefaultArgs.includes('--enable-automation'),
    true,
    'and the flag that announces automation is still removed'
  );
  check(
    launchOptions({ headless: true }).args.includes('--window-size=1280,900'),
    'a headless launch still asks for a real window'
  );
  check(
    /Emulation\.setUserAgentOverride/.test(managerSource),
    'the user agent is overridden by the BROWSER (`Emulation.setUserAgentOverride`), not by a getter'
  );
  check(!/content: fingerprintScript/.test(managerSource), 'and no fingerprint script is injected into any page');
}

section(3, 'the helpers read what the browser actually reports');
{
  const { agentForBuild, isHeadlessAgent, visibleAgent } = fingerprint;
  equal(isHeadlessAgent('Mozilla/5.0 … HeadlessChrome/158.0.0.0 Safari/537.36'), true, 'a headless agent is recognised');
  equal(isHeadlessAgent('Mozilla/5.0 … Chrome/158.0.0.0 Safari/537.36'), false, 'a windowed one is not');
  equal(isHeadlessAgent(null), false, 'and neither is nothing at all');
  equal(
    visibleAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) HeadlessChrome/158.0.0.0 Safari/537.36'),
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0 Safari/537.36',
    'the visible agent is the same browser, named the way a windowed one is'
  );
  equal(visibleAgent(''), '', 'and nothing stays nothing');
  // WHEN CHROME UPDATES, the remembered agent names the previous version; only that token moves, and the
  // build Chrome reports about itself is what moves it (`tools/probe-popup.mjs`, `manager.js`).
  equal(
    agentForBuild('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0 Safari/537.36', 'Chrome/160.0.0.0'),
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/160.0.0.0 Safari/537.36',
    'a learned agent is re-pointed at the build that answered, not rebuilt from a template'
  );
  equal(agentForBuild('an agent', null), null, 'and without a product there is nothing to re-point');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
