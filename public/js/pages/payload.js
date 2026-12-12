/**
 * Payload — a RESTRICTED BUILT-IN COMPONENT, and the page that says whether it is installed, active and current.
 *
 * WHAT THIS PAGE MAY SAY, AND NOTHING ELSE. The payload is not a user-managed resource: there is no inventory, no
 * version history, no script list, no manifest, no key, no hash and no source — not here, not in a dialog, not in
 * a tooltip, not in a DOM attribute. The document behind it (`GET /api/payloads` → `{ payload }`) is a CURATED
 * view built by `src/payload/state.js#publicStatus`: it does not contain those things either, so the page cannot
 * leak what it was never given. Every failure sentence here comes from that view, already restated for a person;
 * the verifier's own words stay in the runtime log.
 *
 * THE ONE ACTION asks the component to check for an update (`POST /api/payloads/refresh`). The server still
 * chooses the version — the operator never does — and the four stages drawn while it runs are the pipeline's own
 * recorded stages, never a timer: `downloading`, `verifying`, `activating`, `completing`.
 */

import { api } from '../core/api.js';
import { el } from '../core/ui.js';
import { icon } from '../components/icon.js';
import { statusBadge, fmtDate, fmtAgo } from '../core/format.js';
import { pageHeader, panel } from '../components/card.js';
import { actionButton } from '../components/form.js';
import { loadingState, errorState } from '../components/states.js';
import { enter, flash } from '../core/motion.js';

/** The four stages an update passes through, in the order the pipeline records them. */
const STAGES = Object.freeze([
  { id: 'downloading', label: 'Downloading' },
  { id: 'verifying', label: 'Verifying' },
  { id: 'activating', label: 'Activating' },
  { id: 'completing', label: 'Completing' }
]);

/** The one word for the component's condition, and the tone it carries. */
function conditionOf(payload) {
  if (payload.stage) return { word: 'Updating', tone: 'warning' };
  if (payload.installed !== true) return { word: 'Not installed', tone: 'idle' };
  if (payload.integrity === 'failed') return { word: 'Needs attention', tone: 'error' };
  if (payload.ready === true) return { word: 'Ready', tone: 'success' };
  return { word: 'Waiting', tone: 'warning' };
}

/** The sentence under the seal: what the operator should understand, in one line. */
function stateLine(payload) {
  if (payload.stage) return 'An update is being applied. Sessions wait until it is verified.';
  if (payload.installed !== true) return payload.reason ?? 'The component is not installed on this machine.';
  if (payload.integrity === 'failed') return 'The last download failed a safety check. The installed version is unchanged.';
  if (payload.ready === true) return 'Sessions can run on the installed version.';
  return payload.reason ?? 'The component is installed, but no session may run on it yet.';
}

/** How long a follow may run before the page stops watching an update. */
const FOLLOW_MS = 25000;
const FOLLOW_STEP_MS = 400;

export default {
  title: 'Payload',

  async render(root) {
    const state = { payload: null, stage: null };
    const body = el('div', { class: 'page-stack' }, loadingState('Reading the automation component\u2026'));
    let first = true;

    root.append(
      pageHeader({
        eyebrow: 'Delivery',
        title: 'Payload',
        desc: 'Built-in automation component. This client installs it, keeps it current and verifies it before any session runs.'
      }),
      body
    );

    await paint();

    /**
     * Reads the component's state and draws it.
     *
     * A re-read after an action keeps the panel that is already correct: the loading state is only for a page with
     * nothing to show, so a check never blinks the screen back to a spinner.
     */
    async function paint() {
      let answer = null;
      try {
        answer = await api.get('/api/payloads');
      } catch (error) {
        if (!state.payload) {
          body.replaceChildren(
            errorState({
              title: 'The automation component could not be read',
              message: 'The local runtime did not answer. Try again in a moment.',
              onRetry: () => paint()
            })
          );
        }
        return;
      }

      const payload = answer?.payload ?? {};
      const before = state.stage;
      state.payload = payload;
      state.stage = payload.stage ?? null;

      const view = renderComponent(payload);
      body.replaceChildren(view);

      if (first) {
        first = false;
        enter(view);
        return;
      }
      // A stage that really moved is MARKED, and so is the completion of an update — never a decorative tick.
      if (state.stage !== null && state.stage !== before) flash(view.querySelector('.stage-track') ?? view, 'accent');
      else if (state.stage === null && payload.ready === true) flash(view, 'success');
    }

    /**
     * THE COMPONENT, DRAWN ONCE PER STATE.
     *
     * One panel, two bands: the SEAL (what it is, whether it is ready) beside the facts, then the UPDATE band (the
     * four stages while one runs, or the availability line and the page's one action).
     */
    function renderComponent(payload) {
      const condition = conditionOf(payload);
      const updating = Boolean(payload.stage);
      const available = payload.update?.version ?? null;

      return panel({
        title: 'The component',
        desc: 'Installed by this client, verified before use, and kept current by the main server.',
        content: el(
          'div',
          { class: 'payload-panel' },

          el(
            'div',
            { class: 'payload-seal-row' },
            // THE SEAL: the page's one bright element. Its tone is the component's condition and nothing else.
            el(
              'div',
              { class: `payload-seal is-${condition.tone}`, 'aria-hidden': 'true' },
              el('span', { class: 'payload-seal-glyph' }, icon('shield'))
            ),
            el(
              'div',
              { class: 'payload-identity' },
              el('p', { class: 'payload-name', text: 'Payload' }),
              el('p', { class: 'payload-kind', text: 'Built-in automation component' }),
              el(
                'div',
                { class: 'payload-state' },
                statusBadge(condition.word.toLowerCase(), condition.tone),
                el('span', { class: 'payload-state-line', text: stateLine(payload) })
              )
            ),
            // THE FACTS: four labelled cells under one hairline — no tile, no figure, no fabricated value.
            el(
              'dl',
              { class: 'payload-facts' },
              ...fact('Version', payload.version ? el('span', { class: 'mono', text: payload.version }) : null, 'not installed'),
              ...fact(
                'Integrity',
                payload.integrity === 'verified' ? 'Verified' : payload.integrity === 'failed' ? 'Failed' : null,
                'not checked'
              ),
              ...fact(
                'Last update',
                payload.updatedAt
                  ? el('span', { class: 'mono', title: fmtDate(payload.updatedAt), text: fmtAgo(payload.updatedAt) })
                  : null,
                'never'
              ),
              ...fact('Component', payload.ready === true ? 'Active' : payload.installed ? 'Suspended' : null, 'inactive')
            )
          ),

          // THE UPDATE BAND.
          el(
            'div',
            { class: 'payload-actions' },
            updating
              ? el(
                  'div',
                  { class: 'stage-track', role: 'status', 'aria-label': `Update in progress: ${stageLabel(payload.stage)}` },
                  ...STAGES.map((entry) => stageStep(entry, payload.stage))
                )
              : el(
                  'div',
                  { class: 'stage-track is-idle' },
                  el('span', {
                    class: 'stage-summary',
                    text: available ? `Version ${available} is available` : payload.installed ? 'Up to date' : 'Not installed'
                  }),
                  payload.checkedAt ? el('span', { class: 'stage-meta', text: `checked ${fmtAgo(payload.checkedAt)}` }) : null
                ),
            theAction(payload)
          ),

          payload.error && !updating
            ? el('div', {
                class: 'notice is-error',
                text: `${payload.error.message}. Your existing installation remains active.`
              })
            : null
        )
      });
    }

    /** One labelled fact: the value, or the word for "there is none" — never a zero and never an empty cell. */
    function fact(label, value, missing) {
      return [
        el(
          'div',
          { class: 'payload-fact' },
          el('dt', { class: 'payload-fact-label', text: label }),
          el('dd', { class: 'payload-fact-value' }, value ?? el('span', { class: 'payload-fact-none', text: missing }))
        )
      ];
    }

    /** The word for a stage id (never the id itself). */
    function stageLabel(stage) {
      return STAGES.find((entry) => entry.id === stage)?.label ?? 'Updating';
    }

    /** One step of the update track: done, current, or still to come. */
    function stageStep(entry, current) {
      const at = STAGES.findIndex((stage) => stage.id === current);
      const index = STAGES.findIndex((stage) => stage.id === entry.id);
      const state = index < at ? 'is-done' : index === at ? 'is-current' : 'is-todo';
      return el(
        'div',
        { class: `stage ${state}` },
        el('span', { class: 'stage-mark', 'aria-hidden': 'true' }),
        el('span', { class: 'stage-label', text: entry.label })
      );
    }

    /**
     * THE PAGE'S ONE ACTION.
     *
     * Its label says what it will do (`Install component`, `Update to 1.2.0`, `Check for updates`) and never lets the
     * operator pick a version — the server decides which version a client runs. While an update runs it is disabled
     * and the track above it is the progress.
     */
    function theAction(payload) {
      const updating = Boolean(payload.stage);
      const label = updating
        ? stageLabel(payload.stage)
        : payload.installed !== true
          ? 'Install component'
          : payload.update?.version
            ? `Update to ${payload.update.version}`
            : 'Check for updates';

      return actionButton(label, {
        kind: updating ? '' : 'primary',
        iconName: 'refresh',
        busyLabel: 'Updating',
        disabled: updating,
        title: updating ? 'an update is already running' : 'ask the main server whether a newer version is available',
        run: async () => {
          const started = await api.post('/api/payloads/refresh', {});
          await paint();
          if (started?.ok !== true) flash(body.firstElementChild ?? body, 'error');
          if (state.stage) await follow();
          return started?.ok === true;
        }
      });
    }

    /**
     * WATCHES A RUNNING UPDATE until the pipeline clears its stage (or a bounded wait ends).
     *
     * It re-reads the SAME route, never a second request for the payload, and stops as soon as the stage is gone —
     * so a fast update finishes before the first tick, and a long one is not watched forever.
     */
    async function follow() {
      const startedAt = Date.now();
      while (state.stage && Date.now() - startedAt < 25000) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        if (!body.isConnected) return;
        await paint();
      }
    }
  }
};

