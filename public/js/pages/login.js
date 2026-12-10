/**
 * The Login screen — the only way into the panel.
 *
 * It sits OUTSIDE the application shell (`#login`, not `#app`), so an unauthenticated visitor never sees
 * the navigation or a protected page. Three shapes, chosen by the auth state:
 *
 *   initializing                     a spinner and "validating the saved key" — no form, no shell
 *   unauthenticated / authenticating  the form (busy while a sign-in is in flight)
 *   offline                          the connection-error screen: what failed, Retry, and a way back
 *
 * The key is never logged, never rendered as text elsewhere, and never put in a URL. The input keeps
 * whatever the user typed across a failed attempt so a typo is easy to fix.
 */

import { button, el, input, replace } from '../core/ui.js';
import { AUTH_STATES } from '../core/auth.js';
import { loadingState } from '../components/states.js';

/**
 * A small stateful view: the DOM is rebuilt only when its SHAPE changes, so a busy form does not lose
 * the key the user is still typing.
 */
export function createLoginView({ auth }) {
  const root = el('div', { class: 'login-screen' });
  let mode = null;
  let keyField = null;
  let submit = null;
  let spinner = null;
  let errorSlot = null;
  let showToggle = null;

  const modeOf = (snapshot) => {
    if (snapshot.state === AUTH_STATES.initializing) return 'loading';
    if (snapshot.state === AUTH_STATES.offline) return 'offline';
    return 'form';
  };

  /**
   * The brand, exactly as the shell presents it: the shipped IFY logo tile plus the wordmark in type
   * (`assets/brand/IFY.jpg`, the design system's `.brand-logo`). No re-drawn icon and no second mark.
   */
  function brand() {
    return el(
      'div',
      { class: 'login-head' },
      el('img', { class: 'brand-logo', src: '/assets/brand/IFY.jpg', alt: '', width: '30', height: '30' }),
      el(
        'span',
        { class: 'brand-text' },
        el('span', { class: 'brand-name', text: 'IFY' }),
        el('span', { class: 'brand-caption', text: 'Client Panel' })
      )
    );
  }

  function errorBox() {
    errorSlot = el('div', { class: 'notice is-error', role: 'alert', hidden: 'hidden' });
    return errorSlot;
  }

  function showError(snapshot) {
    if (!errorSlot) return;
    const message = snapshot.reason?.message ?? '';
    errorSlot.hidden = message === '';
    replace(errorSlot, message);
  }

  // ---- the three shapes -----------------------------------------------------

  function renderLoading(snapshot) {
    replace(
      root,
      el(
        'div',
        { class: 'login-card', role: 'status', 'aria-live': 'polite' },
        brand(),
        el('h1', { class: 'login-title', text: 'Restoring your session' }),
        el('p', { class: 'login-sub', text: 'Checking the saved access key with the server.' }),
        loadingState('Validating\u2026')
      )
    );
    showError(snapshot);
  }

  function renderOffline(snapshot) {
    const reason = snapshot.reason;
    const deviceBlock = reason?.code === 'device_identification_failed' || reason?.code === 'device_identifier_invalid';

    replace(
      root,
      el(
        'div',
        { class: 'login-card', role: 'alert' },
        brand(),
        el('h1', { class: 'login-title', text: deviceBlock ? 'This device could not be identified' : 'Cannot reach the server' }),
        el('p', {
          class: 'login-sub',
          text: deviceBlock
            ? 'No request was sent, because the client could not read this Windows installation.'
            : 'The connection could not confirm your session.'
        }),
        el('div', { class: 'notice is-error', text: reason?.message ?? 'the server could not be reached' }),
        el(
          'div',
          { class: 'form-actions' },
          button('Retry', { kind: 'primary', onclick: () => auth.retry() }),
          button('Use a different key', { onclick: () => auth.signOut() })
        ),
        el('p', {
          style: 'margin-top:16px;color:var(--subtle);font-size:var(--text-xs)',
          text: 'Your saved key is kept. No page has been unlocked, and nothing was authorized locally.'
        })
      )
    );
  }

  function renderForm(snapshot) {
    const busy = snapshot.state === AUTH_STATES.authenticating;

    keyField = input({ type: "password", placeholder: "BLS-XXXX-XXXX-XXXX", autocomplete: "off" });
    keyField.id = "login-key";
    keyField.name = "bls-access-key";
    keyField.spellcheck = false;
    keyField.setAttribute("autocapitalize", "off");
    keyField.setAttribute("autocorrect", "off");
    keyField.disabled = busy;

    showToggle = button("Show", {
      size: "sm",
      title: "Show the key",
      onclick: () => {
        const hidden = keyField.type === "password";
        keyField.type = hidden ? "text" : "password";
        showToggle.textContent = hidden ? "Hide" : "Show";
        showToggle.setAttribute("aria-pressed", hidden ? "true" : "false");
        showToggle.title = hidden ? "Hide the key" : "Show the key";
        keyField.focus();
      }
    });
    showToggle.type = "button";
    showToggle.setAttribute("aria-pressed", "false");
    showToggle.setAttribute("aria-label", "Show the access key");

    spinner = el("span", { class: "spinner", "aria-hidden": "true" });
    spinner.hidden = !busy;

    submit = el("button", {
      class: "btn btn-primary",
      type: "submit",
      text: busy ? "Signing in\u2026" : "Sign in",
      disabled: busy
    });

    const form = el(
      "form",
      { class: "login-card", novalidate: "novalidate" },
      brand(),
      el("h1", { class: "login-title", text: "Sign in" }),
      el("p", { class: "login-sub", text: "Enter your BLS access key to open this client." }),
      el(
        "div",
        { class: "field" },
        el("label", { for: "login-key", text: "BLS access key" }),
        el("div", { class: "form-actions" }, keyField, showToggle)
      ),
      errorBox(),
      el("div", { class: "form-actions" }, submit, spinner)
    );

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (submit.disabled) return;

      const value = keyField.value.trim();
      if (!value) {
        // A local check only: no request, and no server message is invented for it.
        errorSlot.hidden = false;
        replace(errorSlot, "Enter your BLS access key.");
        keyField.focus();
        return;
      }

      await auth.login(value);
      if (auth.state !== AUTH_STATES.authenticated) {
        // Keep the value so a typo is fixable, and put the caret where the correction goes.
        keyField.focus();
        keyField.select();
      }
    });

    replace(root, form);
    showError(snapshot);
    if (!busy) keyField.focus();
  }

  return {
    root,
    /** Paints the shape the snapshot calls for, or updates the current one in place. */
    render(snapshot) {
      const next = modeOf(snapshot);

      if (next !== mode) {
        mode = next;
        if (next === "loading") renderLoading(snapshot);
        else if (next === "offline") renderOffline(snapshot);
        else renderForm(snapshot);
        return;
      }

      // Same shape: update in place, so the typed key survives a failed attempt.
      if (mode === "form") {
        const busy = snapshot.state === AUTH_STATES.authenticating;
        keyField.disabled = busy;
        submit.disabled = busy;
        submit.textContent = busy ? "Signing in\u2026" : "Sign in";
        spinner.hidden = !busy;
        showError(snapshot);
      }
    }
  };
}

