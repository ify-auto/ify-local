/**
 * Payload — what was downloaded, verified and stored, and whether it may run.
 *
 * A payload is READY because the pipeline's gate says so, never because a manifest file exists; the
 * `ready`/`blocked`/`reason` fields shown here are that gate's own answer. The server chooses the
 * version and the upstream SOCKET announces it, so the only action is "re-check".
 */

import { api } from '../core/api.js';
import { store } from '../core/state.js';
import { el, kv, replace } from '../core/ui.js';
import { statusBadge, fmtDate, fmtAgo } from '../core/format.js';
import { pageHeader, panel, recordCard } from '../components/card.js';
import { actionButton } from '../components/form.js';
import { dataTable } from '../components/table.js';
import { loadingState, errorState } from '../components/states.js';

const text = (value) => (value === null || value === undefined || value === '' ? '\u2014' : String(value));

/**
 * THE UPSTREAM CONNECTION, IN WORDS A PERSON READS.
 *
 * The socket reports one of `idle | connecting | open | retrying | stopped` — the same closed set the
 * payload state normaliser accepts (`src/payload/state.js`). EVERY one of them is named here. A partial
 * ternary used to fall through to "Idle", which described a live connection as doing nothing and made a
 * working client look like a broken one.
 */
const STREAM_STATES = Object.freeze({
  idle: { label: 'Idle', tone: 'idle' },
  connecting: { label: 'Connecting', tone: 'warning' },
  open: { label: 'Connected', tone: 'success' },
  retrying: { label: 'Reconnecting', tone: 'warning' },
  stopped: { label: 'Stopped', tone: 'idle' }
});

/** The readable form of one socket state; an unknown state is reported, never silently mislabelled. */
const describeStream = (state) =>
  STREAM_STATES[state] ?? { label: 'Unknown', tone: 'warning' };

/** The update socket speaks in internal names; a person reads a state. */
const streamLabel = (state) => describeStream(state).label;

export default {
  title: 'Payload',

  async render(root) {
    root.append(
      pageHeader({
        eyebrow: 'Delivery',
        title: 'Payload',
        desc: 'Payloads this client has fetched, verified against the signing key, and stored on disk.',
        actions: [
          actionButton('Re-check payload', {
            kind: 'primary',
            run: async () => {
              await api.post('/api/payloads/refresh', {});
              await paint();
            }
          })
        ]
      })
    );

    const body = el('div', { class: 'page-stack' });
    root.append(body);

    await paint();

    async function paint() {
      // THE LOADING STATE IS FOR A PAGE WITH NOTHING TO SHOW: a re-read after an action keeps the panel
      // that is already correct, so the page never blinks back to a spinner.
      if (!body.childElementCount) replace(body, loadingState('Reading the payload state\u2026'));

      let document = null;
      try {
        document = await api.get('/api/payloads');
      } catch (error) {
        replace(
          body,
          errorState({
            title: 'The payload inventory could not be read',
            message: error?.message ?? 'the request failed',
            method: 'GET',
            path: '/api/payloads',
            onRetry: () => paint()
          })
        );
        return;
      }

      const status = document.status ?? {};
      const versions = Array.isArray(document.payloads) ? document.payloads : [];
      const stream = status.stream ?? {};

      replace(
        body,
        panel({
          title: 'Active payload',
          desc: 'The version the runtime would run right now, and the gate that decides it.',
          accent: true,
          content: [
            recordCard({
              iconName: 'payload',
              title: text(status.payloadId),
              subtitle: status.ready === true ? 'Verified and ready to run' : text(status.reason),
              status: status.ready === true ? statusBadge('ready', 'success') : statusBadge(status.blocked ?? 'not ready', 'warning'),
              fields: [
                ['Version', text(status.version)],
                ['Verified', fmtDate(status.verifiedAt)],
                ['Signing Key', text(status.keyId)],
                ['Last Check', status.lastCheckAt ? fmtAgo(status.lastCheckAt) : 'Unavailable'],
                ['Updates', streamLabel(stream.state)],
                ...(status.pendingUpdate ? [['Pending Update', text(status.pendingUpdate)]] : []),
                ...(status.integrity ? [['Integrity', text(status.integrity)]] : [])
              ]
            }),
            status.lastError
              ? el('div', { class: 'notice is-error', text: status.lastError.message ?? 'The last check did not succeed.' })
              : null,
            el('div', {
              class: 'notice',
              text: 'Ready means the gate agreed: signature, script hashes, manifest and the stored files all match.'
            })
          ]
        }),

        panel({
          title: 'Installed versions',
          desc: 'Every version this client has verified and kept. Older versions stay while the rollback and compatibility rules need them.',
          content: dataTable({
            label: 'Installed versions',
            maxHeight: '300px',
            columns: [
              { key: 'version', label: 'Version', render: (row) => el('span', { class: 'mono', text: text(row.version) }) },
              { key: 'engine', label: 'Engine', render: (row) => text(row.engine) },
              { key: 'keyId', label: 'Key', render: (row) => text(row.keyId) },
              {
                key: 'scriptNames',
                label: 'Scripts',
                render: (row) => (Array.isArray(row.scriptNames) ? row.scriptNames.join(', ') : text(row.scriptNames))
              },
              { key: 'hashCount', label: 'Hashes', render: (row) => text(row.hashCount) },
              { key: 'verifiedAt', label: 'Verified', render: (row) => fmtDate(row.verifiedAt) },
              { key: 'activatedAt', label: 'Activated', render: (row) => fmtDate(row.activatedAt) }
            ],
            rows: versions,
            empty: {
              title: 'No payload is stored yet',
              message: 'Sign in and let the runtime fetch the payload your account is assigned.'
            }
          })
        }),

        panel({
          title: 'Synchronisation',
          desc: 'How this client learns about a new version: one authenticated WebSocket to the main server, reopened with backoff. The server announces; this client fetches, verifies and stores.',
          content: [
            kv([
              ['Connection', statusBadge(describeStream(stream.state).label, describeStream(stream.state).tone)],
              ['Reconnects', text(stream.reconnects)],
              ['Last event', stream.lastEventAt ? `${fmtDate(stream.lastEventAt)} (${fmtAgo(stream.lastEventAt)})` : '\u2014'],
              ['Connection error', text(stream.error)],
              ['Selected payload', text(store.data.status?.payload?.payloadId)]
            ]),
            el('div', {
              class: 'notice',
              text: 'The server chooses the version; the client never asks for one. A notification carries no payload — it only says what is active, and this client fetches it through the same authenticated route, verifies it, and only then injects it into a session browser.'
            })
          ]
        })
      );
    }
  }
};




