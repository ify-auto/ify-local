/**
 * Proxies — one pool, replaced by pasting a list in the FORMAT the operator selects.
 *
 * THE OPERATOR SAYS WHICH SHAPE THE DATA IS IN. The panel offers the formats the server can read
 * (`GET /api/proxies` answers `formats`), the textarea's placeholder shows an example of the selected one, and the
 * selection travels with the request. The server reads every line in EXACTLY that shape — it never guesses from the
 * text — so a list in another format is refused line by line instead of being half-interpreted.
 *
 * A SUBMISSION REPLACES THE POOL. It is never merged into the stored list, it is confirmed before it is sent, and the
 * confirmation states what disappears and which format it was read as. The server re-validates the whole list and
 * writes it in ONE transaction, so an invalid submission leaves the stored pool EXACTLY as it was — which is why the
 * textarea is only cleared after the server says the replacement happened.
 *
 * THE GRAMMAR IS THE BACKEND'S (`src/proxy/index.js#parsePastedList`). This page never decides on its own what a
 * usable proxy is: it sends the text and the format, and it shows the line numbers and reasons that come back. That is
 * what keeps one rule for the API and the panel, and it is why the format list is the server's rather than a constant
 * here.
 *
 * REMOVAL IS EXPLICIT: one proxy from its own card, or every proxy from the panel. Both ask first, both state what they
 * are about to remove, and both are refused while a run is in flight — a payload's egress is never deleted underneath
 * it. Removing one card patches the gallery in place; removing all re-reads the (now empty) pool.
 *
 * THERE IS NO "DEFAULT" ACTION ANY MORE. The page used to offer Use as default / Clear default / Rotate default; they
 * are gone, with the endpoints that existed only for them. A session's own egress is chosen on its own card, and a
 * payload's rotation is the proxy component's decision (`actions / proxy / rotation`) — neither is a pool preference.
 *
 * THERE IS NO TEST ACTION. A proxy is a network endpoint; it is used, not probed, so the page offers no "Test"/"Test
 * all" and shows no availability verdict — only whether it is enabled and who holds it.
 *
 * A PASSWORD NEVER REACHES THIS PAGE. The API returns `hasPassword`, never the value, and a refusal never quotes one.
 */

import { api, seg } from '../core/api.js';
import { confirmModal } from '../core/dialog.js';
import { ok, toast } from '../core/notify.js';
import { el } from '../core/ui.js';
import { statusBadge } from '../core/format.js';
import { pageHeader, panel } from '../components/card.js';
import { cardShell, cardHeading, cardFields } from '../components/card-shell.js';
import { createCardGallery } from '../components/gallery.js';
import { createDropdown } from '../components/dropdown.js';
import { actionButton, messageSlot, setMessage } from '../components/form.js';
import { loadingState, errorState, emptyState } from '../components/states.js';

const text = (value) => (value === null || value === undefined || value === '' ? '\u2014' : String(value));

/** The address a card shows: the credential-free line the API returns, with a stored credential marked. */
const addressOf = (row) => `${row.line ?? row.url ?? ''}${row.hasPassword ? '  (credential stored)' : ''}`;

/**
 * HOW MANY CARDS ONE PAGE HOLDS is not this page's arithmetic: `.proxy-gallery` is a `.card-gallery`
 * (css/cards.css) whose column count follows the panel's width, and `components/gallery.js` measures the
 * columns the browser actually laid out and renders `columns × 2`.
 */
const PROXY_GALLERY = { minCard: 248, gap: 12, rowsPerPage: 2 };

export default {
  title: 'Proxies',

  async render(root) {
    root.append(
      pageHeader({
        eyebrow: 'Network',
        title: 'Proxies',
        desc: 'The pool every session can draw from. Paste the complete list, one proxy per line, and choose the format it is written in.'
      })
    );

    /** The page's ONE state: the last document the runtime answered with, plus the selected input format. */
    const state = { list: null, format: '' };

    /** The panel and the gallery are built ONCE: a reload updates them instead of replacing them. */
    let listView = null;
    let gallery = null;
    let countNode = null;
    let selectedId = null;

    /**
     * THE PASTE PANEL IS BUILT WHEN THE FORMATS ARE KNOWN, and then it OUTLIVES every reload.
     *
     * Its selector lists what the SERVER says it can read (`formats` on the list document), so the page cannot offer
     * a shape the parser does not have. Building it on the first successful read — rather than before it — is what
     * lets the options come from the server instead of being duplicated here.
     */
    let replacement = null;
    const replacementHost = el('div');
    const listHost = el('div', { class: 'page-stack' }, loadingState('Reading proxies\u2026'));
    root.append(replacementHost, listHost);

    await load();

    // ---- reading -------------------------------------------------------------

    /**
     * THE ONE READ, and it never blinks.
     *
     * A read that finds the same pool is a no-op: the panel is built ONCE, the gallery keeps every card
     * whose rendering is unchanged, and a transient failure leaves the last good list in place instead of
     * replacing it with an error the operator did not ask for.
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

      if (!listView) {
        replacement = pastePanel(answer?.formats ?? []);
        replacementHost.replaceChildren(replacement.panel);
        listView = listPanel();
        listHost.replaceChildren(listView);
      }

      paintList();
      // The count in the paste panel follows the same document, so it never disagrees with the cards.
      replacement?.setCount(state.list?.proxies?.length ?? 0);
    }

    // ---- the paste replacement -----------------------------------------------

    /**
     * THE WHOLE REPLACEMENT FLOW, on one panel: choose the format, paste, check, confirm, replace.
     *
     * The order is the promise the page makes:
     *   1. the FORMAT is chosen first, and the textarea shows an example of it — the server reads the list in that
     *      shape and in no other;
     *   2. the text and the format go to the PREVIEW route, which validates every line and writes nothing;
     *   3. a refusal is shown HERE, by line number and reason, and the stored pool is not touched;
     *   4. a usable list is CONFIRMED — the dialog says what is replaced, and in which format it was read;
     *   5. only then is the replace route called, and only its own `ok: true` clears the textarea.
     *
     * @param {Array<{id: string, label: string, example: string, scheme: boolean, credentials: boolean, decoded: boolean}>} formats
     * @returns {{ panel: HTMLElement, setCount: (count: number) => void }}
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
        rows: '10',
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
          ? `Every line is read as ${entry.label}${entry.credentials ? (entry.decoded ? ', with URL-decoded credentials' : '') : ', with no credentials'}${
              entry.scheme ? ', and its scheme is kept' : ''
            }. The server decides what is usable; this page never invents a proxy.`
          : available.length === 0
            ? 'This runtime did not advertise the input formats it reads, so pasting is closed rather than guessed at.'
            : 'Choose the format of your data first: the server parses exactly that shape and nothing else.';
      }
      applyFormat();

      /** Shows the per-line reasons a preview refused, and nothing else. */
      function showProblems(lines) {
        const list = Array.isArray(lines) ? lines : [];
        problems.hidden = list.length === 0;
        problems.replaceChildren(...list.slice(0, 20).map((entry) => el('li', { text: entry })));
        if (list.length > 20) problems.append(el('li', { text: `and ${list.length - 20} more line(s)` }));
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
          countLine,
          formatPicker.root,
          formatLine,
          textarea,
          el('div', { class: 'form-actions' }, replaceButton),
          message,
          problems,
          el('div', {
            class: 'notice',
            text: 'One proxy per line, blank lines ignored, every line read in the SELECTED format. A line that does not match it is reported by number and nothing is written.'
          })
        ]
      });

      return {
        panel: node,
        setCount(count) {
          const value = Math.max(0, Number(count) || 0);
          countLine.textContent = `${value} prox${value === 1 ? 'y' : 'ies'} stored now — replacing removes ${
            value === 1 ? 'it' : 'them'
          }, and there is no limit on how many you may paste.`;
        }
      };
    }

    /** The count line and the cards, re-rendered from the ONE document. */
    function paintList() {
      const proxies = state.list?.proxies ?? [];
      selectedId = state.list?.selected ?? null;

      paintCount(proxies);
      gallery?.render({ items: proxies });
    }

    /** The count sentence — patched on its own, so a targeted removal does not need a full render. */
    function paintCount(proxies = state.list?.proxies ?? []) {
      if (!countNode) return;
      countNode.textContent = `${proxies.length} prox${proxies.length === 1 ? 'y' : 'ies'} stored, ${
        proxies.filter((row) => row.enabled === true).length
      } enabled. Passwords are never shown.`;
    }

    /**
     * What ONE card renders, as a string.
     *
     * The gallery compares it: a proxy whose mark is unchanged KEEPS ITS NODE, so a re-read that found the
     * same pool cannot steal focus, re-open nothing, or restart a transition.
     */
    function proxySignature(row) {
      const owner = ownerOf(row.id);
      return [
        row.id,
        row.label ?? '',
        row.host ?? '',
        row.line ?? row.url ?? '',
        row.enabled === true ? 'on' : 'off',
        row.hasPassword === true ? 'cred' : 'none',
        owner ? owner.sessionId ?? owner.ownerKey ?? 'held' : 'free',
        selectedId === row.id ? 'default' : ''
      ].join('|');
    }

    // ---- the stored pool -----------------------------------------------------

    /** The pool as cards, paginated: a proxy is one record, so it is one card — never a table row. */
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
            message: 'Paste a list above to fill the pool — choose its format first, then one proxy per line.',
            iconName: 'proxies'
          })
      });

      return panel({
        title: 'Stored proxies',
        // THE POOL HAS ONE PAGE-LEVEL ACTION: remove everything. The "default" actions this panel used to
        // offer (Use as default / Clear default / Rotate default) are gone — a session's egress is chosen on
        // its own card, and a payload's rotation belongs to the proxy component.
        actions: [removeAllButton()],
        content: [countNode, gallery.element]
      });
    }

    /**
     * REMOVE ALL — the pool's one page-level operation.
     *
     * It asks first, it says HOW MANY proxies go and who is holding them right now, and it re-reads the pool
     * afterwards (including after a refusal), so the page can never be left showing a pool that is not the stored one.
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

    /** ONE proxy as one shared-shell card: HEADER → BADGES → BODY → FOOTER. */
    function proxyCard(row, selected) {
      const owner = ownerOf(row.id);
      const isDefault = selected === row.id;

      return cardShell({
        class: 'record-card proxy-card',
        attrs: { 'data-proxy': row.id },
        header: {
          start: cardHeading({
            iconName: 'proxies',
            title: row.label || row.host || row.id,
            titleClass: 'card-title record-title',
            subtitle: addressOf(row),
            subtitleClass: 'card-subtitle record-subtitle'
          })
        },
        // BADGES, in their own strip: whether it is enabled, and whether it is the default.
        badges: [
          row.enabled === true ? statusBadge('enabled', 'success') : statusBadge('disabled', 'idle'),
          isDefault ? el('span', { class: 'badge badge-active', text: 'default' }) : null
        ],
        body: cardFields([
          ['Credential', row.hasPassword ? 'Stored' : 'None'],
          ['Enabled', row.enabled === true ? 'Yes' : 'No'],
          ['Owner', owner ? text(owner.sessionId ?? owner.ownerKey) : 'free']
        ]),
        footer: { class: 'record-actions', end: rowActions(row) }
      });
    }

    /** Who holds a proxy right now (the same reservations the session picker respects). */
    function ownerOf(id) {
      return (state.list?.owners ?? []).find((entry) => entry.proxyId === id) ?? null;
    }

    /**
     * The actions ONE proxy supports.
     *
     * REMOVE, and only Remove: there is no Test (using a proxy is what tests it), no Edit (a proxy is changed by
     * replacing the pool with a corrected list, so a second way to write one cannot drift from the parser), and no
     * "Use as default" — the pool has no page-level default action any more.
     *
     * A removal that succeeds patches THIS card out of the gallery: the other cards keep their nodes, their focus and
     * their pagination, which is what a targeted update is for.
     */
    function rowActions(row) {
      return [
        actionButton('Remove', {
          size: 'sm',
          kind: 'danger',
          title: 'remove this proxy from the local configuration',
          run: async () => {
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
              result.releasedOwner?.sessionId
                ? `${row.id} — released from ${result.releasedOwner.sessionId}`
                : row.id
            );
            return true;
          }
        })
      ];
    }

    /**
     * TAKES ONE PROXY OUT OF THE PAGE'S POOL, in place.
     *
     * The gallery reconciles the new list: the removed card goes, and every other card KEEPS ITS NODE (its signature
     * did not change), so a removal cannot steal focus, re-open a control or reflow the pager. The count line and the
     * selected id are patched from the same document, so nothing on the page disagrees with the server's answer.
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
      gallery?.render({ items: proxies, change: { type: 'remove', id } });
      paintCount(proxies);
      replacement?.setCount(proxies.length);
    }
  }
};

