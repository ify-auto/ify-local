/**
 * Account — the agency account this client signed in as.
 *
 * THREE sections in two columns: Authentication (which also carries the Profile ID), then Agency, then
 * Status — in that order. It describes the ACCOUNT, never the device and never the profile's configuration —
 * that is Profiles. The Owner and Profile panels were removed from the page; their records and relationships
 * were not touched, and the states they reported are still listed under Status.
 *
 * NO MAIN-SERVER CONFIGURATION HERE (§5.1). The runtime's base address, how it was resolved and the
 * environment knobs behind it are developer information: they live on Settings/Diagnostics, where a
 * developer looks, and never in front of an ordinary user.
 *
 * Every field is a field the server actually returns. Where the contract publishes nothing (a plan, a
 * quota, a remaining count), the section says so instead of inventing a number (§5.7).
 */

import { store } from '../core/state.js';
import { api } from '../core/api.js';
import { confirmDelete, formModal } from '../core/dialog.js';
import { ok } from '../core/notify.js';
import { el, input, replace } from '../core/ui.js';
import { pageHeader, pageColumns, column, panel } from '../components/card.js';
import { statusBadge, fmtDate, short } from '../core/format.js';
import { loadingState, unavailableState } from '../components/states.js';

const yesNo = (value) => (value === true ? 'Yes' : value === false ? 'No' : 'Unavailable');

/** One labelled row; a missing value says so instead of rendering `null`. */
const row = (label, value) => [label, value === null || value === undefined || value === '' ? 'Unavailable' : value];

export default {
  title: 'Account',

  async render(root) {
    root.append(
      pageHeader({ eyebrow: 'Client', title: 'Account', desc: 'The agency account this client is signed in as, and what it is allowed to do.' })
    );

    const body = el('div', {}, loadingState('Reading the account\u2026'));
    root.append(body);
    await store.refresh();

    // The agency's Google application is its own read: it is not part of the account contract, and it is
    // configured here because it belongs to the AGENCY, not to any profile.
    const agency = await readAgency();

    const account = store.data.auth?.account ?? null;
    if (!account) {
      replace(
        body,
        unavailableState({
          title: 'The account is unavailable',
          message: 'This information is unavailable right now.',
          onRetry: () => this.render(root)
        })
      );
      return;
    }

    replace(
      body,
      pageColumns(
        column(
          // 1. AUTHENTICATION — and, because it is an identity fact, the profile this account was authorized
          // for. The ID is the one the server reports (`account.profileId`): never generated here, and never
          // inferred from a label.
          panel({
            title: 'Authentication',
            desc: 'How this client proves it may act for the account.',
            accent: true,
            content: kvRows([
              row('Access', statusBadge(account.keyStatus ?? 'unknown')),
              row(
                'Profile ID',
                account.profileId ? el('span', { class: 'mono', text: account.profileId }) : 'Unavailable'
              ),
              row('Registered', yesNo(account.registered)),
              row('Checked', fmtDate(account.lastCheckedAt)),
              row('Identity', account.clientId ? el('span', { class: 'mono', text: short(account.clientId, 16) }) : 'Unavailable')
            ]),
            footer: el('p', { class: 'state-msg', text: 'The access key itself is never displayed.' })
          })
        ),
        column(
          // 2. AGENCY, then 3. STATUS. Those two sections carried their own content untouched; the OWNER and
          // PROFILE panels that used to sit here are gone from the page, and neither record nor relationship
          // was touched — `Owner Status` and `Profile Status` are still reported below, where they always were.
          agencyPanel(agency),
          panel({
            title: 'Status',
            desc: 'The authorization as a whole.',
            content: kvRows([
              row('State', statusBadge(account.state ?? 'unknown')),
              row('Connection', account.connection === 'connected' ? statusBadge('connected', 'success') : statusBadge('disconnected', 'idle')),
              row('Key Status', statusBadge(account.keyStatus ?? 'unknown')),
              row('Key Expires', fmtDate(account.keyExpires)),
              row('Profile Status', statusBadge(account.profileStatus ?? 'unknown')),
              row('Owner Status', statusBadge(account.ownerStatus ?? 'unknown'))
            ]),
            footer: account.lastError
              ? el('p', { class: 'state-msg', text: 'The last check did not succeed. Try again from the Login screen.' })
              : null
          })
        )
      )
    );
  }
};

/** A definition list from `[label, value]` rows, in the same shape the cards use. */

// ---- the agency's Google OAuth application ------------------------------------

/** Reads the agency configuration; a failure is REPORTED as unavailable, never invented. */
async function readAgency() {
  try {
    const answer = await api.get('/api/agency/oauth');
    return answer?.agency ?? null;
  } catch {
    return null;
  }
}

/**
 * THE AGENCY SECTION — one Google DESKTOP OAuth application for the whole agency.
 *
 * WHY IT LIVES HERE AND NOT ON A PROFILE: a Desktop client identifies the APPLICATION the agency
 * registered at Google; a profile is an ACCOUNT that application may read. Configuring the application
 * once here is what lets profile A be a@gmail.com and profile B b@gmail.com against the same consent
 * screen, and it is why a profile no longer has a credential form at all.
 *
 * TWO FIELDS, AND WHY THE SECOND IS THERE. A Desktop client has an id and a secret (Google ships both
 * in the client's JSON). The secret is not confidential, but Google's TOKEN ENDPOINT requires it: a
 * request without it is answered `invalid_request` — the failure this panel exists to prevent. So the
 * secret is collected, sealed on this machine and reported back only as "stored"; correcting the id
 * leaves it alone. There is STILL no redirect URI to register: the callback is a loopback port chosen
 * at run time.
 *
 * A REPLACED WEB CONFIGURATION IS REPORTED. When an installation upgrades from the Web Application
 * implementation, the stored Web client is removed (never silently reused) and the section says which
 * client to create instead.
 */
function agencyPanel(agency) {
  const slot = el('div', { class: 'page-stack' });
  paint(agency);

  function paint(current) {
    const configured = current?.configured === true;
    const problem = current?.problem ?? null;
    const secretStored = current?.secretStored === true;

    replace(
      slot,
      panel({
        title: 'Agency',
        desc: 'Configuration that belongs to the agency and is shared by every profile on this machine.',
        accent: true,
        actions: [
          el('button', {
            class: 'btn btn-sm btn-primary',
            type: 'button',
            text: configured ? 'Update' : 'Configure',
            onclick: () => openAgencyDialog(current)
          }),
          current?.clientId
            ? el('button', {
                class: 'btn btn-sm btn-danger',
                type: 'button',
                text: 'Remove',
                onclick: () => removeAgency()
              })
            : null
        ].filter(Boolean),
        content: kvRows([
          [
            'Google OAuth',
            configured && secretStored && problem === null
              ? statusBadge('configured', 'success')
              : problem === 'client_secret_missing'
                ? statusBadge('secret required', 'warning')
                : problem === 'secret_unreadable'
                  ? statusBadge('secret unreadable', 'warning')
                  : problem === 'desktop_client_required'
                    ? statusBadge('Desktop client required', 'warning')
                    : statusBadge('not configured', 'idle')
          ],
          ['Application type', 'Desktop app (loopback callback, PKCE S256)'],
          ['Client ID', current?.clientId ? el('span', { class: 'mono', text: short(current.clientId, 34) }) : 'Unavailable'],
          ['Client secret', secretStored ? 'Stored on this machine' : 'Not stored'],
          ['Authorized redirect URI', 'chosen at run time'],
          ['Updated', current?.updatedAt ? fmtDate(current.updatedAt) : 'Unavailable']
        ]),
        footer: el('p', {
          class: 'state-msg',
          text:
            problem === 'desktop_client_required'
              ? 'The previous Web Application client was removed because a Desktop client is a different registration. Create a Desktop app OAuth client in the Google Cloud console and enter its Client ID and Client secret. Connected profiles keep their stored authorizations.'
              : problem === 'secret_unreadable'
                ? 'The stored secret cannot be opened (its key file is missing or was replaced). Enter the Desktop client secret again.'
                : problem === 'client_secret_missing'
                  ? "Google's token endpoint requires the Desktop client's secret. Paste it here — it is in the client's downloaded JSON — or connecting a profile will be refused."
                  : 'The id and the secret are sealed on this machine and never shown again; the secret is not confidential, Google just requires it at the token endpoint. Profiles connect their own Google account on Profiles > Auth.'
        })
      })
    );
  }

  /** The dialog: the client id, and a secret that may be left blank to keep the stored one. */
  function openAgencyDialog(current) {
    const clientId = input({
      value: current?.clientId ?? '',
      placeholder: 'xxxxx.apps.googleusercontent.com',
      mono: true
    });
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
        el(
          'div',
          { class: 'field' },
          el('label', { text: 'Google Desktop client id' }),
          clientId,
          el('p', { class: 'field-hint', text: 'Ends with .apps.googleusercontent.com.' })
        ),
        el(
          'div',
          { class: 'field' },
          el('label', { text: 'Google Desktop client secret' }),
          secret,
          el('p', {
            class: 'field-hint',
            text: current?.secretStored
              ? 'The stored secret is never shown. Leave this blank to keep it — a NEW client id needs its own secret.'
              : "From the client's downloaded JSON. Google requires it at the token endpoint; it is sealed on this machine."
          })
        )
      ],
      run: async () => {
        const saved = await api.put('/api/agency/oauth', {
          clientId: clientId.value.trim(),
          clientSecret: secret.value.trim()
        });
        if (saved?.ok !== true) throw new Error(saved?.message ?? 'The configuration could not be saved.');

        ok('Google OAuth saved', impactText(saved.impact, saved.secretChanged === true));
        paint(saved.agency);
      }
    });
  }

  /** Removes the application. Profile authorizations are KEPT, and become unusable — which is reported. */
  async function removeAgency() {
    const confirmed = await confirmDelete({
      title: 'Remove Google OAuth',
      what: 'The agency Google Desktop OAuth client id',
      detail:
        'Profiles keep their stored authorizations and nothing is deleted, but no mailbox can be read until a client id is configured again.',
      confirmLabel: 'Remove'
    });
    if (!confirmed) return;

    const removed = await api.del('/api/agency/oauth');
    if (removed?.ok !== true) throw new Error(removed?.message ?? 'The configuration could not be removed.');

    ok('Google OAuth removed', impactText(removed.impact));
    paint(removed.agency);
  }

  return slot;
}

/**
 * What an agency configuration change did, in one sentence.
 *
 * There is one kind of change that matters for stored tokens: a DIFFERENT client id makes them unusable
 * (Google binds a refresh token to the client that requested it), so those profiles must reconnect. A
 * new secret for the SAME client changes nothing — Google only sees it at the token endpoint — so it is
 * reported as such instead of sending an operator through a consent screen for nothing.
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

/** A definition list from `[label, value]` rows, in the same shape the cards use. */
function kvRows(rows) {
  return el(
    'dl',
    { class: 'record-fields' },
    rows.flatMap(([label, value]) => [el('dt', { text: label }), el('dd', {}, value)])
  );
}



