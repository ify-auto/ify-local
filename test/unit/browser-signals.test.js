/**
 * Unit tests: what the site answered, and what the client does with it.
 *
 * THE BUG THESE TESTS EXIST FOR. `goto()` resolves for a 403 exactly as it does for a 200, so before this
 * module the client could not tell "the page loaded" from "the portal refused this browser": a run settled
 * `completed` while the site was serving its security alert page, and the operator's next click reloaded the
 * app and deepened the block — which is how a working session stopped working "after some requests".
 *
 * Run with: node test/unit/browser-signals.test.js
 */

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

const {
  SITE_CODES,
  SITE_COOLDOWN_MS,
  CLEARANCE_COOKIES,
  NEVER_CLEARED_COOKIES,
  classifyDocument,
  cooldownFor,
  isSiteRefusal,
  isClearanceCookie,
  originOf
} = await import('../../src/browser/signals.js');
const { acceptLanguage, languageList, launchOptions } = await import('../../src/browser/chrome.js');

try {
  // ------------------------------------------------------------------ [1] the portal's own refusals
  section(1, 'the portal’s own refusals, in the words it used live');

  const region = classifyDocument({
    status: 200,
    text: "We're unable to initialize the application for your region",
    url: 'https://morocco.blsinternational.com/MAR/home/index'
  });
  check(region.blocked === true, 'the region refusal is a refusal, even on a 200');
  equal(region.code, SITE_CODES.region, 'and it is named as the region, not as a generic block');
  check(/region/.test(region.message), 'the message says what can be fixed', region.message);

  const fraud = classifyDocument({
    status: 403,
    text: 'BLS International Unusual activity detected - We noticed something unusual on your account. Status: Requires verification Reference: BLS-SEC-014',
    url: 'https://spainfraudcheck.blsinternational.com/BLS_Alert.html'
  });
  check(fraud.blocked === true, 'the fraud alert page is a refusal');
  equal(fraud.code, SITE_CODES.blocked, 'and it is named as a block');
  equal(fraud.recoverable, false, 'the portal’s own fraud page is NOT recoverable by dropping a cookie');
  check(/spainfraudcheck/.test(fraud.message), 'the message names where the browser ended up', fraud.message);
  check(
    classifyDocument({ status: 200, text: 'Reference: BLS-SEC-014', url: 'https://x.test/' }).blocked === true,
    'the security reference alone is recognised too'
  );

  // ------------------------------------------------------------------ [2] the CDN layer
  section(2, 'the CDN in front of it: blocked, challenged, and told apart from the above');

  const blocked = classifyDocument({
    status: 403,
    text: 'ERROR The request could not be satisfied. Request blocked.',
    url: 'https://x.test/'
  });
  check(blocked.blocked === true, 'a CDN block is a refusal');
  equal(blocked.code, SITE_CODES.blocked, 'named as a block');
  equal(blocked.recoverable, true, 'and it IS recoverable: the clearance cookie may be stale');

  equal(
    classifyDocument({ status: 503, text: 'Checking your browser before accessing x.test', url: 'https://x.test/' }).code,
    SITE_CODES.blocked,
    'a browser challenge is a block, not an outage'
  );
  check(
    classifyDocument({ status: 403, text: 'Attention Required! | Cloudflare', url: 'https://x.test/' }).blocked === true,
    'the Cloudflare attention page is a block'
  );
  check(
    classifyDocument({ status: 403, text: '', url: 'https://x.test/' }).blocked === true,
    'a bare 403 with no page of its own is still a block'
  );

  // ------------------------------------------------------------------ [3] rate limit and outage
  section(3, 'a rate limit and an outage ask for different things');

  const rate = classifyDocument({ status: 429, text: '', url: 'https://x.test/' });
  equal(rate.code, SITE_CODES.rate, 'HTTP 429 is a rate limit');
  equal(rate.recoverable, false, 'and it is not solved by a cookie');

  const outage = classifyDocument({ status: 502, text: 'Bad gateway', url: 'https://x.test/' });
  equal(outage.code, SITE_CODES.unavailable, 'a 5xx is an outage');
  equal(cooldownFor(outage.code), null, 'an outage carries NO cooldown: the site did not refuse the browser');
  check(isSiteRefusal(outage.code) === false, 'and it is not a refusal');

  // ------------------------------------------------------------------ [4] what must NOT be a block
  section(4, 'the false positives that would break a working session');

  for (const [label, input] of [
    ['a normal application page', { status: 200, text: 'Morocco BLS Spain Visa: book an appointment', url: 'https://x.test/' }],
    ['an empty shell an SPA fills in', { status: 200, text: '', url: 'https://x.test/' }],
    ['a 404, which the payload’s page rules decide', { status: 404, text: 'Not found', url: 'https://x.test/' }],
    ['a login form', { status: 200, text: 'Email address Password Log in', url: 'https://x.test/login' }]
  ]) {
    check(classifyDocument(input).blocked === false, `${label} is NOT a refusal`, JSON.stringify(input));
  }
  check(
    classifyDocument({ status: 200, text: 'System will block duplicate applications', url: 'https://x.test/' }).blocked === false,
    'the word "block" in ordinary copy does not make a block page'
  );

  // ------------------------------------------------------------------ [5] the cooldowns
  section(5, 'the cooldown a refusal carries');

  check(SITE_COOLDOWN_MS[SITE_CODES.blocked] >= 10 * 60 * 1000, 'a block holds the session for at least ten minutes');
  check(cooldownFor(SITE_CODES.rate) > 0, 'a rate limit holds it too');
  check(cooldownFor(SITE_CODES.region) > 0, 'and so does a region refusal');
  check(
    isSiteRefusal(SITE_CODES.blocked) && isSiteRefusal(SITE_CODES.region) && isSiteRefusal(SITE_CODES.rate),
    'all three are refusals'
  );
  check(isSiteRefusal('navigation_failed') === false, 'a navigation failure is not a site refusal');
  check(isClearanceCookie('cf_clearance'), 'the challenge artifact is the one a block may clear');
  check(
    isClearanceCookie('__cf_bm') === false,
    'while the bot-management cookie is not "clearance" at all — clearing it is what made a block return'
  );
  check(isClearanceCookie('sessionid') === false, 'a session cookie is not clearance');
  equal(originOf('https://x.test/a?b=1'), 'https://x.test', 'the origin is what recovery is keyed by');

  // WHAT A BLOCK MAY CLEAR, AND WHAT IT MUST NEVER CLEAR. `__cf_bm` is the CDN's record that this client
  // already behaved: deleting it makes the next request arrive as an unknown browser, which turns a short
  // rate-limit into a block that comes back every time the operator returns.
  check(
    CLEARANCE_COOKIES.includes('cf_clearance'),
    'a block clears the stale challenge artifact',
    JSON.stringify(CLEARANCE_COOKIES)
  );
  check(
    !CLEARANCE_COOKIES.includes('__cf_bm'),
    'and NEVER the bot-management cookie that records good behaviour',
    JSON.stringify(CLEARANCE_COOKIES)
  );
  check(
    NEVER_CLEARED_COOKIES.includes('__cf_bm') && !CLEARANCE_COOKIES.some((name) => NEVER_CLEARED_COOKIES.includes(name)),
    'the never-cleared list and the cleared list do not overlap',
    JSON.stringify({ CLEARANCE_COOKIES, NEVER_CLEARED_COOKIES })
  );

  // ------------------------------------------------------------------ [6] the language profile
  section(6, 'the language profile: a shape a real browser produces');

  equal(acceptLanguage('en-MA'), 'en-MA,en', 'en-MA is announced with its base language, as Chrome does');
  equal(languageList('en-MA').join('|'), 'en-MA|en', 'and navigator.languages has two entries');
  equal(acceptLanguage('en'), 'en', 'a base locale stays one entry');
  equal(acceptLanguage('fr-FR'), 'fr-FR,fr', 'another region follows the same rule');
  equal(acceptLanguage('not a locale'), 'en-MA,en', 'an unusable locale falls back to Morocco');

  const args = launchOptions({ settings: {} }).args;
  check(args.includes('--accept-lang=en-MA,en'), 'the launch passes the preference LIST, not a bare locale', args.join(' '));
  check(args.includes('--lang=en'), 'the UI language is the base language', args.join(' '));
  check(!args.some((arg) => arg === '--lang=en-MA'), 'and NOT the old --lang=en-MA');
  check(
    launchOptions({ settings: {} }).locale === undefined,
    'Playwright’s `locale` option is GONE: it sent a single-entry Accept-Language no browser sends'
  );
  check(
    launchOptions({ settings: { locale: 'fr-FR' } }).args.includes('--accept-lang=fr-FR,fr'),
    'an operator who asks for French gets French'
  );
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite crashed: ${error?.stack ?? error}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
