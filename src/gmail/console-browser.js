/**
 * THE GOOGLE CONSOLE BROWSER — TWO PHASES, and the split is the whole point.
 *
 *   1. SIGN IN — a PLAIN Chrome process (`spawn`), with NO CDP, NO Playwright and NO automation switch.
 *      Google's sign-in refuses a software-controlled browser ("Couldn't sign you in. This browser or app
 *      may not be secure"), so the window the operator signs in MUST NOT be driven by anything. `signIn()`
 *      launches exactly the window a person launches: `--user-data-dir=<dedicated>` and the console URL.
 *
 *   2. OPERATE — a Playwright persistent context (`chromium.launchPersistentContext`) over the SAME
 *      profile, AFTER the sign-in. The session cookies are already in the profile, so no sign-in page
 *      appears and Google's check never runs; the Console and `clients6` endpoints accept the signed
 *      requests. This is where `run()` / `evaluateInPage` live.
 *
 * WHAT IT IS NOT. It is never the operator's own Chrome profile (automating a real profile is what
 * Chrome 136+ forbids over the default user-data-dir), and nothing is copied from it. It exposes NO cookie,
 * token, password or header to any caller: the only things a caller can read are the browser's RUNNING
 * state and the console PAGE, and every Google request is made by the page itself (see `./console.js`).
 *
 * ONE BROWSER, ONE OWNER. A profile directory can carry only ONE Chrome at a time, so the two phases are
 * mutually exclusive: `signIn()` refuses while a Playwright context is up and closes it, and `open()`
 * refuses while the sign-in window is up (`closeSignIn()` frees it). `run()` serialises every task against
 * the single context.
 *
 * LIFECYCLE. A browser that closes on its own (a crash, or the operator closing the window) is DETECTED
 * and reported: the next `open()` starts a fresh one on the same profile, so the persistent sign-in
 * survives. Closing never deletes the profile.
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';

import { resolveChromeExecutable } from '../browser/chrome.js';

/** The Playwright entry point, imported lazily so a machine with no browser still boots the server. */
let chromiumPromise = null;
function defaultLauncher(dir, options) {
  if (chromiumPromise === null) {
    chromiumPromise = import('playwright').then((module) => module.chromium);
  }
  return chromiumPromise.then((chromium) => chromium.launchPersistentContext(dir, options));
}

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** The browser states a caller may see. Never a credential. */
export const CONSOLE_BROWSER_ERRORS = Object.freeze({
  no_chrome: 'console_chrome_missing',
  launch_failed: 'console_browser_launch_failed',
  closed: 'console_browser_closed',
  profile_busy: 'console_profile_busy',
  signin_failed: 'console_signin_launch_failed'
});

/**
 * THE LAUNCH OPTIONS FOR THE OPERATIONS WINDOW (phase 2 — Playwright), which is HEADLESS.
 *
 * The operator never sees this browser: it exists only to run the API requests on the authenticated
 * origin. The HEADED window is phase 1 (`signIn()`), and only the operator drives it.
 *
 * Normal Chrome at a comfortable size, sandbox ON, the automation flag removed, and
 * `--disable-blink-features=AutomationControlled` so the engine reports `navigator.webdriver === false`
 * with a NATIVE accessor.
 */
export function consoleLaunchOptions({ headless = true, executablePath = null, viewport = { width: 1280, height: 900 } } = {}) {
  const headed = headless === false;
  const options = {
    headless: !headed,
    channel: 'chrome',
    chromiumSandbox: true,
    ignoreDefaultArgs: ['--enable-automation', '--no-sandbox'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      // A headless browser without a window is a 800x600 shape; give it the size a real window has.
      ...(headed ? [] : ['--window-size=1280,900'])
    ],
    viewport
  };
  if (executablePath) {
    // An explicit binary replaces `channel`: Playwright refuses both at once.
    delete options.channel;
    options.executablePath = executablePath;
  }
  return options;
}

/**
 * THE SIGN-IN COMMAND (phase 1) — a plain, user-owned Chrome, and NOTHING ELSE.
 *
 * It contains NO automation and NO debugging switch: no `--enable-automation`, no `--remote-debugging-*`,
 * no `--disable-blink-features`. That is what makes Google's sign-in accept it — the window is a normal
 * browser the operator drives, not a browser a program drives.
 */
export function consoleSignInArgs({ profileDir, url = null } = {}) {
  const args = [`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--new-window'];
  if (typeof url === 'string' && url) args.push(url);
  return args;
}

/**
 * The Chrome binary for the PLAIN launch. Playwright's `channel: 'chrome'` resolves a browser internally,
 * but a `spawn` needs a real path, so this looks where Chrome installs itself (an explicit path wins).
 */
export function consoleChromePath({ executable = null, platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const explicit = typeof executable === 'string' ? executable.trim() : '';
  if (explicit) return exists(explicit) ? explicit : null;
  const candidates =
    platform === 'win32'
      ? [
          `${env['ProgramFiles'] ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
          `${env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
          `${env['LOCALAPPDATA'] ?? ''}\\Google\\Chrome\\Application\\chrome.exe`
        ]
      : platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'];
  return candidates.filter(Boolean).find((path) => exists(path)) ?? null;
}

/** Spawns the plain Chrome. Overridable by a test. */
function defaultSignInLauncher({ executable, args }) {
  return spawn(executable, args, { stdio: 'ignore' });
}

/** Ends a process tree. Chrome on Windows is a tree, so `taskkill /T` takes it whole. */
function defaultKiller(child, platform = process.platform) {
  return new Promise((resolve) => {
    const pid = child && child.pid;
    if (!pid) return resolve({ ok: false });
    if (platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => resolve({ ok: true }));
      return;
    }
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    resolve({ ok: true });
  });
}

/**
 * Builds the console browser manager.
 *
 * @param {object} options
 * @param {string} options.profileDir - the ONE dedicated profile directory.
 * @param {(dir: string, options: object) => Promise<object>} [options.launcher] - the Playwright phase.
 * @param {(input: { executable: string, args: string[] }) => object} [options.signInLauncher] - the PLAIN
 *   phase (a `spawn`); injected by a test so no window opens.
 * @param {(child: object) => Promise<object>} [options.killer] - how the sign-in process is ended.
 * @param {string|null} [options.executable] - an explicit Chrome binary, else the standard locations.
 * @param {string|null} [options.chromeBinary] - a pre-resolved sign-in binary (a test seam).
 * @param {boolean} [options.headless] - the OPERATIONS window is headless (the sign-in window never is).
 * @param {object} [options.settings]
 * @param {object} [options.log]
 * @param {() => Date} [options.now]
 */
export function createConsoleBrowserManager({
  profileDir,
  launcher = defaultLauncher,
  signInLauncher = defaultSignInLauncher,
  killer = defaultKiller,
  executable = null,
  chromeBinary = null,
  headless = true,
  settings = {},
  log = { info() {}, warn() {}, problem() {} },
  now = () => new Date()
} = {}) {
  if (typeof profileDir !== 'string' || !profileDir) {
    throw new Error('the console browser manager needs a profile directory');
  }

  /** The single persistent context, or null. One profile directory, one context. */
  let context = null;
  let launchedAt = null;
  let openCount = 0;
  let closedReason = null;
  let lastError = null;
  /** Set while `close()` is the caller, so the 'close' event is not reported as a crash. */
  let expectedClose = false;
  /** The in-flight open, so two callers share ONE launch instead of racing two. */
  let opening = null;
  /** The PLAIN sign-in Chrome (phase 1), or null. Never a Playwright handle. */
  let signInProcess = null;
  let signInLaunchedAt = null;

  /**
   * ONE QUEUE FOR EVERYTHING. Open, close and run share a single chain, so a task can never execute
   * against a context that is being replaced, and two launches can never overlap.
   */
  let queue = Promise.resolve();
  const serialize = (work) => {
    const run = queue.then(work, work);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const alive = () => context !== null && closedReason === null;

  /** Watches for the context closing ON ITS OWN (a crash, or the operator closing the window). */
  function watch(next) {
    next.once?.('close', () => {
      if (expectedClose) return;
      closedReason = 'external';
      context = null;
      log.warn('console', { step: 'browser-closed-externally' });
    });
  }

  /**
   * PHASE 1 — opens the PLAIN sign-in window (no CDP, no Playwright, no automation switch).
   *
   * The profile can carry only one Chrome, so a live Playwright context is CLOSED first. The process is a
   * normal browser the operator signs in with; Google sees no software control and accepts it.
   */
  function signIn({ url = null } = {}) {
    return serialize(async () => {
      if (signInProcess) return { ok: true, reused: true, signIn: true, pid: signInProcess.pid ?? null };

      // FREE THE PROFILE: the Playwright context must not be running while a plain Chrome holds it.
      if (context) {
        expectedClose = true;
        const current = context;
        context = null;
        closedReason = null;
        try {
          await current.close?.();
        } catch (error) {
          lastError = String(error?.message ?? error).slice(0, 240);
        }
      }

      const binary = chromeBinary ?? consoleChromePath({ executable });
      if (!binary) {
        return refusal(
          CONSOLE_BROWSER_ERRORS.no_chrome,
          'Google Chrome could not be located for the sign-in window. Set CHROME_EXECUTABLE_PATH to its executable.'
        );
      }

      try {
        mkdirSync(profileDir, { recursive: true });
      } catch (error) {
        return refusal(CONSOLE_BROWSER_ERRORS.signin_failed, 'the console profile directory could not be created', {
          cause: String(error?.message ?? error).slice(0, 200)
        });
      }

      const args = consoleSignInArgs({ profileDir, url });
      let child = null;
      try {
        child = signInLauncher({ executable: binary, args, profileDir });
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 240);
        return refusal(CONSOLE_BROWSER_ERRORS.signin_failed, `the sign-in window could not start: ${lastError}`);
      }

      signInProcess = child;
      signInLaunchedAt = now().toISOString();
      child.once?.('exit', () => {
        // The operator closed the window: the profile is now free for the operations phase.
        if (signInProcess === child) {
          signInProcess = null;
          signInLaunchedAt = null;
          log.info('console', { step: 'signin-window-closed' });
        }
      });
      child.on?.('error', (error) => {
        lastError = String(error?.message ?? error).slice(0, 240);
        if (signInProcess === child) signInProcess = null;
        log.problem('console', { step: 'signin-window-error', message: lastError });
      });

      log.info('console', { step: 'signin-window-open', pid: child.pid ?? null });
      return { ok: true, reused: false, signIn: true, pid: child.pid ?? null };
    });
  }

  /** Ends the sign-in window (best effort) so the profile is free for the operations phase. */
  function closeSignIn() {
    return serialize(async () => {
      if (!signInProcess) return { ok: true, closed: false };
      const child = signInProcess;
      signInProcess = null;
      signInLaunchedAt = null;
      try {
        await killer(child);
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 240);
      }
      log.info('console', { step: 'signin-window-closed', reason: 'requested' });
      return { ok: true, closed: true };
    });
  }

  const signInRunning = () => signInProcess !== null;

  /** Launches (or reuses) the one browser. Never throws: a failure is a structured refusal. */
  async function launchOnce() {
    const made = resolveChromeExecutable({ executable: executable ?? undefined });
    if (made.ok !== true) {
      return refusal(CONSOLE_BROWSER_ERRORS.no_chrome, made.message ?? 'Google Chrome could not be found', {
        executablePath: made.executablePath ?? null
      });
    }

    try {
      mkdirSync(profileDir, { recursive: true });
    } catch (error) {
      return refusal(CONSOLE_BROWSER_ERRORS.launch_failed, 'the console profile directory could not be created', {
        cause: String(error?.message ?? error).slice(0, 200)
      });
    }

    closedReason = null;
    expectedClose = false;
    const options = consoleLaunchOptions({
      headless: headless !== false,
      executablePath: made.executablePath ?? null,
      viewport: settings.viewport
    });

    let launched = null;
    try {
      launched = await launcher(profileDir, options);
    } catch (error) {
      lastError = String(error?.message ?? error).slice(0, 240);
      log.problem('console', { step: 'browser-launch-failed', message: lastError });
      return refusal(CONSOLE_BROWSER_ERRORS.launch_failed, `Chrome could not start: ${lastError}`, {
        dir: profileDir
      });
    }

    context = launched;
    launchedAt = now().toISOString();
    openCount += 1;
    watch(launched);
    log.info('console', { step: 'browser-ready', launches: openCount, executable: made.source });
    return { ok: true, reused: false, context };
  }

  /**
   * Launch-or-reuse, WITHOUT the queue — the primitive `open()` and `run()` are both built on. Two
   * callers asking at once share ONE launch, which is the "no duplicate browser launches" rule made
   * structural.
   */
  async function ensureOpen() {
    if (alive()) return { ok: true, reused: true, context };
    // THE PROFILE HAS ONE OWNER: a plain sign-in window still holds it, so Playwright must not start.
    if (signInProcess) {
      return refusal(
        CONSOLE_BROWSER_ERRORS.profile_busy,
        'The Google sign-in window is still open. Finish signing in and close it, then continue.',
        { signIn: true }
      );
    }
    if (opening) return opening;
    opening = launchOnce().finally(() => {
      opening = null;
    });
    return opening;
  }

  /** The browser, on the serialised queue. */
  function open() {
    return serialize(ensureOpen);
  }

  /**
   * Runs ONE task against the single context, serialised with every other operation.
   *
   * This is what a caller uses for a whole Google operation (navigate + probe, or one in-page request):
   * the task receives the live context and nothing else — never a cookie, never a page handle that could
   * outlive the operation.
   */
  function run(task) {
    return serialize(async () => {
      const opened = await ensureOpen();
      if (opened.ok !== true) return opened;
      return task(opened.context);
    });
  }

  /** The console page — the first tab of the persistent context, or a fresh one. Never a credential. */
  async function page() {
    const opened = await open();
    if (opened.ok !== true) return opened;
    const context = opened.context;
    const pages = typeof context.pages === 'function' ? context.pages() : [];
    if (pages.length > 0) return { ok: true, page: pages[0] };
    const created = typeof context.newPage === 'function' ? await context.newPage() : null;
    return created ? { ok: true, page: created } : refusal(CONSOLE_BROWSER_ERRORS.closed, 'the console browser has no page');
  }

  /**
   * Closes the browser and KEEPS the profile directory, so the next operation reuses the sign-in.
   * This never touches stored credentials or audience membership — it is the browser only.
   */
  function close({ reason = 'requested' } = {}) {
    return serialize(async () => {
      if (!context) return { ok: true, closed: false, reason };
      const current = context;
      // Mark it EXPECTED first, so the 'close' event is not reported as an external crash.
      expectedClose = true;
      context = null;
      closedReason = null;
      try {
        await current.close?.();
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 240);
      }
      log.info('console', { step: 'browser-closed', reason });
      return { ok: true, closed: true, reason };
    });
  }

  /**
   * Closes the browser AND removes the profile directory — the FULL sign-out. The next sign-in starts from
   * an EMPTY profile, so no Google sign-in survives it. Nothing else lives here: no OAuth credential and no
   * audience membership is touched, because those are not the browser's.
   */
  function reset({ reason = 'sign-out' } = {}) {
    return serialize(async () => {
      // The FULL sign-out ends BOTH phases: the plain sign-in window AND the Playwright context.
      if (signInProcess) {
        const child = signInProcess;
        signInProcess = null;
        signInLaunchedAt = null;
        try {
          await killer(child);
        } catch (error) {
          lastError = String(error?.message ?? error).slice(0, 240);
        }
      }
      if (context) {
        expectedClose = true;
        const current = context;
        context = null;
        try {
          await current.close?.();
        } catch (error) {
          lastError = String(error?.message ?? error).slice(0, 240);
        }
      }
      closedReason = null;
      try {
        rmSync(profileDir, { recursive: true, force: true });
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 240);
      }
      log.info('console', { step: 'profile-cleared', reason });
      return { ok: true, reset: true, reason };
    });
  }

  /** The browser's state, as any surface may read it. Never a cookie, a token or a header. */
  function status() {
    return {
      running: alive(),
      profileDir,
      launches: openCount,
      launchedAt,
      closedReason,
      lastError,
      // PHASE 1's own state: a plain sign-in window is open and holds the profile.
      signInRunning: signInProcess !== null,
      signInLaunchedAt
    };
  }

  return {
    profileDir,
    isRunning: alive,
    open,
    page,
    run,
    close,
    reset,
    status,
    // PHASE 1 (a plain, uncontrolled Chrome the operator signs in with).
    signIn,
    closeSignIn,
    signInRunning
  };
}

