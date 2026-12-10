/**
 * The client panel's bootstrap — and the ONE place that decides whether the application is shown.
 *
 * THE GATE. The shell (`#app`) starts hidden and is revealed only when the auth controller reports
 * `authenticated`, which happens only after the MAIN SERVER confirmed the session. While that is
 * unresolved the screen belongs to `pages/login.js`: a spinner during restoration, the form when a key is
 * needed, or the connection-error screen when the server could not be reached. The router has a guard
 * that reads the same state, so a typed hash cannot paint a protected page either.
 *
 * NOTHING here authorizes anything. It reads `auth.state`, paints accordingly, and starts or stops the
 * shell's own polling; the server remains the authority for every request.
 */

import { api } from './core/api.js';
import { store } from './core/state.js';
import { ROUTES, register, setGuard, start as startRouter, render as renderRoute } from './core/router.js';
import { createAuthController, AUTH_STATES } from './core/auth.js';
import { toast } from './core/notify.js';
import { mountNav } from './components/nav.js';

import dashboard from './pages/dashboard.js';
import account from './pages/account.js';
import profiles from './pages/profiles.js';
import payload from './pages/payload.js';
import sessions from './pages/sessions.js';
import proxies from './pages/proxies.js';
import notifications from './pages/notifications.js';
import * as notificationCenter from './core/notifications.js';
import * as sessionStream from './core/session-stream.js';
import { createLoginView } from './pages/login.js';

/**
 * The page renderer for each route. The keys are the route table's paths.
 *
 * Variables and the mailbox are NOT here: they are tabs of Profiles, so their modules are mounted
 * inside that page instead of owning a route of their own.
 */
const PAGES = {
  '/dashboard': dashboard,
  '/account': account,
  '/profiles': profiles,
  '/sessions': sessions,
  '/proxies': proxies,
  '/payload': payload,
  '/notifications': notifications,
};

for (const [path, page] of Object.entries(PAGES)) register(path, page);

// A route without a page (or a page without a route) is a wiring mistake, and it is reported loudly in
// the console rather than rendered as an empty screen.
for (const route of ROUTES) {
  if (!PAGES[route.path]) console.error(`[client] no page is registered for ${route.path}`);
}

const auth = createAuthController({ api });
const loginView = createLoginView({ auth });

const shellRoot = document.getElementById('app');
const loginRoot = document.getElementById('login');
const view = document.getElementById('view');

// The login screen lives in its own root, OUTSIDE the shell. It is mounted once here and repainted by
// `paint()`, so it can never be reached through the router or the navigation.
loginRoot.append(loginView.root);

setGuard(() => auth.state === AUTH_STATES.authenticated);


// ---- the shell lifecycle ----------------------------------------------------

let navMounted = false;
let poll = null;
let shellRunning = false;

/** Starts the authenticated shell: navigation, the current page, and the shell own poll. */
async function startShell() {
  if (shellRunning) return;
  shellRunning = true;

  if (!navMounted) {
    mountNav();
    navMounted = true;
  }

  // THE SOUND AND THE UNREAD BADGE LIVE FOR THE WHOLE SESSION, not for one page: this opens
  // the notification stream once and keeps it through every navigation.
  notificationCenter.start();

  // THE SESSION STREAM TOO. A session keeps changing while the operator is on another page, and these
  // frames are not replayed — so the shell reads them into the shared session state, and the Sessions
  // page renders what happened while it was away.
  sessionStream.start();

  await startRouter();
  poll = setInterval(() => {
    // A hidden tab does not poll: the runtime already has enough to do.
    if (document.visibilityState === "hidden") return;
    store.refresh();
  }, 6000);
  store.refresh();
}

/** Stops it and forgets what it read, so nothing of this session survives a sign-out. */
function stopShell() {
  if (poll !== null) {
    clearInterval(poll);
    poll = null;
  }
  shellRunning = false;
  notificationCenter.stop();
  // The session stream belongs to the authenticated shell: it must not outlive the sign-out.
  sessionStream.stop();
  store.reset();
  if (view) view.replaceChildren();
}

/**
 * Paints the one state the controller reports.
 *
 * The shell is hidden BEFORE the login screen appears and shown only after `authenticated`: there is no
 * frame in which both are visible, and none in which a protected page is visible to a visitor.
 */
function paint(snapshot) {
  const authenticated = snapshot.state === AUTH_STATES.authenticated;

  if (authenticated) {
    loginRoot.hidden = true;
    shellRoot.hidden = false;
    startShell().catch(() => toast("the panel could not start", "the local runtime did not answer", "error"));
    paintTopbar(snapshot);
    return;
  }

  shellRoot.hidden = true;
  loginRoot.hidden = false;
  if (shellRunning) stopShell();
  loginView.render(snapshot);
}

// ---- the top bar ------------------------------------------------------------

const runtimePill = document.getElementById("runtime-status");
const runtimeText = document.getElementById("runtime-status-text");
const accountPill = document.getElementById("server-status");
const accountText = document.getElementById("server-status-text");

/** Two DIFFERENT facts: the local runtime is reachable, and the main server accepted the account. */
function paintTopbar(snapshot) {
  const status = store.data.status;
  const account = store.data.auth?.account ?? snapshot.account ?? null;

  if (status) {
    runtimeText.textContent = `runtime ${status.version ?? ""}`.trim();
    runtimePill.classList.remove("offline");
    runtimePill.title = `Local runtime - ${status.local?.url ?? ""}`;
  } else {
    runtimeText.textContent = "runtime offline";
    runtimePill.classList.add("offline");
    runtimePill.title = store.errors.status ?? "the local runtime did not answer";
  }

  if (account) {
    const signedIn = account.state === "signed_in";
    accountText.textContent = signedIn ? "account signed in" : `account ${account.state ?? "unknown"}`;
    accountPill.classList.toggle("offline", !signedIn);
    accountPill.title = account.profileId ? `profile ${account.profileId}` : "no profile";
  } else {
    accountText.textContent = "account unknown";
    accountPill.classList.add("offline");
  }
}

// THE TOP BAR READS TWO DOCUMENTS. Any other write (a session's progress, a proxy edit) must not even
// reach it, because it would re-write the same two pills.
store.subscribe((_, { changed } = { changed: [] }) => {
  if (auth.state !== AUTH_STATES.authenticated) return;
  if (changed.length > 0 && !changed.includes('status') && !changed.includes('auth')) return;
  paintTopbar(auth.describe());
});

document.addEventListener("route:changed", (event) => {
  const crumb = document.getElementById("page-context");
  if (crumb) crumb.textContent = event.detail?.title ?? "";
});

document.getElementById("sign-out").addEventListener("click", async () => {
  const result = await auth.signOut();
  if (result.ok) toast("signed out", "the saved access key was removed", "success");
  else toast("signed out locally", result.message, "warning");
});

// ---- boot -------------------------------------------------------------------

auth.subscribe(paint);
// The first paint happens with `initializing`, which is the restore spinner: never the shell.
await auth.restore();

// A hash typed before authentication is honoured only once the guard allows it.
if (auth.state === AUTH_STATES.authenticated) renderRoute();

