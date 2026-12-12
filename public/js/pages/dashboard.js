/**
 * Dashboard — what this client is doing, at a glance.
 *
 * COMPOSITION. A strip of five numbers, then the two halves the page is really about — Runtime beside
 * Recent Runs — and finally Connections as a full-width band of three parallel facts. The previous
 * version stacked Connections under Runtime, which left one column long and the other empty the moment
 * Recent Runs had nothing to show; a band fixes the ragged column and reads better.
 *
 * IT UPDATES ITSELF. There is no refresh button: the shell polls the runtime into the shared store, so
 * this page subscribes to that store and repaints when it changes. One timer for the whole panel, and
 * the subscription detaches itself as soon as the view it paints into is gone.
 */

import { store } from '../core/state.js';
import { navigate } from '../core/router.js';
import { el, replace, kv } from '../core/ui.js';
import { statusBadge, fmtAgo, fmtDate, short } from '../core/format.js';
import { pageHeader, pageColumns, column, panel, metricRow, recordCard } from '../components/card.js';
import { pagination, pageOf } from '../components/pagination.js';
import { loadingState, errorState, emptyState } from '../components/states.js';

/** A value that may be missing, rendered honestly. */
const text = (value) => (value === null || value === undefined || value === '' ? 'Unavailable' : String(value));

/** The update stream speaks in internal names; a person reads a state. */
const streamLabel = (state) =>
  state === 'live' ? 'Live' : state === 'retrying' ? 'Reconnecting' : state === 'closed' ? 'Stopped' : 'Idle';

/**
 * THE MAILBOX CARD REPORTS AUTHENTICATION, AND NOTHING ELSE.
 *
 * Two words, and no third: `Access` when this installation holds at least one usable Google authorization,
 * `Denied` when it holds none. What is deliberately NOT on the card: whether a mailbox is connected right
 * now, which address it is, how many profiles are authorized, or when anything was last polled — all of that
 * is operational detail that made the card read like a health check instead of an answer.
 *
 * WHERE THE ANSWER COMES FROM (`/api/gmail/status`, the same document the shell already keeps): the runtime
 * reports `connected` after asking every profile's stored authorization whether it is still usable — so
 * `connected: true` means a token exists and can be refreshed, which is exactly what "this client may read
 * mail" means. `configured: false` (no agency OAuth application) makes `connected` false as well, so an
 * unconfigured installation reads `Denied` for the right reason: nothing has been granted.
 *
 * THE GAP, stated rather than papered over: the document does not distinguish "never authorized" from
 * "authorization revoked or expired beyond refresh" — both are `connected: false`, hence `Denied`. That is a
 * truthful answer to the authentication question either way; the per-profile reason lives on Profiles, where
 * it can be acted on.
 */
function describeMailboxAccess(mailbox) {
  const granted = mailbox?.connected === true;
  return granted
    ? { state: 'Access', badge: statusBadge('access', 'success') }
    : { state: 'Denied', badge: statusBadge('denied', 'warning') };
}


export default {
  title: 'Dashboard',

  async render(root) {
    root.append(
      pageHeader({
        eyebrow: 'Client',
        title: 'Dashboard',
        desc: 'The runtime, the account it is signed in as, and what it is running. It keeps itself up to date.'
      })
    );

    const strip = el('div', { class: 'status-strip' });
    const body = el('div', { class: 'page-stack' }, loadingState('Reading the runtime\u2026'));
    root.append(strip, body);

    let page = 0;

    /** What each region last rendered, so a repaint can be skipped entirely. */
    let bodyMark = '';
    let stripMark = '';

    /**
     * THE RUNTIME CLOCK, as one text node. It is the only value that changes on every poll, so keeping
     * it out of both signatures is what stops the page flashing every six seconds.
     */
    const localTimeNode = el('span');

    /**
     * Repaints ONLY the regions whose inputs moved.
     *
     * The page is a pure function of the store's documents, so the guard is a signature of exactly what
     * those regions render. A poll that changed nothing — or changed only the runtime's clock — touches
     * nothing at all, and the clock itself is ONE text node updated in place.
     */
    function paint() {
      const { status, sessions, payloads, proxies, gmail } = store.data;

      if (!status) {
        // A recovery must be able to repaint, so the marks are forgotten with the data.
        stripMark = '';
        bodyMark = '';
        replace(strip);
        replace(
          body,
          errorState({
            title: 'The runtime did not answer',
            message: 'This information is unavailable right now.',
            onRetry: () => store.refresh()
          })
        );
        return;
      }

      const counts = sessions?.counts ?? {};
      const runs = sessions?.runs?.counts ?? {};
      const payload = status.payload ?? {};
      // ONE DOCUMENT: `/api/status` carries the payload's CURATED status (installed, version, ready, a safe
      // sentence). The per-version inventory it used to publish is gone, so nothing here reads an id or a list.
      const payloadStatus = payload;
      const proxyList = proxies?.proxies ?? [];
      const proxyState = status.proxy ?? {};
      const mailbox = gmail?.gmail ?? {};
      const mailboxAccess = describeMailboxAccess(mailbox);
      const runList = sessions?.runs?.sessions ?? [];
      const slice = pageOf(runList, page, 3);
      page = slice.page;

      // THE CLOCK IS LIVE TEXT. It moves on every poll, so it is the ONE thing updated every time — and
      // it is never a reason to rebuild a panel.
      const clock = fmtDate(status.time);
      if (localTimeNode.textContent !== clock) localTimeNode.textContent = clock;

      // ---- the five numbers ------------------------------------------------------------------
      const nextStripMark = [
        counts.total,
        counts.open,
        runs.recorded,
        runs.failed,
        payloadStatus.version,
        payload.ready,
        proxyList.length,
        proxyState.enabled,
        mailbox.connected,
        mailbox.email
      ].join('|');

      if (nextStripMark !== stripMark) {
        stripMark = nextStripMark;
        replace(
          strip,
          metricRow([
            { label: 'Sessions', value: counts.total ?? 0, sub: `${counts.open ?? 0} open` },
            { label: 'Runs', value: runs.recorded ?? 0, sub: `${runs.failed ?? 0} failed` },
            {
              label: 'Payload',
              value: payloadStatus.version ?? 'None',
              sub: payload.ready ? 'Ready' : 'Not ready',
              tone: payload.ready ? 'accent' : 'alert'
            },
            { label: 'Proxies', value: proxyList.length, sub: `${proxyState.enabled ?? 0} enabled` },
            { label: 'Mailbox', value: mailbox.connected ? 'Connected' : 'Not connected', sub: mailbox.email ?? '' }
          ])
        );
      }

      // ---- the two columns and the connection band -------------------------------------------
      const nextBodyMark = JSON.stringify([
        status.service,
        status.version,
        status.account?.state ?? null,
        payload.ready,
        payload.listening === true,
        payloadStatus.version ?? null,
        proxyList.length,
        proxyState.enabled ?? 0,
        proxyState.selected ?? null,
        mailboxAccess.state,
        runList.map((run) => [run.id, run.state, run.startedAt, run.url, run.pageId]),
        slice.page,
        slice.pages,
        slice.total
      ]);

      // NOTHING IN THIS REGION MOVED: not one node is touched.
      if (nextBodyMark === bodyMark) return;
      bodyMark = nextBodyMark;

      replace(
        body,
        pageColumns(
          column(
            panel({
              title: 'Runtime',
              desc: 'The process serving this page and what it is holding.',
              accent: true,
              content: kv([
                ['Service', text(status.service)],
                ['Version', text(status.version)],
                ['Account', statusBadge(status.account?.state ?? 'unknown')],
                ['Payload Gate', payload.ready === true ? statusBadge('ready', 'success') : statusBadge('not ready', 'warning')],
                ['Updates', text(streamLabel(payload.stream?.state))],
                // The live clock: one node, updated by `paint()` without rebuilding this panel.
                ['Local Time', localTimeNode]
              ])
            })
          ),
          column(
            panel({
              title: 'Recent Runs',
              desc: 'The last runs this client recorded, newest first.',
              actions: [el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Sessions', onclick: () => navigate('/sessions') })],
              content: runList.length
                ? el(
                    'div',
                    { class: 'record-list' },
                    slice.items.map((run) =>
                      recordCard({
                        iconName: 'sessions',
                        title: run.pageId ? `Page ${run.pageId}` : short(run.id, 14),
                        subtitle: run.url ? short(run.url, 46) : 'No address recorded',
                        status: statusBadge(run.state ?? 'unknown'),
                        fields: [
                          ['Session', short(run.id, 16)],
                          ['Started', fmtAgo(run.startedAt)]
                        ]
                      })
                    ),
                    pagination({
                      page: slice.page,
                      pages: slice.pages,
                      total: slice.total,
                      label: 'runs',
                      onPage: (next) => {
                        page = next;
                        paint();
                      }
                    })
                  )
                : emptyState({
                    title: 'No runs yet',
                    message: 'A run starts when a session is started on a page the payload declares.',
                    iconName: 'sessions'
                  })
            })
          )
        ),
        panel({
          title: 'Connections',
          desc: 'What this client is attached to. Open the owning page to change it.',
          content: el('div', { class: 'connection-grid' }, [
            connection('Payload', payload.ready === true ? 'Ready' : 'Not ready', payload.ready ? statusBadge('ready', 'success') : statusBadge('not ready', 'warning'), payloadStatus.version ?? 'No payload installed', () => navigate('/payload')),
            connection(`${proxyList.length} proxies`, `${proxyState.enabled ?? 0} enabled`, proxyList.length ? statusBadge('ready', 'success') : statusBadge('none', 'idle'), proxyState.selected ? 'A default is set' : 'No default selected', () => navigate('/proxies')),
            connection('Mailbox', mailboxAccess.state, mailboxAccess.badge, 'Google authorization', () => navigate('/profiles'))
          ])
        })
      );
    }

    /** One connection: what it is, how it stands, and the page that owns it. */
    function connection(title, state, badge, detail, go) {
      return el(
        'div',
        { class: 'record-card' },
        el(
          'div',
          { class: 'record-head' },
          el('div', { class: 'record-heading' }, el('h3', { class: 'record-title', text: title }), el('p', { class: 'record-subtitle', text: detail })),
          el('div', { class: 'record-status' }, badge)
        ),
        el(
          'div',
          { class: 'record-actions' },
          el('span', { class: 'record-state', text: state }),
          el('button', { class: 'btn btn-ghost btn-sm', type: 'button', text: 'Open', onclick: go })
        )
      );
    }

    await store.refresh();
    paint();

    // Auto-update: the store is the only source, and the listener detaches itself when the view is gone.
    // ONLY the documents this page renders can make it repaint: an unrelated write costs it nothing.
    const RENDERED = new Set(['status', 'sessions', 'payloads', 'proxies', 'gmail']);
    const unsubscribe = store.subscribe((_, { changed } = { changed: [] }) => {
      if (!body.isConnected) {
        unsubscribe();
        return;
      }
      if (changed.length > 0 && !changed.some((key) => RENDERED.has(key))) return;
      paint();
    });
  }
};


