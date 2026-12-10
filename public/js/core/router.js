/**
 * The hash router.
 *
 * Seven pages, one path each, no full reload. A page is `{ title, render(container) }`, and the
 * navigation is DERIVED from the same table (`components/nav.js` reads `ROUTES`), so a page cannot
 * appear in the sidebar without being routable and cannot be routable without appearing in it.
 *
 * A navigation supersedes whatever is still rendering: each render gets a token, and a page that
 * finishes after a newer navigation has started is discarded rather than allowed to paint into a
 * view it no longer owns.
 */

import { errorState } from '../components/states.js';
import { el, replace } from './ui.js';

/** The seven pages, in the ONE order the navigation shows them. */
export const ROUTES = Object.freeze([
  { path: '/dashboard', title: 'Dashboard', desc: 'What this client is doing right now.' },
  { path: '/account', title: 'Account', desc: 'The agency account this client acts for.' },
  { path: '/profiles', title: 'Profiles', desc: 'Profiles, their variables and their mailbox.' },
  { path: '/sessions', title: 'Sessions', desc: 'Browser automation sessions.' },
  { path: '/proxies', title: 'Proxies', desc: 'The shared proxy pool.' },
  { path: '/payload', title: 'Payload', desc: 'Payloads downloaded, verified and stored locally.' },
  { path: '/notifications', title: 'Notifications', desc: 'Messages received from the main server.' }
]);
const pages = new Map();
let sequence = 0;
/**
 * The authorization guard.
 *
 * `render()` asks it before it paints anything. A guarded render clears the view and returns: no page,
 * no title change, no breadcrumb — so an unauthenticated visitor cannot reach a protected view even by
 * typing a hash. `app.js` owns the answer (it knows the auth state); the router only obeys it.
 */
let allowed = () => true;

/** Installs the guard. Anything but `true` blocks the render. */
export function setGuard(fn) {
  allowed = typeof fn === 'function' ? fn : () => true;
}

/** Registers one page renderer. */
export function register(path, page) {
  pages.set(path, page);
}

/** The route table entry for a path (used by pages that need their own title/description). */
export function route(path) {
  return ROUTES.find((entry) => entry.path === path) ?? ROUTES[0];
}

/** The current path, normalised to a registered one. */
export function current() {
  const raw = location.hash.replace(/^#/, '') || '/dashboard';
  const path = raw.startsWith('/') ? raw : `/${raw}`;
  // An obsolete route resolves to the page that now owns its functionality, so an old link or a stale
  // bookmark lands somewhere useful instead of bouncing to the Dashboard.
  return REDIRECTS[path] ?? (pages.has(path) ? path : '/dashboard');
}

/**
 * Routes that no longer exist as pages, and where their functionality now lives.
 *
 * Variables and the mailbox are not destinations: they are tabs of Profiles. The redirect keeps the
 * old hash working, and because `current()` resolves it BEFORE the guard and the render, an obsolete
 * path can never reach a page without authorization.
 */
export const REDIRECTS = Object.freeze({
  '/variables': '/profiles',
  '/gmail': '/profiles'
});

/** Navigates, or re-renders when the path is already current. */
export function navigate(path) {
  if (current() === path && location.hash === `#${path}`) {
    render();
    return;
  }
  location.hash = path;
}

/** Renders the current page into the shell. */
export async function render() {
  const path = current();
  const page = pages.get(path);
  const view = document.getElementById('view');
  if (!view) return;

  // NOTHING is painted for a guarded route: an unauthenticated or unresolved visitor must not see a
  // page, a page title or a breadcrumb. The login screen owns the screen in that state.
  if (allowed(path) !== true) {
    replace(view);
    return;
  }

  const token = ++sequence;
  const container = el('div', { class: 'page-stack' });
  replace(view, container);
  view.scrollTop = 0;

  document.dispatchEvent(new CustomEvent('route:changed', { detail: { path, title: route(path).title } }));

  if (!page) {
    replace(container, errorState({ title: 'Page unavailable', message: 'this page is not registered' }));
    return;
  }

  try {
    await page.render(container, { path });
  } catch (error) {
    // A page that throws shows a friendly state and nothing else: the exception belongs in the console
    // for a developer, never on the screen for a user.
    if (token === sequence) {
      console.error(`[client] ${path} failed to render`, error);
      replace(
        container,
        errorState({
          title: `${route(path).title} is unavailable`,
          message: 'This page could not be shown. Try again.',
          onRetry: () => render()
        })
      );
  }
}
}

/** Starts the router: renders now and on every hash change. */
export function start() {
  window.addEventListener('hashchange', () => render());
  if (!location.hash) history.replaceState(null, '', '#/dashboard');
  return render();
}
