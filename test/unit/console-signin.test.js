/**
 * Unit test: THE TWO-PHASE GOOGLE CONSOLE BROWSER — sign in WITHOUT Playwright, operate WITH it.
 *
 * Google's sign-in refuses a software-controlled browser ("Couldn't sign you in. This browser or app may
 * not be secure"), so the window the operator signs in must be a PLAIN Chrome (`spawn`), and only the
 * operations phase (after the session exists) may be Playwright. These tests pin exactly that split: the
 * sign-in command carries NO automation/debugging switch, the operations launch keeps the automation flag
 * removed and `AutomationControlled` off, and the two phases never hold the profile at once.
 *
 * No browser is launched here: the sign-in spawner, the Playwright launcher and the killer are all fakes.
 *
 * Run with: node test/unit/console-signin.test.js
 */

import {
  CONSOLE_BROWSER_ERRORS,
  consoleChromePath,
  consoleLaunchOptions,
  consoleSignInArgs,
  createConsoleBrowserManager
} from '../../src/gmail/console-browser.js';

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

const quiet = { info() {}, warn() {}, problem() {} };
const PROFILE = 'C:/ify/google-console/profile';

// ------------------------------------------------------------------ [1] the sign-in command
section(1, 'the sign-in window is a PLAIN Chrome — no automation, no debugging switch');

const args = consoleSignInArgs({ profileDir: PROFILE, url: 'https://console.cloud.google.com/' });
check(args[0] === `--user-data-dir=${PROFILE}`, 'it uses the dedicated profile', args[0]);
check(args.includes('https://console.cloud.google.com/'), 'and opens the console');
check(!args.some((arg) => /--enable-automation/.test(arg)), 'with NO --enable-automation');
check(!args.some((arg) => /--remote-debugging/.test(arg)), 'NO --remote-debugging-port / -pipe (this is what Google reads)');
check(!args.some((arg) => /--disable-blink-features/.test(arg)), 'and none of the automation-defeating switches (a plain browser needs none)');

// ------------------------------------------------------------------ [2] the operations launch
section(2, 'the operations window keeps the automation flag off and AutomationControlled disabled');

const options = consoleLaunchOptions();
check(options.headless === true, 'the OPERATIONS window is HEADLESS — the operator only ever sees the sign-in window');
check(options.args.includes('--window-size=1280,900'), 'sized like a real window');
check(options.channel === 'chrome', 'on the installed Google Chrome');
check(options.ignoreDefaultArgs.includes('--enable-automation'), '--enable-automation is ignored');
check(options.ignoreDefaultArgs.includes('--no-sandbox'), '--no-sandbox is ignored (the sandbox stays on)');
check(options.args.includes('--disable-blink-features=AutomationControlled'), 'and navigator.webdriver is cleared in the engine');
check(consoleLaunchOptions({ headless: false }).headless === false, 'and it CAN be headed when asked (the sign-in path never uses it)');
const withBinary = consoleLaunchOptions({ executablePath: 'C:/chrome.exe' });
check(withBinary.executablePath === 'C:/chrome.exe' && withBinary.channel === undefined, 'an explicit binary replaces channel');

// ------------------------------------------------------------------ [3] the sign-in binary lookup
section(3, 'the sign-in binary is located where Chrome installs itself');

const existing = new Set(['C:/real/chrome.exe']);
check(consoleChromePath({ executable: 'C:/real/chrome.exe', exists: (p) => existing.has(p) }) === 'C:/real/chrome.exe', 'an explicit, present binary wins');
check(consoleChromePath({ executable: 'C:/missing/chrome.exe', exists: () => false }) === null, 'an explicit MISSING binary is null (never a guess)');
const win = consoleChromePath({
  platform: 'win32',
  env: { ProgramFiles: 'C:/PF', 'ProgramFiles(x86)': 'C:/PF86', LOCALAPPDATA: 'C:/LA' },
  exists: (p) => p === 'C:/PF86\\Google\\Chrome\\Application\\chrome.exe'
});
check(win === 'C:/PF86\\Google\\Chrome\\Application\\chrome.exe', 'the standard Windows locations are searched', String(win));

/** A fake Playwright context. */
const fakeContext = () => ({ pages: () => [], newPage: async () => ({}), close: async () => {}, once() {} });

/** A fake spawned child (a plain Chrome process). */
function fakeChild(pid = 4242) {
  const handlers = {};
  return {
    pid,
    once: (event, fn) => {
      handlers[event] = fn;
    },
    on: (event, fn) => {
      handlers[event] = fn;
    },
    exit: () => handlers.exit && handlers.exit({})
  };
}

// ------------------------------------------------------------------ [4] one owner of the profile
section(4, 'the sign-in window and the Playwright context NEVER hold the profile at once');

const launched = [];
const killed = [];
const playwrightLaunches = [];

const manager = createConsoleBrowserManager({
  profileDir: PROFILE,
  launcher: async () => {
    playwrightLaunches.push(1);
    return fakeContext();
  },
  chromeBinary: 'C:/fake/chrome.exe',
  signInLauncher: ({ executable, args }) => {
    const child = fakeChild();
    launched.push({ executable, args, child });
    return child;
  },
  killer: async (child) => {
    killed.push(child);
    return { ok: true };
  },
  log: quiet
});

check(manager.signInRunning() === false, 'no sign-in window initially');

const opened = await manager.signIn({ url: 'https://console.cloud.google.com/' });
check(opened.ok === true && opened.signIn === true, 'the plain sign-in window opens');
check(launched.length === 1 && launched[0].executable === 'C:/fake/chrome.exe', 'on the located Chrome binary');
check(launched[0].args[0] === `--user-data-dir=${PROFILE}`, 'with the dedicated profile');
check(manager.signInRunning() === true && manager.status().signInRunning === true, 'and it is reported as running');

const again = await manager.signIn({ url: 'https://console.cloud.google.com/' });
check(again.reused === true && launched.length === 1, 'a second request REUSES the one window (never two Chromes)');

const blocked = await manager.open();
check(blocked.ok === false && blocked.error === CONSOLE_BROWSER_ERRORS.profile_busy, 'Playwright REFUSES while the sign-in window holds the profile', JSON.stringify(blocked));
check(playwrightLaunches.length === 0, 'so no Playwright browser was started');

const closed = await manager.closeSignIn();
check(closed.ok === true && closed.closed === true, 'closing the sign-in window succeeds');
check(killed.length === 1, 'the process was ended');
check(manager.signInRunning() === false, 'and the profile is free');

const operations = await manager.open();
check(operations.ok === true && playwrightLaunches.length === 1, 'the operations phase then opens the SAME profile with Playwright');
await manager.close({ reason: 'test' });

// ------------------------------------------------------------------ [5] signIn closes Playwright first
section(5, 'signIn CLOSES a live Playwright context first (they never co-exist)');

let contextClosed = 0;
const coManager = createConsoleBrowserManager({
  profileDir: PROFILE,
  launcher: async () => {
    const context = fakeContext();
    context.close = async () => {
      contextClosed += 1;
    };
    return context;
  },
  chromeBinary: 'C:/fake/chrome.exe',
  signInLauncher: () => fakeChild(),
  killer: async () => ({ ok: true }),
  log: quiet
});
await coManager.open();
check(coManager.status().running === true, 'the operations window is open');
await coManager.signIn({ url: 'https://console.cloud.google.com/' });
check(contextClosed === 1, 'signIn closed the Playwright context first');
check(coManager.status().running === false && coManager.signInRunning() === true, 'and only the plain window remains');

// ------------------------------------------------------------------ [6] a closed window frees the profile
section(6, 'the operator closing the window frees the profile');

let windowChild = null;
const exitManager = createConsoleBrowserManager({
  profileDir: PROFILE,
  launcher: async () => fakeContext(),
  chromeBinary: 'C:/fake/chrome.exe',
  signInLauncher: () => {
    windowChild = fakeChild(9);
    return windowChild;
  },
  killer: async () => ({ ok: true }),
  log: quiet
});
await exitManager.signIn({});
check(exitManager.signInRunning() === true, 'open');
windowChild.exit();
check(exitManager.signInRunning() === false, 'an exit event frees the profile for the operations phase');

// ------------------------------------------------------------------ [7] the full sign-out ends both
section(7, 'reset (the full sign-out) ends the sign-in window too');

const resetKills = [];
const resetManager = createConsoleBrowserManager({
  profileDir: PROFILE,
  launcher: async () => fakeContext(),
  chromeBinary: 'C:/fake/chrome.exe',
  signInLauncher: () => fakeChild(7),
  killer: async (child) => {
    resetKills.push(child);
    return { ok: true };
  },
  log: quiet
});
await resetManager.signIn({});
check(resetManager.signInRunning() === true, 'a sign-in window is open');
await resetManager.reset({ reason: 'sign-out' });
check(resetKills.length === 1 && resetManager.signInRunning() === false, 'reset ends it as well as the profile');

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;