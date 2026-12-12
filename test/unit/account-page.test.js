/**
 * Unit test: THE ACCOUNT PAGE, as source contracts (no browser).
 *
 * It pins the refactor's shape so a reviewer does not have to trust it: exactly TWO top-level tabs named
 * Status and OAuth, Status first, the section titles that moved INTO those two, the new OAuth/audience
 * endpoints the page talks to, and that no stored secret is ever rendered. The real behaviour (the DOM the
 * page produces) is exercised in `test/integration/cpanel-shell.test.js` against real Chrome.
 *
 * Run with: node test/unit/account-page.test.js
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
const root = join(here, '..', '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
/** A module's CODE, without its prose — the comments deliberately name what the page says. */
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

const page = codeOf(read('public/js/pages/account.js'));
const server = read('src/server.js');

// ------------------------------------------------------------------ [1] two tabs, and only two
section(1, 'the Account page has exactly two top-level tabs: Status and OAuth');

check(/import\s*\{[^}]*createTabs[^}]*\}\s*from\s*'\.\.\/components\/tabs\.js'/.test(page), 'it uses the shared tab component');
check(/createTabs\(/.test(page), 'and builds its tabs with it');

const tabsBlock = page.slice(page.indexOf('const TABS'), page.indexOf('];', page.indexOf('const TABS')));
const ids = [...tabsBlock.matchAll(/id:\s*'([^']+)'/g)].map((match) => match[1]);
const titles = [...tabsBlock.matchAll(/title:\s*'([^']+)'/g)].map((match) => match[1]);
check(ids.length === 2 && ids.join(',') === 'status,oauth', 'there are exactly two tabs: status and oauth', ids.join(','));
check(titles.join(',') === 'Status,OAuth', 'named Status and OAuth', titles.join(','));
check(/initial:\s*'status'/.test(page), 'Status opens by default');

// ------------------------------------------------------------------ [2] what the tabs own
section(2, 'the section titles live inside the two tabs, and Agency is no longer a top-level section');

check(/title:\s*'Authentication'/.test(page), 'Authentication is present');
check(/title:\s*'Account Status'/.test(page), 'Account Status is present');
check(/title:\s*'Gmail Connections'/.test(page) === false, 'the Gmail Connections panel is GONE (a mailbox is connected on Profiles)');
check(/title:\s*'OAuth Configuration'/.test(page), 'OAuth Configuration is present');
check(/title:\s*'Audience Management'/.test(page), 'Audience Management is present');
check(/title:\s*'Google Account'/.test(page), 'the Google Account session panel is present');
check(!/unavailableState\(/.test(page) && !/The account is unavailable/.test(page), 'and the "account unavailable" screen is gone');
check(!/title:\s*'Agency'/.test(page), 'and the old top-level Agency panel is gone', 'a `title: \'Agency\'` panel is still built');
// `title: 'Status'` appears exactly ONCE — and it is the TAB descriptor, not a panel. A second occurrence
// would mean a Status panel was rebuilt inside the tab.
const statusTitles = (page.match(/title:\s*'Status'/g) ?? []).length;
check(statusTitles === 1, 'and "Status" exists only as the tab, never as a rebuilt panel', `found ${statusTitles}`);

// ------------------------------------------------------------------ [3] the endpoints the page uses
section(3, 'the page talks to the existing OAuth routes and the new audience/setup routes');

for (const path of [
  '/api/agency/oauth',
  '/api/agency/oauth/configure',
  '/api/agency/oauth/configure/status',
  '/api/agency/oauth/audience',
  '/api/agency/oauth/audience/add',
  '/api/agency/oauth/audience/remove',
  '/api/agency/oauth/activity',
  '/api/agency/oauth/session',
  '/api/agency/oauth/session/connect',
  '/api/agency/oauth/session/verify',
  '/api/agency/oauth/session/disconnect'
]) {
  check(page.includes(path), `the page uses ${path}`);
}

// ------------------------------------------------------------------ [4] no secret is rendered
section(4, 'no stored secret is ever rendered');

check(page.includes('Stored on this machine') && page.includes('Not stored'), 'the client secret is shown only as stored / not stored');
check(!/agency\?\.clientSecret|agency\.clientSecret/.test(page), 'the stored secret value is never read for display');

// ------------------------------------------------------------------ [5] the server registers the routes
section(5, 'the server registers the new routes');

for (const route of [
  "'/api/agency/oauth/configure'",
  "'/api/agency/oauth/configure/status'",
  "'/api/agency/oauth/audience'",
  "'/api/agency/oauth/audience/add'",
  "'/api/agency/oauth/audience/remove'",
  "'/api/agency/oauth/activity'",
  "'/api/agency/oauth/session'",
  "'/api/agency/oauth/session/connect'",
  "'/api/agency/oauth/session/verify'",
  "'/api/agency/oauth/session/disconnect'"
]) {
  check(server.includes(route), `src/server.js registers ${route}`);
}

// ------------------------------------------------------------------ [6] the browser-session UI
section(6, 'the OAuth tab shows the browser session and the one action each state allows');

check(page.includes('Connect Google Account'), 'a Connect action exists');
check(page.includes('Reconnect Google Account'), 'a Reconnect action exists for an expired session');
check(page.includes("I've signed in"), 'a "check again" action exists while waiting for sign-in');
check(page.includes('Sign out and forget'), 'and the full sign-out is offered');
check(page.includes('never sees your password'), 'and the page says IFY never sees the Google password');

// ------------------------------------------------------------------ [7] the composition
section(7, 'the page is a dossier: a chain, ledger rows, a roster of shared rows, one measured band');

// SHARED COMPONENTS ONLY. Every visible control comes from the panel's own vocabulary — a raw `<button
// class="btn…">` written by the page is exactly the drift this section exists to prevent.
check(page.includes("from '../components/select-row.js'"), 'the roster rows come from the shared select row');
check(page.includes("from '../core/motion.js'"), 'and the page uses the shared motion utilities');
check(page.includes("from '../components/dropdown.js'"), 'the activity filter is the shared dropdown');
check(page.includes("from '../components/states.js'"), 'loading and empty states are the shared ones');
check(!/el\(\s*'button'/.test(page), 'the page builds no raw button of its own');
check(!/class:\s*'btn/.test(page), 'and never names a button class itself', 'a `btn` class is written in the page');
check(!/checkbox/.test(page), 'no checkbox is built here: the control belongs to the shared row');

// THE COMPOSITION.
check(/class: 'dossier'/.test(page), 'the Status tab is a dossier: the chain beside the record');
check(/class: 'chain'/.test(page), 'the authorization chain is an ordered list of hops');
check(/['"]aria-label['"]: 'Authorization chain'/.test(page), 'labelled for a screen reader');
check(/class: 'ledger'/.test(page), 'the facts are ledger rows');
check(/class: .capacity\$?\{?/.test(page), 'the audience states its capacity as one band');
check(/class: 'roster'/.test(page), 'the accounts are a roster');
check(/selectRow\(/.test(page), 'built from the shared select row');
check(/emptyState\(/.test(page), 'an empty audience explains what to do next');
check(/createDropdown\(/.test(page), 'the activity log is filtered with the shared dropdown');
check(!/metricRow\(/.test(page), 'and the three oversized metric tiles are GONE');
check(/enter\(/.test(page), 'the paint is staged with the shared entrance');
check(/flash\(/.test(page), 'and an operation result is marked with the shared flash');

// THE FACTS ARE THE SERVER'S: every field rendered is one the account document publishes.
for (const field of ['keyStatus', 'profileId', 'clientId', 'registered', 'lastCheckedAt', 'keyExpires', 'profileStatus', 'ownerStatus']) {
  check(page.includes(field), `the page renders ${field} from the account document`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
