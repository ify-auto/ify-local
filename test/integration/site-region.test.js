/**
 * LIVE, OPT-IN: the real portal must accept this browser as a MOROCCAN one.
 *
 * The site answers "We're unable to initialize the application for your region" when the browser presents
 * the wrong region, and that is what this suite exists to catch — against the real site, with the real
 * launch options, not a fixture that pretends to check.
 *
 * IT IS OPT-IN (`IFY_LIVE_SITE=1`) for two reasons: it drives a third-party production site, and that site
 * sits behind a CDN that starts answering 403 "Request blocked" when one address asks too often. A blocked
 * request is reported as SKIPPED with the reason, never as a pass — an untested claim must not look tested.
 *
 * Run with:  IFY_LIVE_SITE=1 node test/integration/site-region.test.js
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SKIP = 78;
const TARGET = process.env.IFY_LIVE_SITE_URL || 'https://www.blsspainmorocco.net/';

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

if (process.env.IFY_LIVE_SITE !== '1') {
  console.log('  SKIP  set IFY_LIVE_SITE=1 to run this suite against the real portal');
  process.exit(SKIP);
}

const { createBrowserManager } = await import('../../src/browser/manager.js');

const scratch = mkdtempSync(join(tmpdir(), 'ify-site-region-'));
const manager = createBrowserManager({ root: join(scratch, 'profiles'), log: { info() {}, warn() {}, problem() {} } });

try {
  section(1, 'the browser presents Morocco on every signal the page can read');
  const opened = await manager.open({ sessionId: 'SESSION-REGION01', headless: true, token: null });
  if (opened.ok !== true) {
    bad('the browser launched', JSON.stringify(opened));
    throw new Error('launch failed');
  }
  ok('the browser launched with the client’s own launch options');

  const page = opened.context.pages()[0] ?? (await opened.context.newPage());

  section(2, 'the portal opens the MOROCCO application, and not the region refusal');
  let status = null;
  try {
    const response = await page.goto(TARGET, { waitUntil: 'domcontentloaded', timeout: 60000 });
    status = response ? response.status() : null;
  } catch (error) {
    bad('the portal answered', String(error?.message ?? error).slice(0, 160));
  }

  // A CDN block is NOT the region refusal, and it is not a pass either: it is an untested claim.
  if (status === 403 || status === 429) {
    const text = await page.evaluate(() => (document.body?.innerText ?? '').slice(0, 300)).catch(() => '');
    console.log(`  SKIP  the site’s CDN blocked this address (HTTP ${status}); ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
    process.exitCode = SKIP;
  } else {
    equal(status, 200, 'the portal answers 200', String(status));
    // The application's own region page, and the site's own Morocco landing page.
    await new Promise((resolve) => setTimeout(resolve, 6000));
    const report = await page.evaluate(() => {
      const text = (document.body?.innerText ?? '').replace(/\s+/g, ' ');
      return {
        url: location.href,
        title: document.title,
        text: text.slice(0, 1200),
        refused: /unable to initialize the application for your region/i.test(text),
        blocked: /unusual activity detected|BLS-SEC-\d+/i.test(text),
        language: navigator.language,
        languages: navigator.languages.join(','),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
      };
    });

    if (report.blocked === true) {
      // The portal's FRAUD check, not its region gate: it is the other failure a real run meets, and it must
      // be reported as what it is rather than mistaken for a pass of the region claim.
      console.log(`  SKIP  the portal refused this address as automated (unusual activity); region not exercised`);
      process.exitCode = SKIP;
    } else {
      equal(report.refused, false, 'the "unable to initialize the application for your region" refusal is ABSENT');
      equal(report.timeZone, 'Africa/Casablanca', 'the page’s clock is Casablanca’s', report.timeZone);
      equal(report.language, 'en-MA', 'and its locale names Morocco', report.language);
      equal(report.languages, 'en-MA,en', 'announced as a preference list, the way a browser does', report.languages);
      check(/\/MAR\//.test(report.url), 'the site routed to its MOROCCO application', report.url);
      check(
        /morocco/i.test(report.title) || /morocco/i.test(report.text),
        'and the page is the Morocco one',
        `${report.title} :: ${report.text.slice(0, 120)}`
      );
    }
  }

  section(3, 'the browser closes cleanly');
  await manager.closeAll({ reason: 'test' });
  check(manager.isRunning('SESSION-REGION01') === false, 'every browser was closed');
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite crashed: ${error?.message ?? error}`);
} finally {
  try {
    await manager.closeAll({ reason: 'test' });
  } catch {
    // Already closed.
  }
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows may still hold the profile directory.
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (process.exitCode !== SKIP) process.exitCode = fail === 0 ? 0 : 1;
}
