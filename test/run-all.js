/**
 * Runs every suite in its own process and reports the result.
 *
 * Each suite exits non-zero on a failure, so this file only has to sequence them and summarise. A
 * suite is listed here only if it really runs: nothing is "assumed" to pass.
 *
 *   node test/run-all.js              every suite
 *   node test/run-all.js unit         the unit suites only (no browser, no network)
 *   node test/run-all.js contract     the main-server contract + the extension bridge contract
 *   node test/run-all.js integration  the REAL Chrome cPanel suites + the two-codebase socket
 *
 * The integration suites need a Chrome installation. If Chrome is not found, they FAIL loudly instead
 * of being skipped silently — an untested area is reported, never hidden.
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** The suites, in the order they run. */
export const SUITES = Object.freeze([
  { name: 'unit/payload', file: 'unit/payload.test.js', group: 'unit' },
  { name: 'unit/payload-page', file: 'unit/payload-page.test.js', group: 'unit' },
  { name: 'unit/auth', file: 'unit/auth.test.js', group: 'unit' },
  { name: 'unit/auth-session', file: 'unit/auth-session.test.js', group: 'unit' },
  { name: 'unit/authorization', file: 'unit/authorization.test.js', group: 'unit' },
  { name: 'unit/frontend-auth', file: 'unit/frontend-auth.test.js', group: 'unit' },
  { name: 'unit/device-identity', file: 'unit/device-identity.test.js', group: 'unit' },
  { name: 'unit/config', file: 'unit/config.test.js', group: 'unit' },
  { name: 'unit/browser-launch', file: 'unit/browser-launch.test.js', group: 'unit' },
  { name: 'unit/browser-fingerprint', file: 'unit/browser-fingerprint.test.js', group: 'unit' },
  { name: 'unit/browser-signals', file: 'unit/browser-signals.test.js', group: 'unit' },
  { name: 'unit/session-cooldown', file: 'unit/session-cooldown.test.js', group: 'unit' },
  // THE PAYLOAD'S EGRESS: the next proxy is the component's choice, and a one-proxy client is refused.
  { name: 'unit/proxy-rotation', file: 'unit/proxy-rotation.test.js', group: 'unit' },
  { name: 'unit/session-rotation-card', file: 'unit/session-rotation-card.test.js', group: 'unit' },
  // THE SECTION'S MOTION: the shared entrance/stagger/flash/exit behaviour, without a browser.
  { name: 'unit/motion', file: 'unit/motion.test.js', group: 'unit' },
  // THE SESSION'S EGRESS RELAY: what makes a rotation a swap instead of a relaunch (CONNECT, SOCKS5, auth).
  { name: 'unit/browser-relay', file: 'unit/browser-relay.test.js', group: 'unit' },
  // THE PAYLOAD'S OWN BUTTONS: `actions / ui / render` and `actions / ui / trigger`.
  { name: 'unit/session-actions', file: 'unit/session-actions.test.js', group: 'unit' },
  // THE ORGANIZER: one main session routes its children (`actions / organizer / report | decision`).
  { name: 'unit/organizer-actions', file: 'unit/organizer-actions.test.js', group: 'unit' },
  // THE ORGANIZER'S TEAM: one shared workflow, many independently authenticated members, dynamic assignments.
  { name: 'unit/organizer-team', file: 'unit/organizer-team.test.js', group: 'unit' },
  { name: 'unit/organizer-coordinator', file: 'unit/organizer-coordinator.test.js', group: 'unit' },
  { name: 'unit/team-auth', file: 'unit/team-auth.test.js', group: 'unit' },
  // THE PASTED PROXY LIST: the accepted line, the refusals, and a replacement that never merges.
  { name: 'unit/proxy-paste', file: 'unit/proxy-paste.test.js', group: 'unit' },
  { name: 'unit/browser-injection', file: 'unit/browser-injection.test.js', group: 'unit' },
  { name: 'unit/browser-bridge', file: 'unit/browser-bridge.test.js', group: 'unit' },
  { name: 'unit/proxy-import', file: 'unit/proxy-import.test.js', group: 'unit' },
  { name: 'unit/proxy-ownership', file: 'unit/proxy-ownership.test.js', group: 'unit' },
  { name: 'unit/proxy-random', file: 'unit/proxy-random.test.js', group: 'unit' },
  { name: 'unit/session-lifecycle', file: 'unit/session-lifecycle.test.js', group: 'unit' },
  { name: 'unit/session-browser-options', file: 'unit/session-browser-options.test.js', group: 'unit' },
  // THE PARENT CONTAINERS: a batch creation, automatic proxy allocation, and the parent-wide controls.
  { name: 'unit/session-groups', file: 'unit/session-groups.test.js', group: 'unit' },
  // THE GROUP'S MEMORY OF ITS EGRESSES, AND THE COMPLETION RULE (one winner, siblings stopped).
  { name: 'unit/session-group-completion', file: 'unit/session-group-completion.test.js', group: 'unit' },
  // THE PARENT CARD'S `Open`: which child's browser is shown, and what showing it does (not) change.
  { name: 'unit/session-group-open', file: 'unit/session-group-open.test.js', group: 'unit' },
  { name: 'unit/session-group-progress', file: 'unit/session-group-progress.test.js', group: 'unit' },
  // A START RETRIES ON A PROXY FAILURE — and never on a refusal by the site.
  { name: 'unit/session-proxy-retry', file: 'unit/session-proxy-retry.test.js', group: 'unit' },
  { name: 'unit/session-egress-guard', file: 'unit/session-egress-guard.test.js', group: 'unit' },
  // THE cPanel'S CREATE DIALOG AND PARENT CARD, as source contracts (no Chrome).
  { name: 'unit/session-groups-page', file: 'unit/session-groups-page.test.js', group: 'unit' },
  { name: 'unit/mail-budget', file: 'unit/mail-budget.test.js', group: 'unit' },
  { name: 'unit/sessions-page', file: 'unit/sessions-page.test.js', group: 'unit' },
  // THE EMPTY STATE: decided by the WHOLE page (cards AND parents), re-asked on every content change.
  { name: 'unit/sessions-empty-state', file: 'unit/sessions-empty-state.test.js', group: 'unit' },
  // THE SESSION STATE LAYER: one authoritative copy, progress dedup, the start/stop lifecycle.
  { name: 'unit/session-state', file: 'unit/session-state.test.js', group: 'unit' },
  // INSTANT + SMOOTH UPDATES: the store notifies only real changes, and a card keeps its DOM.
  { name: 'unit/live-update', file: 'unit/live-update.test.js', group: 'unit' },
  { name: 'unit/session-progress', file: 'unit/session-progress.test.js', group: 'unit' },
  // THE APPOINTMENT PROXY: the egress that actually created the account's appointment, per account.
  { name: 'unit/session-appointment', file: 'unit/session-appointment.test.js', group: 'unit' },
  // THE SUCCESSFUL MEMBER SESSION: which child completed the application step, kept after the final target — and the
  // local-only Telegram alert that no longer waits for the remote main server.
  { name: 'unit/session-success', file: 'unit/session-success.test.js', group: 'unit' },

  { name: 'unit/progress-group', file: 'unit/progress-group.test.js', group: 'unit' },
  { name: 'unit/events-dispatch', file: 'unit/events-dispatch.test.js', group: 'unit' },
  { name: 'unit/card-shell', file: 'unit/card-shell.test.js', group: 'unit' },
  { name: 'unit/status-dialog', file: 'unit/status-dialog.test.js', group: 'unit' },
  { name: 'unit/session-profile-data', file: 'unit/session-profile-data.test.js', group: 'unit' },
  { name: 'unit/profiles', file: 'unit/profiles.test.js', group: 'unit' },
  { name: 'unit/enums', file: 'unit/enums.test.js', group: 'unit' },
  { name: 'unit/enum-variables', file: 'unit/enum-variables.test.js', group: 'unit' },
  { name: 'unit/enum-manifest', file: 'unit/enum-manifest.test.js', group: 'unit' },
  { name: 'unit/file-variables', file: 'unit/file-variables.test.js', group: 'unit' },
  { name: 'unit/variables-schema', file: 'unit/variables-schema.test.js', group: 'unit' },
  { name: 'unit/variable-shapes', file: 'unit/variable-shapes.test.js', group: 'unit' },
  // THE ONE NEW TYPE: `datetime`. The contract, the picker's behaviour, and the server round trip.
  { name: 'unit/datetime-values', file: 'unit/datetime-values.test.js', group: 'unit' },
  { name: 'unit/datetime-picker', file: 'unit/datetime-picker.test.js', group: 'unit' },
  { name: 'unit/datetime-variables', file: 'unit/datetime-variables.test.js', group: 'unit' },
  { name: 'unit/paging-dropdown', file: 'unit/dropdown.test.js', group: 'unit' },
  { name: 'unit/encoding', file: 'unit/encoding.test.js', group: 'unit' },
  { name: 'unit/gmail', file: 'unit/gmail.test.js', group: 'unit' },
  { name: 'unit/gmail-desktop', file: 'unit/gmail-desktop.test.js', group: 'unit' },
  // THE CONSENT SCREEN'S AUDIENCE: whole-list read-modify-write, de-dup, the cap, read-back verification.
  { name: 'unit/audience', file: 'unit/audience.test.js', group: 'unit' },
  // THE ONE-TIME SETUP: the four stages, resume without duplicate resources, and credential secrecy.
  { name: 'unit/oauth-setup', file: 'unit/oauth-setup.test.js', group: 'unit' },
  // THE ACCOUNT PAGE'S SHAPE: exactly two tabs (Status, OAuth), as a source contract.
  { name: 'unit/account-page', file: 'unit/account-page.test.js', group: 'unit' },
  // THE GOOGLE CONSOLE BROWSER SESSION: the state machine, with a fake browser (no Chrome).
  { name: 'unit/console-session', file: 'unit/console-session.test.js', group: 'unit' },
  // THE TWO-PHASE BROWSER: a PLAIN sign-in (no Playwright) then a Playwright operations phase.
  { name: 'unit/console-signin', file: 'unit/console-signin.test.js', group: 'unit' },
  // THE BROWSER CONSOLE TRANSPORT: the interface for setup/audience, and the real SAPISIDHASH mechanism.
  { name: 'unit/console-transport', file: 'unit/console-transport.test.js', group: 'unit' },
  { name: 'unit/mail', file: 'unit/mail.test.js', group: 'unit' },
  { name: 'unit/frontend', file: 'unit/frontend.test.js', group: 'unit' },
  { name: 'unit/security', file: 'unit/security.test.js', group: 'unit' },
  // THE RUNTIME'S OWN IDENTITY: `package.json`'s version (the manifest engine version), read not written.
  { name: 'unit/version', file: 'unit/version.test.js', group: 'unit' },
  { name: 'unit/upstream-socket', file: 'unit/upstream-socket.test.js', group: 'unit' },
  { name: 'unit/notifications', file: 'unit/notifications.test.js', group: 'unit' },
  // THE TELEGRAM CHANNEL: configuration, sealed token, manifest events, selection, dedup and retries.
  { name: 'unit/telegram', file: 'unit/telegram.test.js', group: 'unit' },
  // THE NOTIFICATIONS PAGE'S TWO TABS, and the shared pagination both of them use.
  { name: 'unit/telegram-page', file: 'unit/telegram-page.test.js', group: 'unit' },
  // FIRST-TIME SETUP: username, token proof, branding, private Start capture, final test, disconnect.
  { name: 'unit/telegram-onboarding', file: 'unit/telegram-onboarding.test.js', group: 'unit' },
  { name: 'unit/audio', file: 'unit/audio.test.js', group: 'unit' },
  { name: 'contract/main-server', file: 'contract/main-server.test.js', group: 'contract' },
  { name: 'contract/session-bridge', file: 'contract/session-bridge.test.js', group: 'contract' },
  // THE PAYLOAD'S EGRESS: `actions / proxy / rotation` picks the next proxy, then the session restarts.
  { name: 'integration/proxy-rotation', file: 'integration/proxy-rotation.test.js', group: 'integration' },
  // THE REAL TEAM: three children, the real server, the real browser, the real Organizer and scheduler.
  { name: 'integration/team-live', file: 'integration/team-live.test.js', group: 'integration' },
  // THE PAYLOAD'S OWN BUTTONS, END TO END: rendered by a real payload, clicked, delivered back to it.
  { name: 'integration/session-actions', file: 'integration/session-actions.test.js', group: 'integration' },
  { name: 'integration/browser-live', file: 'integration/browser-live.test.js', group: 'integration' },
  // THE BROWSERS A PARENT'S START ASKS FOR: two real Chrome contexts, launched together, one profile dir each.
  { name: 'integration/group-launch-live', file: 'integration/group-launch-live.test.js', group: 'integration' },
  // THE `Open` HANDOFF, IN REAL CHROME: headless → a window on the SAME profile, one process at a time.
  { name: 'integration/browser-reveal-live', file: 'integration/browser-reveal-live.test.js', group: 'integration' },
  { name: 'integration/cpanel-sessions', file: 'integration/cpanel-sessions.test.js', group: 'integration' },
  // THE GOOGLE CONSOLE BROWSER, IN REAL CHROME: launch, reuse, mutex, external closure, reset/sign-out.
  { name: 'integration/console-browser', file: 'integration/console-browser.test.js', group: 'integration' },
  { name: 'integration/sessions-browser-ui', file: 'integration/sessions-browser-ui.test.js', group: 'integration' },
  // THE APPOINTMENT-PROXY SECTION, IN REAL CHROME: masked value, account, attempt, copy and the in-place update.
  { name: 'integration/appointment-proxy-ui', file: 'integration/appointment-proxy-ui.test.js', group: 'integration' },

  { name: 'integration/profiles-page', file: 'integration/profiles-page.test.js', group: 'integration' },
  // THE `datetime` FIELD IN A REAL BROWSER: the picker a declaration produces, and what Update sends.
  { name: 'integration/datetime-field', file: 'integration/datetime-field.test.js', group: 'integration' },
  // THE EMPTY STATE, IN REAL CHROME: cards and parents both count, and the stream updates it live.
  { name: 'integration/sessions-empty-state', file: 'integration/sessions-empty-state.test.js', group: 'integration' },
  { name: 'integration/proxies-page', file: 'integration/proxies-page.test.js', group: 'integration' },
  { name: 'integration/card-shell', file: 'integration/card-shell.test.js', group: 'integration' },
  { name: 'integration/cpanel-shell', file: 'integration/cpanel-shell.test.js', group: 'integration' },
  { name: 'integration/notifications-page', file: 'integration/notifications-page.test.js', group: 'integration' },
  // THE TWO TABS, IN REAL CHROME: shared pagination on both, the Telegram configuration and its test.
  { name: 'integration/notifications-telegram', file: 'integration/notifications-telegram.test.js', group: 'integration' },
  // THE SEVEN-SCREEN WIZARD, IN REAL CHROME: BotFather, token, branding retry, Start, final test.
  { name: 'integration/telegram-onboarding', file: 'integration/telegram-onboarding.test.js', group: 'integration' },
  { name: 'integration/notifications-shell', file: 'integration/notifications-shell.test.js', group: 'integration' },
  { name: 'integration/authorization-loss', file: 'integration/authorization-loss.test.js', group: 'integration' },
  { name: 'integration/payload-page', file: 'integration/payload-page.test.js', group: 'integration' },
  { name: 'integration/upstream-socket', file: 'integration/upstream-socket.test.js', group: 'integration' },
  { name: 'integration/site-block', file: 'integration/site-block.test.js', group: 'integration' },
  // THE PAYLOAD'S FIRST REQUEST: claimed and named before the document exists.
  { name: 'integration/session-first-request', file: 'integration/session-first-request.test.js', group: 'integration' },
  // OPT-IN: drives the real portal (a third-party production site). Skipped unless IFY_LIVE_SITE=1.
  { name: 'integration/site-region', file: 'integration/site-region.test.js', group: 'integration' }
]);

const wanted = process.argv[2] ?? null;
const selected = wanted ? SUITES.filter((suite) => suite.group === wanted) : SUITES;

if (selected.length === 0) {
  console.error(`[ify-local] no suite matches "${wanted}" (unit, contract, integration)`);
  process.exit(2);
}

const results = [];

// Exit code 78 is "skipped" (`test/helpers/repo-roots.js` uses it, and the extension's live harness): a
// suite that cannot run here because the sibling checkout is absent says so, and it is NEVER counted as a
// pass — a green summary must not hide a test that never ran.
const SKIPPED_EXIT = 78;

for (const suite of selected) {
  console.log(`\n=== ${suite.name} ===============================================`);
  const started = Date.now();
  const run = spawnSync(process.execPath, [resolve(here, suite.file)], {
    stdio: 'inherit',
    cwd: resolve(here, '..')
  });
  const duration = Date.now() - started;
  const status = run.status === 0 ? 'PASS' : run.status === SKIPPED_EXIT ? 'SKIP' : 'FAIL';
  results.push({ name: suite.name, status, duration, code: run.status });
  if (run.error) {
    console.error(`[ify-local] ${suite.name} could not run: ${run.error.message}`);
  }
}

console.log('\n=== summary ===================================================');
for (const result of results) {
  console.log(`  ${result.status}  ${result.name.padEnd(28)} ${String(result.duration).padStart(6)} ms`);
}

const failed = results.filter((result) => result.status === 'FAIL');
const passed = results.filter((result) => result.status === 'PASS');
const skipped = results.filter((result) => result.status === 'SKIP');
console.log(
  `\n${passed.length}/${results.length} suites passed${skipped.length ? `, ${skipped.length} skipped (opt-in, or the environment it needs is absent)` : ''}`
);
process.exitCode = failed.length === 0 ? 0 : 1;



