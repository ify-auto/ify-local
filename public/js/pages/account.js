/**
 * Account — the machine's AUTHORIZATION DOSSIER, in the two tabs the contract allows.
 *
 *   Status   is my IFY account healthy? — the identity this client signed in as, the authorization as a
 *            whole, and the CHAIN those facts sit on: this machine → the main server → Google.
 *   OAuth    is Google set up, and who is allowed in? — the Google browser session, the OAuth application,
 *            and the roster of accounts admitted to it.
 *
 * WHY IT IS COMPOSED THIS WAY. Every other page in this panel is a collection of records. This one is not:
 * it is the record of ONE authorization, so it reads like a document rather than a dashboard of cards.
 *
 *   - the CHAIN at the top is the page's one bright element: three hops, hairline-linked, each with its own
 *     lamp, so the operator sees at a glance where the authorization stops being live;
 *   - the FACTS are LEDGER rows — a label on the left, its value on the right, one hairline between rows —
 *     which is denser and quieter than a card grid and reads as an instrument, not a template;
 *   - the AUDIENCE is a ROSTER of selectable rows (`components/select-row.js`), its capacity stated as one
 *     measured band instead of three oversized tiles.
 *
 * WHAT IS DELIBERATELY NOT HERE (unchanged): no main-server configuration, no secret is ever shown (the
 * access key, the Google client secret), and every field is one the server actually returns — where the
 * contract publishes nothing, the panel says `Unavailable` instead of inventing a number.
 *
 * THE TWO RESPONSIBILITIES STAY APART. Being on the OAuth audience means an account MAY sign in; it does
 * not mean a mailbox is connected. Connecting a mailbox belongs to Profiles, where its profile lives.
 */

import { store } from '../core/state.js';
import { api } from '../core/api.js';
import { confirmDelete, confirmModal, formModal } from '../core/dialog.js';
import { ok } from '../core/notify.js';
import { el, button, input, replace, notice, setBusy } from '../core/ui.js';
import { enter, flash } from '../core/motion.js';
import { pageHeader, pageColumns, column, panel } from '../components/card.js';
import { createTabs } from '../components/tabs.js';
import { createDropdown } from '../components/dropdown.js';
import { selectRow } from '../components/select-row.js';
import { emptyState, loadingState } from '../components/states.js';
import { statusBadge, fmtDate, fmtAgo, short } from '../core/format.js';

/** The two tabs, and only the two. */
const TABS = [
  { id: 'status', title: 'Status', iconName: 'shield' },
  { id: 'oauth', title: 'OAuth', iconName: 'key' }
];

/** `true`/`false` as words, a missing value as the word a person reads. */
const yesNo = (value) => (value === true ? 'Yes' : value === false ? 'No' : 'Unavailable');

/** A missing value says so, everywhere: a ledger cell never renders `null`. */
const valueOr = (value) => (value === null || value === undefined || value === '' ? 'Unavailable' : value);

/** The domain an audience address belongs to — the one fact an address carries that a roster can show. */
function domainOf(address) {
  const text = String(address ?? '');
  const at = text.lastIndexOf('@');
  return at > 0 && at < text.length - 1 ? text.slice(at + 1) : '';
}

/** The Google session as the badge says it — ONE vocabulary for the chain, the panel and the ledger. */
function sessionWord(session) {
  if (session?.authenticated === true) return 'connected';
  if (session?.state === 'authenticating') return 'waiting for sign-in';
  if (session?.state === 'expired') return 'expired';
  return 'not connected';
}

/** The tone that word carries. */
function sessionTone(session) {
  if (session?.authenticated === true) return 'success';
  return session?.state === 'authenticating' || session?.state === 'expired' ? 'warning' : 'idle';
}

/**
 * A LEDGER: label on the left, the fact on the right, one hairline between rows.
 *
 * It is a `<dl>` in a grid, so the two columns are ONE column each across every row — the reason a panel
 * reads as a record and not as a stack of lines. A row whose value is missing says `Unavailable`.
 *
 * @param {Array<[string, unknown]|null>} rows - `[label, value]`, or null to skip an entry.
 */
function ledger(rows) {
  const entries = (Array.isArray(rows) ? rows : []).filter((entry) => Array.isArray(entry) && entry.length > 0);
  return el(
    'dl',
    { class: 'ledger' },
    entries.map(([label, value]) =>
      el(
        'div',
        { class: 'ledger-row' },
        el('dt', { class: 'ledger-label', text: label }),
        el('dd', { class: 'ledger-value' }, valueOr(value))
      )
    )
  );
}

/**
 * THE CHAIN — the page's one bright element, and the reason this page is not a card grid.
 *
 * Three hops, in the order the authorization travels: the local process, the main server that accepted the
 * account, and the Google session that lets IFY act. Each hop carries a lamp, its own name, the fact that
 * matters, and the identifier behind it. The CONNECTOR between two hops is drawn by the stylesheet and is
 * live only when BOTH ends are, so the eye finds the first break in the chain without reading a word.
 *
 * It is an `<ol>` because the order is the meaning.
 */
function chainBand({ status, account, session }) {
  const accountLive = account?.state === 'signed_in';
  const googleLive = session?.authenticated === true;

  const hops = [
    {
      label: 'This machine',
      state: status ? 'live' : 'unknown',
      value: status ? [status.service ?? 'ify-local', status.version ?? ''].filter(Boolean).join(' ') : null,
      sub: status?.local?.url ?? null
    },
    {
      label: 'Main server',
      state: accountLive ? 'live' : account ? 'broken' : 'unknown',
      badge: statusBadge(account?.state ?? 'unknown'),
      sub: account?.profileId ?? null
    },
    {
      label: 'Google',
      state: googleLive ? 'live' : session ? 'broken' : 'unknown',
      badge: statusBadge(sessionWord(session), sessionTone(session)),
      sub: session?.account ?? null
    }
  ];

  return el(
    'ol',
    { class: 'chain', 'aria-label': 'Authorization chain' },
    hops.map((hop) =>
      el(
        'li',
        { class: `chain-node is-${hop.state}` },
        el('span', { class: 'chain-lamp', 'aria-hidden': 'true' }),
        el('span', { class: 'chain-label', text: hop.label }),
        el('span', { class: 'chain-value' }, hop.badge ?? valueOr(hop.value)),
        el('span', { class: 'chain-sub mono', text: hop.sub ? hop.sub : 'Unavailable' })
      )
    )
  );
}

// ---- the reads, one per source, each a null on failure rather than a throw ---------------------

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
    /** Every document this page reads, loaded once and repainted from — the page's own small state. */
    let docs = { agency: null, setup: null, audience: null, session: null, activity: [] };
    /** The words a just-completed OAuth action shows above its tab, and the last audience result. */
    let oauthFlash = null;
    let audienceResult = null;
    /** FALSE until the strip is built: `createTabs` selects the first tab during construction, and that
     *  selection must not repaint before the panels have been read. */
    let ready = false;

    /**
     * READS the page's documents. The shell's own store read comes first, because the Status tab renders the
     * account document it publishes; the Google documents are read in ONE round of parallel requests.
     */
    async function load({ withAudience = false } = {}) {
      await store.refresh();
      const [session, agency, setup] = await Promise.all([readSession(), readAgency(), readSetup()]);
      docs = { ...docs, session, agency, setup };
      if (withAudience) {
        const [audience, activity] = await Promise.all([readAudience(), readActivity()]);
        docs = { ...docs, audience, activity };
      }
      return docs;
    }

    const checkAgain = button('Check again', {
      size: 'sm',
      iconName: 'refresh',
      title: 'Read the account and the Google setup again',
      onclick: async () => {
        setBusy(checkAgain, true, { label: 'Checking' });
        try {
          await load({ withAudience: true });
          paintStatus();
          paintOauthPanel();
          ok('Account re-read');
        } finally {
          setBusy(checkAgain, false);
        }
      }
    });

    root.append(
      pageHeader({
        eyebrow: 'Client',
        title: 'Account',
        desc: 'The authorization this machine holds: who it signed in as, how Google is configured, and who may sign in.',
        actions: [checkAgain]
      })
    );

    const host = el('div', { class: 'page-stack' }, loadingState('Reading the account\u2026'));
    root.append(host);

    const tabs = createTabs({
      tabs: TABS,
      ariaLabel: 'Account sections',
      initial: 'status',
      onSelect: (id) => {
        if (!ready) return;
        if (id === 'oauth') reOauth();
        else reStatus();
      }
    });
    replace(host, tabs.element);

    const statusHost = tabs.panels.get('status');
    const oauthHost = tabs.panels.get('oauth');
    const liveAccount = () => store.data.auth?.account ?? null;

    /** A tab that becomes active is RE-READ, so switching is a refresh and never a stale repaint. */
    async function reStatus() {
      await load();
      paintStatus();
    }

    async function reOauth() {
      replace(oauthHost, loadingState('Reading the Google setup\u2026'));
      await load({ withAudience: true });
      paintOauthPanel();
    }

    // ---- Status -------------------------------------------------------------------------------

    /**
     * The Status tab: the chain, then the two halves of the authorization as LEDGERS. Gmail connections are
     * NOT here — a mailbox is connected on the Profiles page, where its profile lives.
     */
    function paintStatus() {
      const account = liveAccount();
      replace(
        statusHost,
        // THE DOSSIER: the chain is a RAIL down the left of the record, not a band across the top —the
        // authorization then reads as a pipeline with the facts beside it, which is what this page is.
        el(
          'div',
          { class: 'dossier' },
          chainBand({ status: store.data.status, account, session: docs.session }),
          pageColumns(column(authenticationPanel(account)), column(accountStatusPanel(account)))
        )
      );
      // The composition arrives in reading order: the rail first, then the two halves of the record.
      enter([statusHost.querySelector('.chain'), ...statusHost.querySelectorAll('.page-column > .panel')]);
    }

    // ---- OAuth --------------------------------------------------------------------------------

    /** The OAuth tab, painted from the documents already loaded (a tab switch re-reads them first). */
    function paintOauthPanel() {
      replace(
        oauthHost,
        el(
          'div',
          { class: 'page-stack' },
          oauthFlash ? notice(oauthFlash.message, oauthFlash.tone) : null,
          // THE TWO GOOGLE FACTS SHARE THE TOP ROW; the audience is one subject and gets the whole width
          // underneath — a roster of addresses does not fit a half column, and a form-shaped audience panel
          // is exactly what made this page read like a settings screen.
          // THE ROSTER COMES FIRST: admitting and removing accounts is the repeating task, and the two Google
          // facts underneath it are the one-time setup. The audience is one subject, so it gets the whole width.
          audiencePanel({
            agency: docs.agency,
            setup: docs.setup,
            audience: docs.audience,
            activity: docs.activity,
            result: audienceResult,
            onAdd,
            onRemove: removeAudience
          }),
          pageColumns(
            column(
              sessionPanel({
                session: docs.session,
                onConnect: connectGoogleAccount,
                onVerify: verifyGoogleAccount,
                onDisconnect: disconnectGoogleAccount
              })
            ),
            column(
              oauthConfigurationPanel({
                agency: docs.agency,
                setup: docs.setup,
                session: docs.session,
                onUpdate: openUpdateOauth,
                onRemove: removeOauth,
                onConfigure,
                onConnect: connectGoogleAccount
              })
            )
          )
        )
      );
      enter([...oauthHost.querySelectorAll('.notice'), ...oauthHost.querySelectorAll('.page-column > .panel'), ...oauthHost.querySelectorAll('.page-stack > .panel')]);
    }


    // ---- the operations ------------------------------------------------------------------------

    /** Opens the Chrome window and leaves the operator to sign in. Returns the server's answer. */
    async function connectGoogleAccount() {
      oauthFlash = null;
      const started = await api.post('/api/agency/oauth/session/connect', {});
      await reOauth();
      return started;
    }

    /** Re-checks the session (the operator pressed "I have signed in", or returned from the window). */
    async function verifyGoogleAccount() {
      oauthFlash = null;
      await api.post('/api/agency/oauth/session/verify', {});
      await reOauth();
    }

    /**
     * Disconnects the Google account. This is an explicit, DESTRUCTIVE reset of everything that account
     * authorized: IFY empties the OAuth audience test users and disconnects every profile's Gmail account, so
     * reconnecting starts from a clean slate. `clear` also forgets the saved sign-in.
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
      await reOauth();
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
          await reOauth();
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
      await reOauth();
    }


    /** Adds addresses to the audience. The server does the read-modify-write and the verification. */
    async function onAdd(addresses) {
      oauthFlash = null;
      audienceResult = await api.post('/api/agency/oauth/audience/add', { addresses });
      await reOauth();
      // THE RESULT IS THE CHANGE: it arrives marked, so the eye lands on what the operation did.
      const results = oauthHost.querySelector('.audience-results');
      if (results) flash(results, audienceResult?.ok === true ? 'accent' : 'error');
    }

    /** Removes addresses from the audience (the panel asks for the confirmation first). */
    async function removeAudience(addresses) {
      oauthFlash = null;
      audienceResult = await api.post('/api/agency/oauth/audience/remove', { addresses });
      await reOauth();
      const results = oauthHost.querySelector('.audience-results');
      if (results) flash(results, audienceResult?.ok === true ? 'accent' : 'error');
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
          await reOauth();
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
      await reOauth();
    }

    // ---- the first paint -----------------------------------------------------------------------

    // ONE read for the whole page, then both tabs are filled: the chain needs the Google documents as well as
    // the account's, and a hidden tab is complete before it is ever shown (no flash of an empty panel).
    await load({ withAudience: true });
    paintStatus();
    paintOauthPanel();
    // Only now does a tab change mean "re-read the tab that just became active".
    ready = true;
  }
};


// ---- the Status tab's panels ------------------------------------------------------------------

/**
 * Authentication — and, because it is an identity fact, the profile this account was authorized for.
 *
 * A LEDGER, not a card grid: the access state, the identity and the profile id on one right-aligned column,
 * with the one sentence that must never be forgotten (the key is never displayed) as the panel's footer.
 */
function authenticationPanel(account) {
  return panel({
    title: 'Authentication',
    desc: 'How this client proves it may act for the account.',
    accent: true,
    content: ledger([
      ['Access', statusBadge(account?.keyStatus ?? 'unknown')],
      [
        'Profile ID',
        account?.profileId ? el('span', { class: 'mono', title: account.profileId, text: account.profileId }) : null
      ],
      [
        'Identity',
        account?.clientId ? el('span', { class: 'mono', title: account.clientId, text: short(account.clientId, 20) }) : null
      ],
      ['Registered', yesNo(account?.registered)],
      [
        'Checked',
        account?.lastCheckedAt ? el('span', { class: 'mono', text: fmtDate(account.lastCheckedAt) }) : null
      ]
    ]),
    footer: el('p', { class: 'state-msg', text: 'The access key itself is never displayed.' })
  });
}

/** Account status — the authorization as a whole. Owner Status stays a field here, never a section. */
function accountStatusPanel(account) {
  const connected = account?.connection === 'connected';
  return panel({
    title: 'Account Status',
    desc: 'The authorization as a whole.',
    content: ledger([
      ['State', statusBadge(account?.state ?? 'unknown')],
      ['Connection', statusBadge(connected ? 'connected' : 'disconnected', connected ? 'success' : 'idle')],
      ['Key', statusBadge(account?.keyStatus ?? 'unknown')],
      ['Key expires', account?.keyExpires ? el('span', { class: 'mono', text: fmtDate(account.keyExpires) }) : null],
      ['Profile status', statusBadge(account?.profileStatus ?? 'unknown')],
      ['Owner status', statusBadge(account?.ownerStatus ?? 'unknown')]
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
    title: 'OAuth Configuration',
    accent: true,
    content: [
      stageList(stages),
      el('p', { class: 'state-msg', text: 'Please wait while IFY configures Google authentication.' })
    ]
  });
}


/**
 * THE GOOGLE ACCOUNT — the browser session, and the one action each state allows.
 *
 * The identity comes first: the address Google disclosed (mono, because it is a machine identifier) beside the
 * state it is in. The facts underneath are a ledger, and the sentence the server sent is the panel's footer.
 * It never shows a cookie, a token or a password, and it never asks for a Google password — the operator signs
 * in inside the Chrome window IFY opens.
 */
function sessionPanel({ session, onConnect, onVerify, onDisconnect }) {
  const state = session?.state ?? 'none';
  const authenticated = session?.authenticated === true;
  const email = session?.account ?? null;

  const actions = [];
  if (state === 'authenticated') {
    actions.push(
      button('Disconnect', {
        size: 'sm',
        title: 'Closes the browser and empties the audience + Gmail connections, so the next connect starts fresh.',
        onclick: () => onDisconnect(false)
      })
    );
    actions.push(
      button('Sign out and forget', {
        variant: 'danger',
        size: 'sm',
        title: 'Also forgets the saved Google sign-in — the browser profile is removed.',
        onclick: () => onDisconnect(true)
      })
    );
  } else if (state === 'authenticating') {
    actions.push(button("I've signed in", { variant: 'primary', size: 'sm', onclick: () => onVerify() }));
    actions.push(button('Open the window again', { size: 'sm', onclick: () => onConnect() }));
  } else if (state === 'expired') {
    actions.push(button('Reconnect Google Account', { variant: 'primary', size: 'sm', onclick: () => onConnect() }));
  } else {
    actions.push(button('Connect Google Account', { variant: 'primary', size: 'sm', onclick: () => onConnect() }));
  }

  const rows = [];
  if (session?.browser) {
    const open = session.browser.running === true;
    rows.push(['Console window', statusBadge(open ? 'open' : 'closed', open ? 'success' : 'idle')]);
  }
  rows.push(['Checked', session?.at ? el('span', { class: 'mono', text: fmtDate(session.at) }) : null]);

  return panel({
    title: 'Google Account',
    desc: 'The account IFY manages Google with. You sign in inside a normal Chrome window; IFY never sees your password.',
    accent: authenticated,
    actions,
    content: el(
      'div',
      { class: 'session-plate' },
      el(
        'div',
        { class: 'session-identity' },
        el('span', {
          class: `session-email mono${email ? '' : ' is-empty'}`,
          text: email ?? 'No Google account detected'
        }),
        statusBadge(sessionWord(session), sessionTone(session))
      ),
      ledger(rows)
    ),
    footer: el('p', { class: 'state-msg', text: session?.message ?? 'Google authentication is required to continue.' })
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
  const sessionRow = () => ledger([['Google account', statusBadge(sessionWord(session), sessionTone(session))]]);

  if (!configured) {
    // SYNCHRONISED WITH THE GOOGLE ACCOUNT: Configure exists only once IFY may act for the account.
    const actions = connected
      ? [button('Configure OAuth', { variant: 'primary', size: 'sm', disabled: running, onclick: () => onConfigure() })]
      : [button('Connect Google Account', { variant: 'primary', size: 'sm', onclick: () => onConnect() })];
    actions.push(button('Enter credentials manually', { size: 'sm', onclick: () => onUpdate(null) }));

    const content = [sessionRow()];
    if (!connected) {
      content.push(
        el('p', {
          class: 'state-msg',
          text: 'Connect your Google account first. IFY opens a normal Chrome window, you sign in there, and IFY never sees your password.'
        })
      );
    }
    if (!available && connected) {
      content.push(notice(setup?.reason ?? 'IFY cannot reach Google Cloud Console right now.', 'warning'));
    }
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
      footer: el('p', {
        class: 'state-msg',
        text: 'You never have to enter a project id, a client id, a client secret or a redirect URI by hand.'
      })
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
      button('Update', { variant: 'primary', size: 'sm', onclick: () => onUpdate(agency) }),
      button('Remove', { variant: 'danger', size: 'sm', onclick: () => onRemove(agency) })
    ],
    content: [
      sessionRow(),
      ledger([
        ['Google OAuth', badgeNode],
        ['Application type', 'Desktop app (loopback callback, PKCE S256)'],
        [
          'Client ID',
          agency?.clientId
            ? el('span', { class: 'mono', title: agency.clientId, text: short(agency.clientId, 30) })
            : null
        ],
        ['Client secret', secretStored ? 'Stored on this machine' : 'Not stored'],
        ['Redirect URI', 'chosen at run time'],
        ['Updated', agency?.updatedAt ? el('span', { class: 'mono', text: fmtDate(agency.updatedAt) }) : null]
      ])
    ],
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
 * THE CAPACITY BAND — how much of the audience limit is spent, as ONE measured readout.
 *
 * Three oversized tiles said the same thing three times (used, limit, remaining). One band states the
 * number, the limit it is measured against and the room left, over a hairline track that fills with the
 * accent — the only place on this page where a quantity is drawn rather than printed.
 *
 * A number the server did not publish is `—` and the track says it is unavailable; it is never `0`.
 */
function capacityBand({ count, limit, remaining }) {
  const known = Number.isFinite(count) && Number.isFinite(limit) && limit > 0;
  const used = known ? Math.min(1, count / limit) : 0;
  const label = known ? `${count} of ${limit} audience accounts used` : 'Audience capacity unavailable';

  return el(
    'div',
    { class: `capacity${known ? '' : ' is-unknown'}` },
    el(
      'div',
      { class: 'capacity-head' },
      el('span', { class: 'capacity-figure mono', text: Number.isFinite(count) ? String(count) : '\u2014' }),
      el('span', { class: 'capacity-of', text: Number.isFinite(limit) ? `of ${limit} admitted` : 'capacity unavailable' }),
      el('span', { class: 'capacity-left', text: Number.isFinite(remaining) ? `${remaining} left` : '' })
    ),
    el(
      'div',
      { class: 'capacity-track', role: 'img', 'aria-label': label },
      el('span', { class: 'capacity-fill', style: `--used:${used}` })
    )
  );
}

/**
 * Audience Management — the ROSTER of accounts that may sign in while the OAuth app is in Testing.
 *
 * REPEATABLE, and independent of the one-time configuration above. The server owns every Google call and the
 * verification; this panel only renders state and triggers the operations.
 *
 * THREE REGIONS, and each answers one question: how full is it (the band), how do I add (the composer), who is
 * admitted (the roster, with its own search and bulk removal), and what changed (the activity log). The roster
 * rows are the shared selectable rows — a browser-default checkbox is the one control this panel does not show.
 */
function audiencePanel({ agency, setup, audience, activity, result, onAdd, onRemove }) {
  const configured = agency?.configured === true;
  const connected = audience?.connected === true;
  const members = Array.isArray(audience?.members) ? audience.members : [];
  const entries = Array.isArray(activity) ? activity : [];

  const selected = new Set();
  let query = '';
  let operation = 'all';

  // ---- 1. how full is it ----------------------------------------------------------------------
  // THE PANEL IS FULL WIDTH, and the page is the only surface with this shape: the facts and the composer sit
  // in an ASIDE, the roster takes the room beside them, and the activity log runs across the bottom. A
  // narrower column would stack the same regions and read as one long form.
  const body = el('div', { class: 'audience' });
  const aside = el(
    'div',
    { class: 'audience-aside' },
    capacityBand({
      count: Number.isFinite(audience?.count) ? audience.count : null,
      limit: Number.isFinite(audience?.limit) ? audience.limit : null,
      remaining: Number.isFinite(audience?.remaining) ? audience.remaining : null
    })
  );

  // ---- 2. the gates, stated once --------------------------------------------------------------
  if (!configured) {
    body.append(notice('Configure Google OAuth first \u2014 the audience belongs to that application.', 'warning'));
  } else if (!connected) {
    body.append(
      notice(
        audience?.reason ?? 'IFY cannot reach Google Cloud Console, so the audience cannot be read or changed from here.',
        'warning'
      )
    );
  }

  // ---- 3. the last operation, when there was one -----------------------------------------------
  if (result) aside.append(resultsBlock(result));

  // ---- 4. adding -------------------------------------------------------------------------------
  const area = el('textarea', {
    class: 'input composer-input',
    rows: '3',
    placeholder: 'one@agency.test\nanother@agency.test',
    'aria-label': 'Accounts to add, one per line'
  });
  const addButton = button('Add accounts', { variant: 'primary', size: 'sm', iconName: 'plus', disabled: true });
  /** Nothing typed, nothing to add: the button states the truth before the click, not after it. */
  const syncAdd = () => {
    addButton.disabled = !connected || area.value.trim() === '';
  };
  area.addEventListener('input', syncAdd);
  addButton.addEventListener('click', async () => {
    const value = area.value.trim();
    if (!value) return;
    setBusy(addButton, true, { label: 'Adding' });
    await onAdd(value);
  });
  syncAdd();

  aside.append(
    el(
      'section',
      { class: 'composer', 'aria-label': 'Add accounts to the audience' },
      el(
        'div',
        { class: 'composer-head' },
        el('h3', { class: 'block-title', text: 'Add accounts' }),
        el('p', {
          class: 'state-msg',
          text: 'One address per line, or separated by commas, semicolons or spaces. Existing accounts are kept.'
        })
      ),
      area,
      el('div', { class: 'composer-foot' }, addButton)
    )
  );


  // ---- 5. who is admitted ----------------------------------------------------------------------
  const listHost = el('div', { class: 'roster' });
  const selectionNode = el('span', { class: 'roster-summary', role: 'status' });
  const removeButton = button('Remove selected', { variant: 'danger', size: 'sm', disabled: true });
  const clearButton = button('Clear', { size: 'sm', disabled: true });
  const selectAllButton = button('Select all', { size: 'sm', disabled: !connected || members.length === 0 });

  /** The rows matching the search, in the server's order. */
  const visibleMembers = () => (query ? members.filter((email) => String(email).toLowerCase().includes(query)) : members);

  /** What the selection says — the summary line and the two bulk controls, IN PLACE. */
  function paintSelection() {
    const chosen = selected.size;
    const label = removeButton.querySelector('.btn-label');
    if (label) label.textContent = chosen ? `Remove ${chosen}` : 'Remove selected';
    removeButton.disabled = chosen === 0 || !connected;
    clearButton.disabled = chosen === 0;
    selectionNode.textContent = members.length ? `${chosen} of ${members.length} selected` : '';
  }

  /** The roster itself: shared selectable rows, or the shared empty state when there is nothing to show. */
  function paintRoster() {
    if (members.length === 0) {
      replace(
        listHost,
        emptyState({
          title: 'No accounts admitted yet',
          message:
            configured && connected
              ? 'Add the first address above. An admitted account may sign in while the OAuth application is in Testing.'
              : 'Once Google is configured and connected, the accounts you admit appear here.',
          iconName: 'account',
          action:
            configured && connected
              ? button('Add the first account', { size: 'sm', onclick: () => area.focus() })
              : null
        })
      );
    } else {
      const shown = visibleMembers();
      replace(
        listHost,
        shown.length
          ? shown.map((email) =>
              selectRow({
                id: email,
                title: email,
                subtitle: domainOf(email),
                checked: selected.has(email),
                onToggle: (on) => {
                  if (on) selected.add(email);
                  else selected.delete(email);
                  paintSelection();
                }
              }).root
            )
          : el('p', { class: 'state-msg', text: 'No account matches that search.' })
      );
    }
    paintSelection();
  }

  const search = input({ type: 'search', placeholder: 'Search accounts' });
  search.setAttribute('aria-label', 'Search the audience');
  search.addEventListener('input', () => {
    query = search.value.trim().toLowerCase();
    paintRoster();
  });

  selectAllButton.addEventListener('click', () => {
    for (const email of visibleMembers()) selected.add(email);
    paintRoster();
  });
  clearButton.addEventListener('click', () => {
    selected.clear();
    paintRoster();
  });
  removeButton.addEventListener('click', async () => {
    const chosen = [...selected];
    if (chosen.length === 0) return;
    const confirmed = await confirmModal(
      'Remove from the audience',
      `Remove ${chosen.length} account${chosen.length === 1 ? '' : 's'} from the audience? They will no longer be authorized as Testing audience users: ${chosen.join(', ')}. No other account is affected.`,
      { confirmLabel: 'Remove', danger: true }
    );
    if (!confirmed) return;
    setBusy(removeButton, true, { label: 'Removing' });
    await onRemove(chosen);
  });

  const rosterBlock = el(
    'section',
    { class: 'roster-block', 'aria-label': 'Accounts admitted to the audience' },
    el(
      'div',
      { class: 'roster-head' },
      el('div', { class: 'roster-heading' }, el('h3', { class: 'block-title', text: 'Current audience' }), selectionNode),
      el('div', { class: 'roster-tools' }, selectAllButton, clearButton, removeButton)
    ),
    el('div', { class: 'roster-search' }, search),
    listHost
  );
  paintRoster();


  // ---- 6. what changed -------------------------------------------------------------------------
  const activityHost = el('ol', { class: 'activity', 'aria-label': 'Audience changes' });
  const paintActivity = () => {
    const shown = operation === 'all' ? entries : entries.filter((entry) => entry.operation === operation);
    replace(
      activityHost,
      shown.length === 0
        ? el(
            'li',
            { class: 'activity-row is-empty' },
            el('span', {
              class: 'state-msg',
              text: operation === 'all' ? 'No audience changes yet.' : 'No change of that kind yet.'
            })
          )
        : shown.map((entry) =>
            el(
              'li',
              { class: 'activity-row' },
              el('span', { class: 'activity-when mono', text: fmtAgo(entry.at), title: fmtDate(entry.at) }),
              el('span', { class: 'activity-op', text: entry.operation === 'remove' ? 'Removed' : 'Added' }),
              el('span', { class: 'activity-count mono', text: `${entry.succeeded}/${entry.requested}` }),
              statusBadge(
                entry.status,
                entry.status === 'success' ? 'success' : entry.status === 'partial' ? 'warning' : 'error'
              )
            )
          )
    );
  };

  const operationFilter = createDropdown({
    label: 'Show',
    options: [
      { value: 'all', label: 'Every change' },
      { value: 'add', label: 'Additions' },
      { value: 'remove', label: 'Removals' }
    ],
    value: 'all',
    onChange: (value) => {
      operation = value;
      paintActivity();
    }
  });

  const activityBlock = el(
    'section',
    { class: 'activity-block', 'aria-label': 'Audience activity' },
    el('div', { class: 'activity-head' }, el('h3', { class: 'block-title', text: 'Activity' }), operationFilter.root),
    activityHost
  );
  paintActivity();

  // THE GRID: the aside and the roster share a row, the log runs underneath them.
  body.append(el('div', { class: 'audience-grid' }, aside, rosterBlock), activityBlock);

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


// ---- the last operation, and what a configuration change meant --------------------------------

/** The words one per-address outcome is shown with. */
const OUTCOME_LABEL = {
  added: 'Added',
  removed: 'Removed',
  already_present: 'Already present',
  already_absent: 'Already absent',
  rejected: 'Rejected',
  failed: 'Failed'
};

/**
 * The result of the last audience operation: its status, the verified count, and every address's outcome.
 *
 * It is the one part of this page that reports a CHANGE rather than a state, so it sits above the roster and
 * is marked when it arrives (`motion.flash`) instead of appearing silently between two lists.
 */
function resultsBlock(result) {
  const passed = result.ok === true;
  const status = result.status ?? (passed ? 'success' : 'failed');
  const tone = status === 'success' ? 'success' : status === 'partial' ? 'warning' : 'error';
  const outcomes = Array.isArray(result.outcomes) ? result.outcomes : [];
  const hasCount = passed && typeof result.count === 'number';

  return el(
    'section',
    { class: 'results-block audience-results', 'aria-label': 'Result of the last audience change' },
    el(
      'div',
      { class: 'results-head' },
      el('h3', { class: 'block-title', text: 'Results' }),
      statusBadge(status, tone),
      hasCount
        ? el('span', {
            class: 'state-msg',
            text: `The audience is now ${result.count} of ${result.limit ?? '\u2014'}.`
          })
        : null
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

