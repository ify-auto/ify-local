/**
 * Account — TWO tabs, and each one owns a different question.
 *
 *   Status   the IFY account this client signed in as, the Gmail accounts connected to it, and the
 *            authorization as a whole. It answers "is my account healthy, and which mailboxes can IFY read?".
 *   OAuth    the Google OAuth configuration for the whole agency: a one-time "Configure OAuth" that sets
 *            everything up automatically, and the REPEATABLE audience list (who may sign in while the app
 *            is in Testing). It answers "is Google set up, and who is allowed in?".
 *
 * A tab is the only top-level structure: there is no third one, and Authentication / Agency / Status are
 * no longer three top-level sections — they live inside these two.
 *
 * WHAT IS DELIBERATELY NOT HERE (unchanged from before): no main-server configuration, no secret is ever
 * shown (the access key, the Google client secret), and every field is one the server actually returns —
 * where the contract publishes nothing, the panel says so instead of inventing a number.
 *
 * THE TWO RESPONSIBILITIES STAY APART. Being on the OAuth audience means an account MAY sign in; it does
 * NOT mean it is connected. Connecting a mailbox is the Status tab's job, and the operator does it
 * explicitly. Nothing on the OAuth tab reads, connects or disconnects a Gmail account.
 */

import { store } from '../core/state.js';
import { api } from '../core/api.js';
import { confirmDelete, confirmModal, formModal } from '../core/dialog.js';
import { ok } from '../core/notify.js';
import { el, input, replace, notice } from '../core/ui.js';
import { pageHeader, pageColumns, column, panel, metricRow } from '../components/card.js';
import { createTabs } from '../components/tabs.js';
import { statusBadge, fmtDate, fmtAgo, short } from '../core/format.js';
import { loadingState } from '../components/states.js';

/** The two tabs, and only the two. */
const TABS = [
  { id: 'status', title: 'Status', iconName: 'shield' },
  { id: 'oauth', title: 'OAuth', iconName: 'key' }
];

/** `true`/`false` as words, a missing value as the word a person reads. */
const yesNo = (value) => (value === true ? 'Yes' : value === false ? 'No' : 'Unavailable');

/** One labelled row; a missing value says so instead of rendering `null`. */
const row = (label, value) => [label, value === null || value === undefined || value === '' ? 'Unavailable' : value];

/** A definition list from `[label, value]` rows, in the same shape the cards use. */
function kvRows(rows) {
  return el(
    'dl',
    { class: 'record-fields' },
    rows.flatMap(([label, value]) => [el('dt', { text: label }), el('dd', {}, value)])
  );
}

// ---- the reads, one per source, each a null on failure rather than a throw --------------------

/** The agency configuration; a failure is REPORTED as unavailable, never invented. */
async function readAgency() {
  try {
    const answer = await api.get('/api/agency/oauth');
    return answer?.agency ?? null;
  } catch {
    return null;
  }
}

/** The one-time setup progress. `null` when the runtime cannot answer. */
async function readSetup() {
  try {
    const answer = await api.get('/api/agency/oauth/configure/status');
    return answer?.setup ?? null;
  } catch {
    return null;
  }
}

/** The audience summary (count/limit/remaining + the cached members). */
async function readAudience() {
  try {
    const answer = await api.get('/api/agency/oauth/audience');
    return answer?.audience ?? null;
  } catch {
    return null;
  }
}

/** The audience activity log, newest first. */
async function readActivity() {
  try {
    const answer = await api.get('/api/agency/oauth/activity');
    return Array.isArray(answer?.activity) ? answer.activity : [];
  } catch {
    return [];
  }
}

/** The Google browser session state (the state, the account email when Google exposes it — never a token). */
async function readSession() {
  try {
    const answer = await api.get('/api/agency/oauth/session');
    return answer?.session ?? null;
  } catch {
    return null;
  }
}

export default {
  title: 'Account',

  async render(root) {
    root.append(
      pageHeader({
        eyebrow: 'Client',
        title: 'Account',
        desc: 'Your IFY account status, and the Google OAuth setup that lets IFY act on your behalf.'
      })
    );

    const host = el('div', { class: 'page-stack' }, loadingState('Reading the account\u2026'));
    root.append(host);
    await store.refresh();

    const account = store.data.auth?.account ?? null;

    // THERE IS NO "account unavailable" SCREEN. Every field already says `Unavailable` when the server
    // published nothing, so the page renders its sections regardless of a missing account document.

    // Each tab re-reads itself when it becomes active, so switching is a refresh, never a stale repaint.
    // `ready` is FALSE while the strip is being built: `createTabs` selects the first tab DURING
    // construction, and that selection must not repaint before the panels have been read.
    let ready = false;
    const tabs = createTabs({
      tabs: TABS,
      ariaLabel: 'Account sections',
      initial: 'status',
      onSelect: (id) => {
        if (!ready) return;
        if (id === 'oauth') paintOauth();
        else paintStatus();
      }
    });
    replace(host, tabs.element);

    const statusHost = tabs.panels.get('status');
    const oauthHost = tabs.panels.get('oauth');
    const liveAccount = () => store.data.auth?.account ?? account;

    // The words a just-completed OAuth action shows above its tab, and the last audience result — both
    // are per-paint facts the operator asked for, not page-load state.
    let oauthFlash = null;
    let audienceResult = null;

    // ---- Status -----------------------------------------------------------------------------
    /**
     * The Status tab is PURE account state: Authentication and Account Status, side by side. Gmail
     * connections are NOT here — a mailbox is connected on the Profiles page, where its profile lives.
     */
    function paintStatus() {
      replace(
        statusHost,
        pageColumns(column(authenticationPanel(liveAccount())), column(accountStatusPanel(liveAccount())))
      );
    }

    // ---- OAuth ------------------------------------------------------------------------------
    async function paintOauth() {
      replace(oauthHost, loadingState('Reading the Google setup\u2026'));
      const [agency, setup, audience, session] = await Promise.all([
        readAgency(),
        readSetup(),
        readAudience(),
        readSession()
      ]);
      const activity = await readActivity();

      replace(
        oauthHost,
        el(
          'div',
          { class: 'page-stack' },
          sessionPanel({
            session,
            onConnect: connectGoogleAccount,
            onVerify: verifyGoogleAccount,
            onDisconnect: disconnectGoogleAccount
          }),
          pageColumns(
            column(
              oauthFlash ? notice(oauthFlash.message, oauthFlash.tone) : null,
              oauthConfigurationPanel({ agency, setup, session, onUpdate: openUpdateOauth, onRemove: removeOauth, onConfigure, onConnect: connectGoogleAccount })
            ),
            column(audiencePanel({ agency, setup, audience, activity, result: audienceResult, onAdd, onRemove: removeAudience, onRefresh: paintOauth }))
          )
        )
      );
    }

    /** Opens the Chrome window and leaves the operator to sign in. Returns the server's answer. */
    async function connectGoogleAccount() {
      oauthFlash = null;
      const started = await api.post('/api/agency/oauth/session/connect', {});
      await paintOauth();
      return started;
    }

    /** Re-checks the session (the operator pressed "I have signed in", or returned from the window). */
    async function verifyGoogleAccount() {
      oauthFlash = null;
      await api.post('/api/agency/oauth/session/verify', {});
      await paintOauth();
    }

    /**
     * Disconnects the Google account. This is an explicit, DESTRUCTIVE reset of everything that account
     * authorized: IFY empties the OAuth audience test users and disconnects every profile's Gmail account,
     * so reconnecting starts from a clean slate. `clear` also forgets the saved sign-in.
     */
    async function disconnectGoogleAccount(clear) {
      const confirmed = await confirmModal(
        clear ? 'Sign out of Google' : 'Disconnect the Google account',
        clear
          ? 'This forgets the saved Google sign-in, empties the OAuth audience test users and disconnects every profile\u2019s Gmail account, so you start fresh next time. Nothing else is affected.'
          : 'This closes the browser, empties the OAuth audience test users and disconnects every profile\u2019s Gmail account, so you start fresh when you reconnect. Nothing else is affected.',
        { confirmLabel: clear ? 'Sign out' : 'Disconnect', danger: true }
      );
      if (!confirmed) return;
      await api.post('/api/agency/oauth/session/disconnect', { clear: clear === true });
      await paintOauth();
    }

    /** Runs the one-time setup. FIRST it ensures a Google session; with none, it opens the sign-in. */
    async function onConfigure() {
      oauthFlash = null;
      audienceResult = null;

      // Step 1 of the sign-in flow: no usable session means "open Chrome and let the operator sign in".
      const session = await readSession();
      if (session?.authenticated !== true) {
        const started = await connectGoogleAccount();
        if (started?.ok !== true) {
          oauthFlash = { tone: 'warning', message: started?.message ?? 'The Chrome window could not be opened.' };
          await paintOauth();
        }
        return;
      }

      replace(oauthHost, pageColumns(column(configuringPanel()), column(null)));
      try {
        const answer = await api.post('/api/agency/oauth/configure', {});
        oauthFlash =
          answer?.ok === true
            ? { tone: 'success', message: 'Google authentication is configured.' }
            : { tone: 'warning', message: answer?.message ?? 'Google authentication could not be configured.' };
      } catch (error) {
        oauthFlash = { tone: 'error', message: error?.message ?? 'Google authentication could not be configured.' };
      }
      await paintOauth();
    }

    /** Adds addresses to the audience. The server does the read-modify-write and the verification. */
    async function onAdd(addresses) {
      oauthFlash = null;
      audienceResult = await api.post('/api/agency/oauth/audience/add', { addresses });
      await paintOauth();
    }

    /** Removes addresses from the audience (the panel asks for the confirmation first). */
    async function removeAudience(addresses) {
      oauthFlash = null;
      audienceResult = await api.post('/api/agency/oauth/audience/remove', { addresses });
      await paintOauth();
    }

    /** The manual credential form — the fallback when automatic setup is not available. */
    function openUpdateOauth(current) {
      const clientId = input({ value: current?.clientId ?? '', placeholder: 'xxxxx.apps.googleusercontent.com', mono: true });
      clientId.autocomplete = 'off';
      const secret = input({
        type: 'password',
        placeholder: current?.secretStored ? 'Leave blank to keep the stored secret' : 'Desktop client secret'
      });
      secret.autocomplete = 'new-password';

      formModal({
        title: current?.clientId ? 'Update Google OAuth' : 'Configure Google OAuth',
        iconName: 'key',
        desc: 'Create a Desktop app OAuth client in the Google Cloud console with the Gmail read-only scope, then paste its Client ID and Client secret. There is no redirect URI to register.',
        submitLabel: 'Save configuration',
        fields: [
          { label: 'Google Desktop client id', control: clientId, hint: 'Ends with .apps.googleusercontent.com.' },
          {
            label: 'Google Desktop client secret',
            control: secret,
            hint: current?.secretStored
              ? 'The stored secret is never shown. Leave this blank to keep it \u2014 a NEW client id needs its own secret.'
              : "From the client's downloaded JSON."
          }
        ],
        run: async () => {
          const saved = await api.put('/api/agency/oauth', {
            clientId: clientId.value.trim(),
            clientSecret: secret.value.trim()
          });
          if (saved?.ok !== true) throw new Error(saved?.message ?? 'The configuration could not be saved.');
          ok('Google OAuth saved', impactText(saved.impact, saved.secretChanged === true));
          await paintOauth();
        }
      });
    }

    /** Removes the agency client id. Profile authorizations are KEPT, and become unusable — reported. */
    async function removeOauth(current) {
      const confirmed = await confirmDelete({
        title: 'Remove Google OAuth',
        what: 'The agency Google Desktop OAuth client id',
        detail: 'Profiles keep their stored authorizations and nothing is deleted, but no mailbox can be read until a client id is configured again.',
        confirmLabel: 'Remove'
      });
      if (!confirmed) return;
      const removed = await api.del('/api/agency/oauth');
      if (removed?.ok !== true) throw new Error(removed?.message ?? 'The configuration could not be removed.');
      ok('Google OAuth removed', impactText(removed.impact));
      await paintOauth();
    }

    await paintStatus();
    await paintOauth();
    // Only now does a tab change mean "re-read the tab that just became active".
    ready = true;
  }
};

// ---- the Status tab's panels ------------------------------------------------------------------

/** Authentication — and, because it is an identity fact, the profile this account was authorized for. */
function authenticationPanel(account) {
  return panel({
    title: 'Authentication',
    desc: 'How this client proves it may act for the account.',
    accent: true,
    content: kvRows([
      row('Access', statusBadge(account?.keyStatus ?? 'unknown')),
      row('Profile ID', account?.profileId ? el('span', { class: 'mono', text: account.profileId }) : 'Unavailable'),
      row('Registered', yesNo(account?.registered)),
      row('Checked', fmtDate(account?.lastCheckedAt)),
      row('Identity', account?.clientId ? el('span', { class: 'mono', text: short(account.clientId, 16) }) : 'Unavailable')
    ]),
    footer: el('p', { class: 'state-msg', text: 'The access key itself is never displayed.' })
  });
}

/** Account status — the authorization as a whole. Owner Status stays a field here, never a section. */
function accountStatusPanel(account) {
  return panel({
    title: 'Account Status',
    desc: 'The authorization as a whole.',
    content: kvRows([
      row('State', statusBadge(account?.state ?? 'unknown')),
      row('Connection', account?.connection === 'connected' ? statusBadge('connected', 'success') : statusBadge('disconnected', 'idle')),
      row('Key Status', statusBadge(account?.keyStatus ?? 'unknown')),
      row('Key Expires', fmtDate(account?.keyExpires)),
      row('Profile Status', statusBadge(account?.profileStatus ?? 'unknown')),
      row('Owner Status', statusBadge(account?.ownerStatus ?? 'unknown'))
    ]),
    footer: account?.lastError
      ? el('p', { class: 'state-msg', text: 'The last check did not succeed. Try again from the Login screen.' })
      : null
  });
}

// ---- the OAuth tab's panels -------------------------------------------------------------------

/** The four setup stages as a tick list — done, running, waiting. */
function stageList(stages) {
  const glyph = { done: '\u2713', active: '\u25cf', pending: '\u25cb' };
  const items = Array.isArray(stages) ? stages : [];
  return el(
    'ul',
    { class: 'stage-list' },
    items.map((stage) =>
      el(
        'li',
        { class: `stage stage-${stage.status}` },
        el('span', { class: 'stage-glyph', 'aria-hidden': 'true', text: glyph[stage.status] ?? glyph.pending }),
        el('span', { class: 'stage-label', text: stage.label })
      )
    )
  );
}

/** The progress view shown WHILE the one-time setup runs. */
function configuringPanel() {
  const stages = [
    { id: 'project', label: 'Creating Google Cloud project', status: 'active' },
    { id: 'branding', label: 'Configuring OAuth application', status: 'pending' },
    { id: 'client', label: 'Creating OAuth client', status: 'pending' },
    { id: 'verify', label: 'Verifying credentials', status: 'pending' }
  ];
  return panel({
    title: 'Google OAuth Configuration',
    accent: true,
    content: [stageList(stages), el('p', { class: 'state-msg', text: 'Please wait while IFY configures Google authentication.' })]
  });
}

/**
 * OAuth Configuration — the one-time setup.
 *
 * NOT CONFIGURED: one sentence, one primary action, and an honest line when the automatic path is not
 * available. A manual fallback stays for an operator who would rather paste the credentials themselves.
 * CONFIGURED: the non-sensitive facts (never the secret) and the existing Update / Remove actions.
 */
function oauthConfigurationPanel({ agency, setup, session, onUpdate, onRemove, onConfigure, onConnect }) {
  const configured = agency?.configured === true;
  const connected = session?.authenticated === true;
  const available = setup ? setup.available === true : connected;
  const running = setup?.state === 'pending';
  const failed = setup?.state === 'failed';

  /** The Google Account status, as ONE row at the top of this section — it GATES Configure. */
  const sessionRow = () =>
    kvRows([
      [
        'Google account',
        connected
          ? statusBadge('connected', 'success')
          : session?.state === 'expired'
            ? statusBadge('expired', 'warning')
            : session?.state === 'authenticating'
              ? statusBadge('waiting for sign-in', 'warning')
              : statusBadge('not connected', 'idle')
      ]
    ]);

  if (!configured) {
    // SYNCHRONISED WITH THE GOOGLE ACCOUNT: Configure exists only once IFY may act for the account.
    const actions = connected
      ? [el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Configure OAuth', disabled: running, onclick: () => onConfigure() })]
      : [el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Connect Google Account', onclick: () => onConnect() })];
    actions.push(el('button', { class: 'btn btn-sm', type: 'button', text: 'Enter credentials manually', onclick: () => onUpdate(null) }));

    const content = [sessionRow()];
    if (!connected) {
      content.push(
        el('p', {
          class: 'state-msg',
          text: 'Connect your Google account first. IFY opens a normal Chrome window, you sign in there, and IFY never sees your password.'
        })
      );
    }
    if (!available && connected) content.push(notice(setup?.reason ?? 'IFY cannot reach Google Cloud Console right now.', 'warning'));
    if (running || failed) content.push(stageList(setup?.stages));
    if (failed && setup?.error?.message) content.push(el('p', { class: 'state-msg', text: setup.error.message }));
    content.push(
      el('p', {
        class: 'state-msg',
        text:
          'Configure once: IFY creates the Google Cloud project, configures the consent screen (External, Testing) ' +
          'and creates the Desktop OAuth client for you \u2014 there is nothing to type.'
      })
    );

    return panel({
      title: 'OAuth Configuration',
      desc: 'One-time setup. IFY configures Google for you.',
      accent: true,
      actions,
      content,
      footer: el('p', { class: 'state-msg', text: 'You never have to enter a project id, a client id, a client secret or a redirect URI by hand.' })
    });
  }

  const secretStored = agency?.secretStored === true;
  const problem = agency?.problem ?? null;
  const badgeNode =
    secretStored && problem === null
      ? statusBadge('configured', 'success')
      : problem === 'client_secret_missing'
        ? statusBadge('secret required', 'warning')
        : problem === 'secret_unreadable'
          ? statusBadge('secret unreadable', 'warning')
          : problem === 'desktop_client_required'
            ? statusBadge('Desktop client required', 'warning')
            : statusBadge('not configured', 'idle');

  return panel({
    title: 'OAuth Configuration',
    desc: 'The Google OAuth application shared by every profile on this machine.',
    accent: true,
    actions: [
      el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Update', onclick: () => onUpdate(agency) }),
      el('button', { class: 'btn btn-sm btn-danger', type: 'button', text: 'Remove', onclick: () => onRemove(agency) })
    ],
    content: [sessionRow(), kvRows([
      ['Google OAuth', badgeNode],
      ['Application type', 'Desktop app (loopback callback, PKCE S256)'],
      ['Client ID', agency?.clientId ? el('span', { class: 'mono', text: short(agency.clientId, 34) }) : 'Unavailable'],
      ['Client secret', secretStored ? 'Stored on this machine' : 'Not stored'],
      ['Authorized redirect URI', 'chosen at run time'],
      ['Updated', agency?.updatedAt ? fmtDate(agency.updatedAt) : 'Unavailable']
    ])],
    footer: el('p', {
      class: 'state-msg',
      text:
        problem === 'client_secret_missing'
          ? "Google's token endpoint requires the Desktop client's secret. Paste it here \u2014 it is in the client's downloaded JSON."
          : 'The id and the secret are sealed on this machine and never shown again.'
    })
  });
}

/**
 * THE GOOGLE ACCOUNT — the browser session, and the one action each state allows.
 *
 * It shows the SENTENCE the server sends, the account email only when Google disclosed it, and the action
 * the state permits: Connect, "I've signed in" (verify), Reconnect, Disconnect, or the full Sign out. It
 * never shows a cookie, a token or a password, and it never asks for a Google password — the operator signs
 * in inside the Chrome window IFY opens.
 */
function sessionPanel({ session, onConnect, onVerify, onDisconnect }) {
  const state = session?.state ?? 'none';
  const authenticated = session?.authenticated === true;
  const email = session?.account ?? null;

  const actions = [];
  if (state === 'authenticated') {
    actions.push(
      el('button', {
        class: 'btn btn-sm',
        type: 'button',
        text: 'Disconnect',
        title: 'Closes the browser and empties the audience + Gmail connections, so the next connect starts fresh.',
        onclick: () => onDisconnect(false)
      })
    );
    actions.push(
      el('button', {
        class: 'btn btn-sm btn-danger',
        type: 'button',
        text: 'Sign out and forget',
        title: 'Also forgets the saved Google sign-in — the browser profile is removed.',
        onclick: () => onDisconnect(true)
      })
    );
  } else if (state === 'authenticating') {
    actions.push(el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: "I've signed in", onclick: () => onVerify() }));
    actions.push(el('button', { class: 'btn btn-sm', type: 'button', text: 'Open the window again', onclick: () => onConnect() }));
  } else if (state === 'expired') {
    actions.push(el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Reconnect Google Account', onclick: () => onConnect() }));
  } else {
    actions.push(el('button', { class: 'btn btn-sm btn-primary', type: 'button', text: 'Connect Google Account', onclick: () => onConnect() }));
  }

  const tone = authenticated ? 'success' : state === 'authenticating' ? 'warning' : state === 'expired' ? 'warning' : 'idle';
  const badge = authenticated
    ? 'connected'
    : state === 'authenticating'
      ? 'waiting for sign-in'
      : state === 'expired'
        ? 'expired'
        : 'not connected';

  return panel({
    title: 'Google Account',
    desc: 'The Google account IFY uses to manage your Cloud project. You sign in inside a normal Chrome window; IFY never sees your password.',
    accent: authenticated,
    actions,
    content: kvRows([
      ['Browser session', statusBadge(badge, tone)],
      ['Google account', email ? el('span', { class: 'mono', text: email }) : 'Not detected'],
      ['Checked', session?.at ? fmtDate(session.at) : 'Unavailable']
    ]),
    footer: el('p', { class: 'state-msg', text: session?.message ?? 'Google authentication is required to continue.' })
  });
}

/**
 * Audience Management — who may sign in while the OAuth app is in Testing. REPEATABLE, and independent of
 * the one-time configuration above. The server owns every Google call and the verification; this panel
 * only renders state and triggers the operations.
 */
function audiencePanel({ agency, setup, audience, activity, result, onAdd, onRemove }) {
  const configured = agency?.configured === true;
  const connected = audience?.connected === true;
  const limit = audience?.limit ?? 100;
  const members = Array.isArray(audience?.members) ? audience.members : [];
  const allActivity = Array.isArray(activity) ? activity : [];
  const selected = new Set();
  let filter = '';

  const body = el('div', { class: 'page-stack' });
  body.append(
    metricRow([
      { label: 'Current audience', value: audience?.count ?? '\u2014' },
      { label: 'Limit', value: limit },
      { label: 'Remaining', value: audience?.remaining ?? '\u2014' }
    ])
  );

  if (!configured) {
    body.append(notice('Configure Google OAuth first — the audience belongs to that application.', 'warning'));
  } else if (!connected) {
    body.append(
      notice(
        audience?.reason ?? 'IFY cannot reach Google Cloud Console, so the audience cannot be read or changed from here.',
        'warning'
      )
    );
  }

  // ---- Add Accounts -----------------------------------------------------------------------
  const addArea = el('textarea', { class: 'input', rows: '4', placeholder: 'one@gmail.com\nanother@gmail.com' });
  const addButton = el('button', {
    class: 'btn btn-sm btn-primary',
    type: 'button',
    text: 'Add Accounts',
    disabled: !connected,
    title: connected ? 'Add these accounts to the audience' : 'Google Cloud Console is not connected',
    onclick: async () => {
      addButton.disabled = true;
      await onAdd(addArea.value);
    }
  });
  body.append(
    el(
      'div',
      { class: 'audience-block' },
      el('h3', { class: 'audience-title', text: 'Add Accounts' }),
      el('p', { class: 'state-msg', text: 'One address per line, or separated by commas, semicolons or spaces. Existing accounts are kept.' }),
      addArea,
      el('div', { class: 'audience-actions' }, addButton)
    )
  );

  // ---- Results (the last operation, verified) ---------------------------------------------
  if (result) body.append(resultsBlock(result));

  // ---- Current Audience -------------------------------------------------------------------
  const visible = () => (filter ? members.filter((email) => email.includes(filter)) : members);
  const listHost = el('div', { class: 'audience-list' });
  const removeButton = el('button', {
    class: 'btn btn-sm btn-danger',
    type: 'button',
    text: 'Remove Selected',
    disabled: true,
    onclick: async () => {
      const chosen = [...selected];
      if (!chosen.length) return;
      const confirmed = await confirmModal(
        'Remove from the audience',
        `Remove ${chosen.length} account${chosen.length === 1 ? '' : 's'} from the audience? They will no longer be authorized as Testing audience users: ${chosen.join(', ')}. No other account is affected.`,
        { confirmLabel: 'Remove', danger: true }
      );
      if (!confirmed) return;
      await onRemove(chosen);
    }
  });

  const search = el('input', { class: 'input', type: 'search', placeholder: 'Search accounts' });
  search.addEventListener('input', () => {
    filter = search.value.trim().toLowerCase();
    paintList();
  });

  /** Repaints the visible members and keeps the Remove button in step with the selection. */
  function paintList() {
    const shown = visible();
    replace(
      listHost,
      shown.length
        ? shown.map((email) => {
            const box = el('input', { type: 'checkbox' });
            box.checked = selected.has(email);
            box.addEventListener('change', () => {
              if (box.checked) selected.add(email);
              else selected.delete(email);
              paintList();
            });
            return el('label', { class: `audience-item${selected.has(email) ? ' is-selected' : ''}` }, box, el('span', { class: 'mono', text: email }));
          })
        : el('p', { class: 'state-msg', text: members.length ? 'No account matches the search.' : 'The audience is empty.' })
    );
    removeButton.disabled = selected.size === 0 || !connected;
    removeButton.textContent = selected.size ? `Remove Selected (${selected.size})` : 'Remove Selected';
  }

  body.append(
    el(
      'div',
      { class: 'audience-block' },
      el('h3', { class: 'audience-title', text: 'Current Audience' }),
      el(
        'div',
        { class: 'audience-toolbar' },
        search,
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: 'Select all',
          disabled: !connected || !members.length,
          onclick: () => {
            for (const email of visible()) selected.add(email);
            paintList();
          }
        }),
        el('button', {
          class: 'btn btn-sm',
          type: 'button',
          text: 'Clear',
          disabled: !selected.size,
          onclick: () => {
            selected.clear();
            paintList();
          }
        })
      ),
      listHost,
      el('div', { class: 'audience-actions' }, removeButton)
    )
  );
  paintList();

  // ---- Activity ---------------------------------------------------------------------------
  body.append(
    el(
      'div',
      { class: 'audience-block' },
      el('h3', { class: 'audience-title', text: 'Activity' }),
      allActivity.length
        ? el(
            'ul',
            { class: 'activity-list' },
            allActivity.map((entry) =>
              el(
                'li',
                { class: 'activity-item' },
                el('span', { class: 'activity-when', text: fmtAgo(entry.at) }),
                el('span', { class: 'activity-op', text: entry.operation === 'remove' ? 'Removed' : 'Added' }),
                el('span', { class: 'activity-count', text: `${entry.succeeded}/${entry.requested}` }),
                statusBadge(entry.status, entry.status === 'success' ? 'success' : entry.status === 'partial' ? 'warning' : 'error')
              )
            )
          )
        : el('p', { class: 'state-msg', text: 'No audience changes yet.' })
    )
  );

  return panel({
    title: 'Audience Management',
    desc: 'The accounts that may sign in while Google is in Testing. Add or remove them whenever you need.',
    content: body,
    footer:
      setup && setup.available !== true
        ? el('p', { class: 'state-msg', text: 'Connect Google Cloud Console to IFY to manage the audience from here.' })
        : null
  });
}

/** The words one per-address outcome is shown with. */
const OUTCOME_LABEL = {
  added: 'Added',
  removed: 'Removed',
  already_present: 'Already present',
  already_absent: 'Already absent',
  rejected: 'Rejected',
  failed: 'Failed'
};

/** The result of the last audience operation: its status, the verified count, and every address's outcome. */
function resultsBlock(result) {
  const passed = result.ok === true;
  const status = result.status ?? (passed ? 'success' : 'failed');
  const tone = status === 'success' ? 'success' : status === 'partial' ? 'warning' : 'error';
  const outcomes = Array.isArray(result.outcomes) ? result.outcomes : [];
  const hasCount = passed && typeof result.count === 'number';

  return el(
    'div',
    { class: 'audience-block audience-results' },
    el('h3', { class: 'audience-title', text: 'Results' }),
    el(
      'div',
      { class: 'audience-result-head' },
      statusBadge(status, tone),
      hasCount ? el('span', { class: 'state-msg', text: `The audience is now ${result.count} of ${result.limit ?? 100}.` }) : null
    ),
    !passed && result.message ? el('p', { class: 'state-msg', text: result.message }) : null,
    outcomes.length
      ? el(
          'ul',
          { class: 'outcome-list' },
          outcomes.map((outcome) =>
            el(
              'li',
              { class: `outcome outcome-${outcome.result}` },
              el('span', { class: 'outcome-email mono', text: outcome.address }),
              el('span', { class: 'outcome-result', text: OUTCOME_LABEL[outcome.result] ?? outcome.result }),
              outcome.reason ? el('span', { class: 'outcome-reason', text: outcome.reason }) : null
            )
          )
        )
      : null
  );
}

/**
 * What an agency configuration change did, in one sentence.
 *
 * There is one kind of change that matters for stored tokens: a DIFFERENT client id makes them unusable
 * (Google binds a refresh token to the client that requested it), so those profiles must reconnect. A new
 * secret for the SAME client changes nothing — Google only sees it at the token endpoint.
 */
function impactText(impact, secretChanged = false) {
  if (!impact) return secretChanged ? 'the stored secret was updated' : '';
  if (impact.level === 'application-changed') {
    return impact.requiresReconnect
      ? `${impact.reconnect.length} profile(s) must reconnect: their tokens belong to the previous client`
      : 'the client id changed; no profile was connected yet';
  }
  if (impact.level === 'removed') {
    return impact.authorizedProfiles > 0
      ? `${impact.authorizedProfiles} profile(s) keep their authorization but cannot read mail until this is configured again`
      : 'removed';
  }
  if (impact.level === 'configured') return 'configured for every profile';
  return secretChanged ? 'the stored secret was updated; existing authorizations stay valid' : 'unchanged';
}




