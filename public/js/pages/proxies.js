/**
 * Proxies — the egress RACK: one pool, its slots, and the list that replaces it.
 *
 * THE PAGE IS THREE BANDS, and they are read in the order an operator thinks about egress:
 *
 *   1. THE RACK   one slot per stored proxy, in the order it was added. A slot is LIT while a running
 *                 session is out through it, hollow while it is idle, and dim while it is switched off; the
 *                 default carries a bar. Beside it, four counts and the schemes actually present.
 *   2. THE REGISTER one dense row per proxy — identity, address in mono, who holds it, its credential — with
 *                 its own actions. A proxy is still ONE RECORD AS ONE CARD (`card-shell`), laid out as a row.
 *   3. THE COMPOSER  the write path: choose the format of the lines, paste the complete list, replace.
 *
 * WHY THE ORDER. The pool's STATE is what an operator comes for; the write path is rare and destructive, so
 * it sits last and the page header's one action takes the operator to it.
 *
 * THE PROMISES THAT DO NOT CHANGE (they are the contract, not the layout):
 *
 *   - THE OPERATOR SAYS WHICH SHAPE THE DATA IS IN. The formats are the server's (`formats` on the list
 *     document), the textarea shows an example of the selected one, and the selection travels with the request;
 *   - A SUBMISSION REPLACES THE POOL: it is checked first (`…/replace/preview`, which writes nothing), then
 *     confirmed, then applied in one transaction — and the textarea is cleared only after the server says the
 *     replacement happened;
 *   - THE GRAMMAR IS THE BACKEND'S (`src/proxy/index.js#parsePastedList`): this page sends text + format and
 *     shows the line numbers and reasons that come back;
 *   - REMOVAL IS EXPLICIT (one proxy from its row, or all of them from the panel), asks first, names what goes
 *     and who is holding it, and is refused while a run is in flight;
 *   - THERE IS NO TEST ACTION AND NO HEALTH VERDICT. A proxy is a network endpoint: it is USED, not probed, so
 *     the rack shows reservation (who is out through it), never a "working" claim the backend did not make;
 *   - NO DEFAULT ACTION AND NO COUNT CAP: a session's egress is chosen on its own card, a payload's rotation is
 *     the proxy component's decision, and the pool grows as far as the operator wants;
 *   - A PASSWORD NEVER REACHES THIS PAGE (`hasPassword`, never the value, in copy or in a refusal).
 */

import { api, seg } from '../core/api.js';
import { confirmModal, openModal } from '../core/dialog.js';
import { ok, toast } from '../core/notify.js';
import { el, button } from '../core/ui.js';
import { statusBadge, fmtDate } from '../core/format.js';
import { enter, flash, reducedMotion } from '../core/motion.js';
import { pageHeader, panel } from '../components/card.js';
import { cardShell, cardHeading, cardFields } from '../components/card-shell.js';
import { createCardGallery } from '../components/gallery.js';
import { createDropdown } from '../components/dropdown.js';
import { actionButton, messageSlot, setMessage } from '../components/form.js';
import { loadingState, errorState, emptyState } from '../components/states.js';

const text = (value) => (value === null || value === undefined || value === '' ? '\u2014' : String(value));

/** The scheme a record really carries; `http` when the API did not publish one. */
const schemeOf = (row) => (typeof row?.scheme === 'string' && row.scheme ? row.scheme : 'http');

/**
 * THE ADDRESS a row shows: the scheme and the authority in mono, plus the credential MARKER — never a
 * credential. `host`/`port` are the authority; a record that published neither falls back to the line the API
 * returns, so a row can never render an empty address.
 */
function addressOf(row) {
  const authority = row.host && row.port ? `${schemeOf(row)}://${row.host}:${row.port}` : (row.line ?? row.url ?? '');
  return `${authority}${row.hasPassword ? '  (credential stored)' : ''}`;
}

/**
 * HOW MANY ROWS ONE PAGE HOLDS: `.proxy-gallery` is ONE column (css/pages.css), so this is a register page
 * rather than a grid of tiles, and `components/gallery.js` measures the columns the browser actually laid out.
 */
const PROXY_GALLERY = { minCard: 248, gap: 12, rowsPerPage: 6 };

/**
 * HOW MANY ROWS OF MARKS THE RACK SHOWS: three, and the rest of the pool is a page away.
 *
 * The COLUMNS are whatever the panel's width lays out (the shared gallery measures the grid it was given), so a
 * pool of six is one row and a pool of six hundred is still three rows — see `createRack`.
 */
const RACK_ROWS = 3;

/** The four states a slot can be in — the legend and the slot share them, so they can never disagree. */
const SLOT_STATES = Object.freeze({
  'in-use': { label: 'In use', title: 'a running session is out through this egress right now' },
  idle: { label: 'Idle', title: 'enabled, and no session is out through it' },
  disabled: { label: 'Disabled', title: 'stored but switched off' },
  default: { label: 'Default', title: 'the default egress for a session that does not choose its own' }
});

export default {
  title: 'Proxies',

  async render(root) {
    /** The page's ONE state: the last list document, plus the selected input format. */
    const state = { list: null, format: '' };

    /** The bands are built ONCE and patched afterwards: a re-read never rebuilds the page. */
    let rackView = null;
    let rackMark = '';
    let rackPainted = false;
    let listView = null;
    let gallery = null;
    let countNode = null;
    let selectedId = null;
    let replacement = null;

    const rackHost = el('div');
    const listHost = el('div', { class: 'page-stack' }, loadingState('Reading proxies\u2026'));
    const replacementHost = el('div');
    // THE WRITE PATH COMES FIRST: the composer, then the pool it fills, then the records in it.
    root.append(
      pageHeader({
        eyebrow: 'Network',
        title: 'Proxies',
        desc: 'The egress pool this machine hands to its sessions: how the list is replaced, what is stored, and who is out through it.',
        actions: [
          button('Paste a new pool', {
            variant: 'secondary',
            iconName: 'plus',
            title: 'put the cursor in the composer at the top of the page',
            onclick: () => {
              const area = replacement?.focus?.() ?? null;
              replacement?.panel?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'center' });
              if (replacement?.panel) flash(replacement.panel, 'accent');
              area?.focus?.();
            }
          })
        ]
      }),
      replacementHost,
      rackHost,
      listHost
    );

    await load();

    // ---- reading -------------------------------------------------------------

    /**
     * THE ONE READ, and it never blinks.
     *
     * A read that finds the same pool is a no-op: every band is built once, the gallery keeps every row whose
     * rendering is unchanged, and a transient failure leaves the last good list in place instead of replacing it
     * with an error the operator did not ask for.
     */
    async function load() {
      let answer = null;
      try {
        answer = await api.get('/api/proxies');
      } catch (error) {
        // Only a page with nothing to show gets the error state; a working list is never thrown away.
        if (!listView) {
          listHost.replaceChildren(
            errorState({
              title: 'Proxies could not be read',
              message: error?.message ?? 'the request failed',
              onRetry: () => load()
            })
          );
        }
        return;
      }

      state.list = answer;
      if (!state.format) {
        state.format = (answer?.formats ?? [])[0]?.id ?? '';
      }

      const first = !listView;
      if (first) {
        listView = listPanel();
        listHost.replaceChildren(listView);
        replacement = pastePanel(answer?.formats ?? []);
        replacementHost.replaceChildren(replacement.panel);
      }

      paintRack();
      paintList();
      replacement?.setCount(state.list?.proxies?.length ?? 0);

      // THE THREE BANDS ARRIVE IN READING ORDER, once: a re-read patches in place and animates nothing.
      if (first) enter([replacement.panel, rackHost.firstElementChild, listView].filter(Boolean));
    }

    // ---- the rack ------------------------------------------------------------

    /**
     * THE POOL AS A RACK — the page's one bright element.
     *
     * One slot per stored proxy, in the pool's own order. A slot is LIT (accent) while a running session is out
     * through it, hollow while it is idle, and dim while it is switched off; the default carries a bar under it.
     * Nothing here is a claim the backend did not make: "in use" comes from the reservations the API publishes
     * (`inUse` / `owners`), and NOTHING is said about health — a proxy is used, not probed.
     *
     * THE RACK IS PAGINATED BY THE SHARED CONTROL, THREE ROWS TO A PAGE. It is the same
     * `components/gallery.js` -> `components/pagination.js` pair every register uses: the columns are whatever the
     * panel's width actually lays out, so a pool of six is one row and a pool of six hundred is still three rows,
     * one page further on. The slot is a MARK, not a control — the rack is a picture, and the legend says what it
     * means.
     */
    function rackSlotMark(row) {
      const list = state.list ?? {};
      const held = Array.isArray(list.inUse) && list.inUse.includes(row.id);
      const owner = (list.owners ?? []).find((entry) => entry.proxyId === row.id) ?? null;
      return [
        row.id,
        held ? 'held' : row.enabled === true ? 'on' : 'off',
        row.id === (list.selected ?? null) ? 'default' : '',
        owner ? owner.sessionId ?? owner.ownerKey ?? 'held' : ''
      ].join('|');
    }

    /** ONE stored proxy as one slot: its state, its default bar, and a sentence for the pointer. */
    function rackSlotNode(row) {
      const list = state.list ?? {};
      const held = Array.isArray(list.inUse) && list.inUse.includes(row.id);
      const isDefault = row.id === (list.selected ?? null);
      // Named apart from the page's `state` on purpose: a local of the same name would be read here before it
      // exists, and the slot would never be painted at all.
      const slotState = held ? 'in-use' : row.enabled === true ? 'idle' : 'disabled';
      const owner = (list.owners ?? []).find((entry) => entry.proxyId === row.id) ?? null;
      const where = `${schemeOf(row)}://${row.host ?? '?'}:${row.port ?? '?'}`;
      return el('div', {
        class: `rack-slot is-${slotState}${isDefault ? ' is-default' : ''}`,
        title: `${where} — ${SLOT_STATES[slotState].label}${owner ? ` (${owner.sessionId ?? owner.ownerKey})` : ''}${
          isDefault ? ' · default' : ''
        }`
      });
    }


    /**
     * THE RACK, BUILT ONCE and patched afterwards: the four counts, the schemes and the slots are re-read from each
     * document, while the shared gallery keeps the page the operator is on and every slot whose mark did not change.
     */
    function createRack() {
      const tally = el('div', { class: 'pool-tally' });
      const schemes = el('ul', { class: 'rack-schemes', 'aria-label': 'Schemes in this pool' });

      // THE SHARED PAGINATION, three rows of marks to a page.
      const slots = createCardGallery({
        className: 'rack',
        pagerClassName: 'rack-pager',
        role: 'img',
        rowsPerPage: RACK_ROWS,
        label: 'proxies in the pool',
        key: (row) => row.id,
        signature: (row) => rackSlotMark(row),
        card: (row) => rackSlotNode(row)
      });

      const legend = el(
        'div',
        { class: 'rack-legend' },
        ['in-use', 'idle', 'disabled', 'default'].map((key) =>
          el(
            'span',
            { class: `rack-key is-${key}`, title: SLOT_STATES[key].title },
            el('span', { class: 'rack-key-mark', 'aria-hidden': 'true' }),
            el('span', { class: 'rack-key-label', text: SLOT_STATES[key].label })
          )
        )
      );

      const element = panel({
        title: 'The pool',
        // The panel states what the marks mean AND what they do not claim, in the chrome where a caveat belongs.
        desc: 'Every stored egress, in the order it was added. A slot is lit while a session is out through it; health is not probed, because a proxy is used and never tested.',
        content: el(
          'div',
          { class: 'rack-panel' },
          el('div', { class: 'rack-head' }, tally, schemes),
          el('div', { class: 'rack-body' }, slots.element, legend)
        )
      });

      return {
        element,
        /** Repaints the picture from one document: four counts, the schemes, then the slots. */
        paints(list = {}) {
          const proxies = Array.isArray(list.proxies) ? list.proxies : [];
          const held = new Set(Array.isArray(list.inUse) ? list.inUse : []);
          const enabled = proxies.filter((row) => row.enabled === true).length;
          const inUse = proxies.filter((row) => held.has(row.id)).length;
          const idle = proxies.filter((row) => row.enabled === true && !held.has(row.id)).length;
          const off = proxies.length - enabled;

          tally.replaceChildren(
            ...[
              ['Stored', proxies.length],
              ['Enabled', enabled],
              ['In use', inUse],
              ['Idle', idle]
            ].map(([label, value]) =>
              el(
                'span',
                { class: 'tally' },
                el('span', { class: 'tally-value mono', text: String(value) }),
                el('span', { class: 'tally-label', text: label })
              )
            )
          );

          // The schemes actually present, and how many of each — read off the records, never assumed.
          const byScheme = new Map();
          for (const row of proxies) {
            const scheme = schemeOf(row);
            byScheme.set(scheme, (byScheme.get(scheme) ?? 0) + 1);
          }
          schemes.replaceChildren(
            ...[...byScheme.entries()].map(([scheme, count]) =>
              el(
                'li',
                { class: 'scheme-chip' },
                el('span', { class: 'mono scheme-name', text: scheme }),
                el('span', { class: 'mono scheme-count', text: String(count) })
              )
            )
          );

          // The picture says the pool in words, for a screen reader; the pager says which page of it is drawn.
          slots.grid.setAttribute(
            'aria-label',
            `${proxies.length} stored ${proxies.length === 1 ? 'proxy' : 'proxies'}: ${inUse} in use, ${idle} idle, ${off} disabled`
          );
          slots.render({ items: proxies });
        }
      };
    }

    /**
     * Paints the rack FROM THE DOCUMENT, and only when the document it would draw actually changed.
     *
     * The mark is everything the picture depends on (the order, each `enabled`, each scheme, the holder set and
     * the default), so a poll that changed nothing touches nothing — and a real change is MARKED with a flash
     * instead of sliding the picture around.
     */
    function paintRack() {
      const list = state.list ?? {};
      const proxies = Array.isArray(list.proxies) ? list.proxies : [];
      const mark = [
        proxies.map((row) => `${row.id}:${row.enabled === true ? 'on' : 'off'}:${schemeOf(row)}`).join(','),
        list.selected ?? '',
        (Array.isArray(list.inUse) ? list.inUse : []).join(',')
      ].join('|');

      if (proxies.length === 0) {
        rackMark = '';
        rackView = null;
        rackHost.replaceChildren();
        return;
      }
      if (rackView !== null && mark === rackMark) return;

      const changed = rackMark !== '';
      const fresh = rackView === null;
      const first = !rackPainted;
      rackPainted = true;
      rackMark = mark;

      if (fresh) {
        rackView = createRack();
        rackHost.replaceChildren(rackView.element);
      }
      rackView.paints(list);

      // A REAL CHANGE IS MARKED, not slid around; a rack that APPEARS later (a pool replaced from empty) arrives.
      // The very first one is staged by `load()` together with the other two bands, so it is not animated twice.
      if (changed) flash(rackView.element, 'accent');
      else if (!first && fresh) enter(rackView.element);
    }

    // ---- the register --------------------------------------------------------

    /** The count sentence and the rows, re-rendered from the ONE document. */
    function paintList() {
      const proxies = state.list?.proxies ?? [];
      selectedId = state.list?.selected ?? null;

      paintCount(proxies);
      gallery?.render({ items: proxies });
    }

    /** The count sentence — patched on its own, so a targeted removal does not need a full render. */
    function paintCount(proxies = state.list?.proxies ?? []) {
      if (!countNode) return;
      // AN EMPTY POOL HAS NOTHING TO COUNT: the gallery's empty state says it once, in words.
      countNode.hidden = proxies.length === 0;
      const enabled = proxies.filter((row) => row.enabled === true).length;
      const held = (state.list?.inUse ?? []).filter((id) => proxies.some((row) => row.id === id)).length;
      countNode.textContent = `${proxies.length} prox${proxies.length === 1 ? 'y' : 'ies'} stored, ${enabled} enabled, ${held} in use.`;
    }

    /**
     * What ONE row renders, as a string.
     *
     * The gallery compares it: a row whose mark is unchanged KEEPS ITS NODE, so a re-read that found the same pool
     * cannot steal focus, re-open nothing, or restart a transition.
     */
    function proxySignature(row) {
      const owner = ownerOf(row.id);
      return [
        row.id,
        row.label ?? '',
        row.host ?? '',
        row.port ?? '',
        schemeOf(row),
        addressOf(row),
        row.enabled === true ? 'on' : 'off',
        row.hasPassword === true ? 'cred' : 'none',
        row.source ?? '',
        owner ? owner.sessionId ?? owner.ownerKey ?? 'held' : 'free',
        selectedId === row.id ? 'default' : ''
      ].join('|');
    }

    /**
     * THE REGISTER — the pool as dense rows, paginated, one proxy per row.
     *
     * A proxy is still ONE RECORD AS ONE CARD (`card-shell`: header -> badges -> body -> footer); the page only lays
     * those regions out as a single row instead of a tile, which is what a register of endpoints wants.
     */
    function listPanel() {
      countNode = el('p', { class: 'panel-desc' });

      gallery = createCardGallery({
        className: 'card-gallery proxy-gallery',
        pagerClassName: 'card-gallery-pager',
        ariaLabel: 'Proxies',
        ...PROXY_GALLERY,
        label: 'proxies',
        key: (row) => row.id,
        signature: (row) => proxySignature(row),
        card: (row) => proxyCard(row, selectedId),
        empty: () =>
          emptyState({
            title: 'No proxy is stored',
            message: 'Paste a list above — choose its format first, then one proxy per line.',
            iconName: 'proxies',
            action: button('Paste a pool', { size: 'sm', onclick: () => replacement?.focus?.() })
          })
      });

      return panel({
        title: 'Stored proxies',
        // THE POOL HAS ONE PAGE-LEVEL ACTION: remove everything. A session's egress is chosen on its own card,
        // and a payload's rotation belongs to the proxy component — neither is a pool preference.
        actions: [removeAllButton()],
        content: [countNode, gallery.element]
      });
    }


    /** ONE proxy as one shared-shell card, laid out as a register row. */
    function proxyCard(row, selected) {
      const owner = ownerOf(row.id);
      const isDefault = selected === row.id;
      const isHeld = owner !== null;
      const state = isHeld ? 'in use' : row.enabled === true ? 'idle' : 'disabled';
      const tone = isHeld ? 'running' : row.enabled === true ? 'idle' : 'disabled';

      return cardShell({
        class: 'record-card proxy-card',
        attrs: { 'data-proxy': row.id, 'data-state': isHeld ? 'in-use' : row.enabled === true ? 'idle' : 'disabled' },
        header: {
          start: cardHeading({
            title: row.label || row.host || row.id,
            subtitle: addressOf(row),
            titleClass: 'record-title',
            subtitleClass: 'record-subtitle'
          })
        },
        // BADGES in their own strip: the reservation state, and whether this is the default egress.
        badges: [statusBadge(state, tone), isDefault ? el('span', { class: 'badge', text: 'default' }) : null],
        body: cardFields(
          [
            ['Holder', owner ? el('span', { class: 'mono', text: text(owner.sessionId ?? owner.ownerKey) }) : 'free'],
            ['Credential', row.hasPassword ? 'Stored' : 'None']
          ],
          { columns: 2 }
        ),
        footer: { class: 'record-actions', end: rowActions(row) }
      });
    }

    /** Who holds a proxy right now (the same reservations the session picker respects). */
    function ownerOf(id) {
      return (state.list?.owners ?? []).find((entry) => entry.proxyId === id) ?? null;
    }

    /** The state badge for one record — the same words the rack's legend uses. */
    function stateOf(row) {
      const owner = ownerOf(row.id);
      if (owner) return statusBadge('in use', 'running');
      return row.enabled === true ? statusBadge('idle', 'idle') : statusBadge('disabled', 'disabled');
    }

    /**
     * The actions ONE proxy supports: inspect it, or remove it.
     *
     * REMOVE, and only Remove, changes anything: there is no Test (using a proxy is what tests it), no Edit (a
     * proxy is changed by replacing the pool with a corrected list, so a second way to write one cannot drift from
     * the parser), and no "Use as default" — the pool has no page-level default action.
     */
    function rowActions(row) {
      return [
        button('Details', {
          size: 'sm',
          variant: 'secondary',
          title: 'every fact this client holds about this egress',
          onclick: () => openDetails(row)
        }),
        actionButton('Remove', {
          size: 'sm',
          kind: 'danger',
          title: 'remove this proxy from the local configuration',
          run: () => removeProxy(row)
        })
      ];
    }


    /**
     * THE RECORD'S OWN DIALOG — the shared modal, the shared field rows, the shared stack.
     *
     * It reads facts the list document already carries (address, reservation, credential marker, source, when it
     * last changed) and offers the one action the row offers, confirmation and all — the confirmation opens ON TOP
     * of this dialog, which is what the layer stack is for.
     */
    function openDetails(row) {
      const owner = ownerOf(row.id);
      const isDefault = selectedId === row.id;
      const { body, footer, close } = openModal(row.label || `${row.host ?? row.id}:${row.port ?? ''}`, {
        iconName: 'proxies',
        wide: true,
        desc: 'Every fact this client holds about one egress. A stored password is never shown.'
      });

      body.append(
        cardFields(
          [
            ['Address', el('span', { class: 'mono', text: `${schemeOf(row)}://${row.host ?? '?'}:${row.port ?? '?'}` })],
            ['State', stateOf(row)],
            ['Default', isDefault ? 'Yes' : 'No'],
            [
              'Holder',
              owner
                ? el('span', { class: 'mono', text: text(owner.sessionId ?? owner.ownerKey) })
                : 'Free \u2014 no session is out through it'
            ],
            ['Credential', row.hasPassword ? 'Stored on this machine' : 'None'],
            ['Source', row.source === 'import' ? 'Imported from a list' : 'Added by hand'],
            ['Updated', row.updatedAt ? el('span', { class: 'mono', text: fmtDate(row.updatedAt) }) : 'Unavailable'],
            ['Record', el('span', { class: 'mono', text: text(row.id) })]
          ],
          { columns: 2 }
        )
      );

      footer.append(
        button('Close', { onclick: () => close() }),
        actionButton('Remove', {
          kind: 'danger',
          run: () => removeProxy(row),
          onDone: (removed) => {
            if (removed === true) close();
          }
        })
      );
    }

    /**
     * REMOVES ONE PROXY, after asking. Shared by the row and its dialog, so there is ONE confirmation, ONE request
     * and ONE way the page forgets a record — a second copy of this would drift from the first.
     */
    async function removeProxy(row) {
      const owner = ownerOf(row.id);
      const held = owner
        ? ` It is held right now by ${owner.sessionId ?? owner.ownerKey}: that browser keeps running on it, and the session will refuse to start until it is given another proxy.`
        : ' A session still referencing it will refuse to run until it is given another.';
      const confirmed = await confirmModal(
        'Remove proxy',
        `${addressOf(row)} is removed from local configuration.${held} Nothing else is touched.`,
        { confirmLabel: 'Remove' }
      );
      if (!confirmed) return false;

      let result = null;
      try {
        result = await api.del(`/api/proxies/${seg(row.id)}`);
      } catch (error) {
        toast('the proxy was not removed', error?.message ?? 'the request failed', 'error');
        return false;
      }
      if (result?.ok !== true) {
        toast('the proxy was not removed', result?.message ?? result?.error ?? 'the request was refused', 'error');
        return false;
      }

      dropFromPool(row.id);
      ok(
        'proxy removed',
        result.releasedOwner?.sessionId ? `${row.id} \u2014 released from ${result.releasedOwner.sessionId}` : row.id
      );
      return true;
    }


    /**
     * TAKES ONE PROXY OUT OF THE PAGE'S POOL, in place.
     *
     * The gallery reconciles the new list: the removed row goes, and every other row KEEPS ITS NODE (its signature
     * did not change), so a removal cannot steal focus, re-open a control or reflow the pager. The rack, the count
     * line and the composer's tally are patched from the same document, so no band can disagree with the server.
     */
    function dropFromPool(id) {
      const list = state.list ?? {};
      const proxies = (list.proxies ?? []).filter((row) => row.id !== id);
      state.list = {
        ...list,
        proxies,
        selected: list.selected === id ? null : (list.selected ?? null),
        inUse: (list.inUse ?? []).filter((held) => held !== id),
        owners: (list.owners ?? []).filter((owner) => owner.proxyId !== id)
      };
      selectedId = state.list.selected;
      paintRack();
      gallery?.render({ items: proxies, change: { type: 'remove', id } });
      paintCount(proxies);
      replacement?.setCount(proxies.length);
    }

    /**
     * REMOVE ALL — the pool's one page-level operation.
     *
     * It asks first, it says HOW MANY proxies go and who is holding them right now, and it re-reads the pool
     * afterwards (including after a refusal), so the page can never be left showing a pool that is not the stored
     * one.
     */
    function removeAllButton() {
      return actionButton('Remove all', {
        size: 'sm',
        kind: 'danger',
        busyLabel: 'Removing',
        title: 'remove every stored proxy',
        run: async () => {
          const proxies = state.list?.proxies ?? [];
          const count = proxies.length;
          if (count === 0) {
            toast('nothing to remove', 'no proxy is stored', 'warning');
            return false;
          }

          const inUse = state.list?.inUse ?? [];
          const holders = (state.list?.owners ?? [])
            .filter((owner) => inUse.includes(owner.proxyId))
            .map((owner) => owner.sessionId ?? owner.ownerKey)
            .filter((name, index, all) => name && all.indexOf(name) === index);

          const confirmed = await confirmModal(
            'Remove all proxies',
            `All ${count} stored prox${count === 1 ? 'y' : 'ies'} will be REMOVED from local configuration.${
              holders.length > 0
                ? ` ${inUse.length} of them ${inUse.length === 1 ? 'is' : 'are'} in use right now (${holders.join(', ')}): those browsers keep running on the egress they were given, and their sessions will refuse to start until they are given another proxy.`
                : ''
            } Nothing else is touched: no session, no browser profile.`,
            { confirmLabel: `Remove ${count}` }
          );
          if (!confirmed) {
            toast('cancelled', 'no proxy was removed', 'info');
            return false;
          }

          let result = null;
          try {
            result = await api.del('/api/proxies');
          } catch (error) {
            toast('the proxies were not removed', error?.message ?? 'the request failed', 'error');
            await load();
            return false;
          }

          if (result?.ok !== true) {
            // A REFUSAL IS THE ANSWER: a run in flight owns its egress, and the server says how many are in use.
            toast('the proxies were not removed', result?.message ?? result?.error ?? 'the request was refused', 'error');
            await load();
            return false;
          }

          ok(
            'proxies removed',
            `${result.removed ?? 0} removed${result.released ? `, ${result.released} reservation(s) released` : ''}`
          );
          await load();
          return true;
        }
      });
    }


    // ---- the composer --------------------------------------------------------

    /**
     * THE WHOLE REPLACEMENT FLOW, on one band: choose the format, paste, check, confirm, replace.
     *
     * The order is the promise the page makes:
     *   1. the FORMAT is chosen first, and the textarea shows an example of it — the server reads the list in that
     *      shape and in no other;
     *   2. the text and the format go to the PREVIEW route, which validates every line and writes nothing;
     *   3. a refusal is shown HERE, by line number and reason, and the stored pool is not touched;
     *   4. a usable list is CONFIRMED — the dialog says what is replaced, and in which format it was read;
     *   5. only then is the replace route called, and only its own `ok: true` clears the textarea.
     *
     * THE COMPOSER SITS IN TWO COLUMNS: the shape and the lines on the left, what is about to happen on the right.
     * The refusal list and the footnote run the full width under both, because a line number deserves the room.
     *
     * @param {Array<{id: string, label: string, example: string, scheme: boolean, credentials: boolean, decoded: boolean}>} formats
     * @returns {{ panel: HTMLElement, setCount: (count: number) => void, focus: () => HTMLTextAreaElement }}
     */
    function pastePanel(formats) {
      const message = messageSlot();
      const countLine = el('p', { class: 'field-hint', text: 'Reading the stored pool\u2026' });
      const problems = el('ol', { class: 'proxy-problems', hidden: 'hidden' });

      const available = Array.isArray(formats) ? formats : [];
      const notation = (id) => available.find((entry) => entry.id === id) ?? null;

      /** THE SELECTOR: one option per shape the server can read, with its own example as the hint. */
      const formatPicker = createDropdown({
        label: 'Input format',
        description: 'The shape of the lines you are about to paste. The server reads every line as this, and never guesses.',
        options: available.map((entry) => ({ value: entry.id, label: entry.label, hint: entry.example })),
        value: state.format,
        placeholder: 'Choose the input format',
        emptyLabel: 'No input format is available',
        onChange: (next) => {
          state.format = String(next ?? '');
          applyFormat();
        }
      });
      if (available.length === 0) formatPicker.setDisabled(true);

      const textarea = el('textarea', {
        class: 'input proxy-paste mono',
        rows: '6',
        spellcheck: 'false',
        autocomplete: 'off',
        'aria-label': 'Pasted proxy list, one proxy per line'
      });

      /** The line under the selector that says, in words, which shape is in force. */
      const formatLine = el('p', { class: 'field-hint' });

      /** The placeholder and the sentence follow the SELECTED format, so the shape is obvious before pasting. */
      function applyFormat() {
        const entry = notation(state.format);
        textarea.placeholder = entry
          ? [entry.example, entry.example, entry.example].join('\n')
          : 'Choose an input format first';
        textarea.disabled = !entry;
        formatLine.textContent = entry
          ? `Every line is read as ${entry.label}${
              entry.credentials ? (entry.decoded ? ', with URL-decoded credentials' : '') : ', with no credentials'
            }${entry.scheme ? ', and its scheme is kept' : ''}. The server decides what is usable; this page never invents a proxy.`
          : available.length === 0
            ? 'This runtime did not advertise the input formats it reads, so pasting is closed rather than guessed at.'
            : 'Choose the format of your data first: the server parses exactly that shape and nothing else.';
      }
      applyFormat();

      /** Shows the per-line reasons a preview refused, and nothing else. */
      function showProblems(lines) {
        const list = Array.isArray(lines) ? lines : [];
        const shown = list.slice(0, 20);
        problems.hidden = list.length === 0;
        problems.replaceChildren(...shown.map((entry) => el('li', { text: entry })));
        if (list.length > shown.length) problems.append(el('li', { text: `and ${list.length - shown.length} more line(s)` }));
        if (shown.length > 0) enter(problems);
      }

      /** One sentence per line the list could not use: its number and its reason, never a credential. */
      const problemLines = (report) =>
        (report?.invalid ?? []).map(
          (entry) =>
            `line ${entry.line}${entry.text ? ` (${entry.text})` : ''}: ${
              (entry.problems ?? []).join('; ') || 'not a usable proxy'
            }`
        );


      const replaceButton = actionButton('Replace proxy pool', {
        kind: 'danger',
        busyLabel: 'Replacing',
        run: async () => {
          setMessage(message, '');
          showProblems([]);

          const pasted = textarea.value;
          const format = state.format;
          if (!format) {
            setMessage(message, 'Choose the input format first: the server parses exactly one shape.', 'error');
            return false;
          }
          if (!pasted.trim()) {
            setMessage(message, 'Paste at least one proxy, one per line.', 'error');
            textarea.focus();
            return false;
          }

          // 1. CHECK — the server validates in the selected format; this writes nothing, so a bad list cannot cost the pool.
          let preview = null;
          try {
            preview = await api.post('/api/proxies/replace/preview', { text: pasted, format });
          } catch (error) {
            setMessage(message, `the list could not be checked: ${error?.message ?? 'the request failed'}`, 'error');
            return false;
          }

          if (preview?.ok !== true) {
            showProblems(problemLines(preview));
            setMessage(
              message,
              `nothing was changed: ${preview?.message ?? preview?.error ?? 'the list was refused'}`,
              'error'
            );
            return false;
          }

          const incoming = preview.replacement?.incoming ?? preview.counts?.valid ?? 0;
          const stored = preview.replacement?.stored ?? state.list?.proxies?.length ?? 0;
          const duplicates = preview.counts?.duplicates ?? 0;
          const readAs = preview.format ?? notation(format)?.label ?? format;

          // 2. CONFIRM — the stored list is REPLACED, in a stated format, and the dialog says so before anything is written.
          const confirmed = await confirmModal(
            'Replace the proxy pool',
            `The ${stored} stored prox${stored === 1 ? 'y' : 'ies'} will be REMOVED and replaced by the ${incoming} pasted prox${
              incoming === 1 ? 'y' : 'ies'
            }, read as ${readAs}. Nothing is merged${
              duplicates > 0 ? `, and ${duplicates} duplicate line(s) are skipped` : ''
            }. A session holding one of the removed proxies keeps running on it, but the next start needs a proxy that is still stored.`,
            { confirmLabel: 'Replace pool' }
          );
          if (!confirmed) {
            setMessage(message, 'replacement cancelled — nothing was changed.', 'warning');
            return false;
          }

          // 3. REPLACE — only the server's own answer is reported, and only it clears the textarea.
          let result = null;
          try {
            result = await api.post('/api/proxies/replace', { text: pasted, format });
          } catch (error) {
            setMessage(message, `the pool was not replaced: ${error?.message ?? 'the request failed'}`, 'error');
            return false;
          }

          if (result?.ok !== true) {
            showProblems(
              (result?.invalidEntries ?? []).map(
                (entry) => `line ${entry.line}: ${(entry.problems ?? []).join('; ') || 'not a usable proxy'}`
              )
            );
            setMessage(
              message,
              `the pool was not replaced: ${result?.message ?? result?.error ?? 'the list was refused'}`,
              'error'
            );
            return false;
          }

          textarea.value = '';
          setMessage(
            message,
            `replaced the pool: ${result.removed ?? 0} removed, ${result.imported ?? 0} stored${
              duplicates > 0 ? `, ${duplicates} duplicate line(s) skipped` : ''
            }`,
            'info'
          );
          ok('proxy pool replaced', `${result.imported ?? 0} prox${(result.imported ?? 0) === 1 ? 'y' : 'ies'} stored`);
          await load();
          return true;
        }
      });


      const node = panel({
        title: 'Replace the proxy pool',
        desc: 'Choose the format of your lines, then paste the complete list. A submission REPLACES every stored proxy.',
        content: [
          el(
            'div',
            { class: 'proxy-composer' },
            // THE LEDE COMES FIRST: what is stored now, and what a submission does to it, before the paste.
            countLine,
            el(
              'div',
              { class: 'composer-main' },
              formatPicker.root,
              formatLine,
              textarea,
              el('div', { class: 'composer-commit' }, el('div', { class: 'composer-actions' }, replaceButton), message)
            ),
            el(
              'aside',
              { class: 'composer-side' },
              el('div', {
                class: 'notice',
                text: 'One proxy per line, blank lines ignored, every line read in the SELECTED format. A line that does not match it is reported by number and nothing is written.'
              })
            )
          ),
          problems
        ]
      });

      return {
        panel: node,
        setCount(count) {
          const value = Math.max(0, Number(count) || 0);
          countLine.textContent = `${value} prox${value === 1 ? 'y' : 'ies'} stored now — replacing removes ${
            value === 1 ? 'it' : 'them'
          }, and there is no limit on how many you may paste.`;
        },
        /** Takes the operator to the lines: the page header's one action lands here. */
        focus() {
          textarea.focus();
          return textarea;
        }
      };
    }
  }
};

