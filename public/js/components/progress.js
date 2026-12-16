/**
 * ONE SESSION'S PROGRESS — a status line, an optional message, a bar when the payload supplied numbers, and
 * one result row per step the payload reported.
 *
 * WHAT IT DOES NOT DECIDE:
 *
 *   - it has no status words of its own (the payload's `status`/step names are shown verbatim);
 *   - it does not decide which step is success/fail/skip — `src/session/progress.js` owns that merge;
 *   - it has no sound (audio is the page's: every event the payload reported is heard, and a `silent`
 *     republish is not);
 *   - it has no session identity (the page puts it inside that session's card).
 *
 * THE ARITHMETIC IS THE ONLY OPINION HERE. A percentage exists only when BOTH numbers are finite and
 * `total > 0`, so a zero total can never divide by zero. The VALUES shown are the real `current / total`;
 * the PERCENTAGE (the label AND the bar's width) is clamped to 0–100, which keeps a `current` larger than
 * `total` from printing or drawing a 128% bar while the honest numbers stay beside it.
 */

import { el } from '../core/ui.js';
import { actionButton } from './form.js';

const isCount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** The four step outcomes — the three the payload decides, plus the one it is working on. */
const STEP_STATUS = Object.freeze({
  pending: 'Running',
  success: 'Success',
  fail: 'Failed',
  skip: 'Skipped'
});

/**
 * THE MAIN SESSION'S PROGRESS REGION — the whole group's work, in the same shell a session uses.
 *
 * `progress` is the SERVER's aggregate (`groupStatus().progress`, computed by `src/session/progress.js`);
 * this function only draws it. Nothing is recomputed here: `current`, `total`, `percent`, the buckets and
 * the status word are the server's, so the parent card and the child cards can never disagree about what has
 * been done.
 *
 * The buckets that are ZERO are not drawn, so the row says what is true and nothing else, and the label of
 * each pill is the word the server used (`success`, `done`, `running`, `pending`, `skip`, `fail`, `blocked`,
 * `stopped`). Tone follows the existing vocabulary — colour is never the only signal, because the word is
 * printed inside the pill.
 *
 * @param {object|null} progress
 * @returns {HTMLElement|null}
 */
export function groupProgressRegion(progress) {
  if (!progress || typeof progress !== 'object') return null;

  const status = typeof progress.status === 'string' && progress.status.trim() ? progress.status.trim() : null;
  const message = typeof progress.message === 'string' && progress.message.trim() ? progress.message.trim() : null;
  const current = isCount(progress.current) ? progress.current : null;
  const total = isCount(progress.total) ? progress.total : null;
  const percent = typeof progress.percent === 'number' && Number.isFinite(progress.percent) ? barWidth(progress.percent) : null;
  const steps = progress.steps && typeof progress.steps === 'object' ? progress.steps : {};
  const buckets = ['success', 'done', 'running', 'pending', 'skip', 'fail', 'blocked', 'stopped']
    .filter((name) => isCount(steps[name]) && steps[name] > 0);

  if (status === null && message === null && percent === null && buckets.length === 0) return null;
  const head =
    status === null && percent === null
      ? null
      : el(
          'div',
          { class: 'session-progress-head' },
          status === null ? null : el('span', { class: 'session-progress-status', text: status, title: status }),
          percent === null ? null : el('span', { class: 'session-progress-percent mono', text: `${formatPercent(percent)}%` })
        );

  let bar = null;
  const values =
    current !== null && total !== null ? el('span', { class: 'session-progress-values mono', text: `${current} / ${total}` }) : null;
  if (percent !== null && current !== null && total !== null) {
    const fill = el('div', { class: 'session-progress-fill' });
    fill.style.width = `${percent}%`;
    bar = el(
      'div',
      { class: 'session-progress-bar' },
      values,
      el(
        'div',
        {
          class: 'session-progress-track',
          role: 'progressbar',
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': String(Math.round(percent)),
          'aria-valuetext': `${current} of ${total} steps`
        },
        fill
      )
    );
  } else if (values !== null) {
    bar = el('div', { class: 'session-progress-bar is-values-only' }, values);
  }

  return el(
    'div',
    { class: `session-progress is-group${status ? ` is-${status}` : ''}`, title: message ?? '', 'aria-label': message ?? '' },
    head,
    bar,
    buckets.length
      ? el('p', { class: 'session-progress-message', text: buckets.map((name) => `${steps[name]} ${name}`).join(' · ') })
      : null
  );
}

/**
 * THE MAIN SESSION'S SHARED WORKFLOW — one pill per step, in the SERVER's own words.
 *
 * This is the region that answers "is it stuck?". Every word comes from `team.steps[].presentation`, which the server
 * DERIVES from its records: `Running`, `Retrying`, `Reassigned`, `Waiting`, `Action required`, `Success`,
 * `Terminal failure`. A surface that decided any of that by reading an error message would be inventing the state it
 * is supposed to report, and a recoverable failure being retried elsewhere would read as a dead workflow — exactly
 * the freeze this replaces.
 *
 * A step that needs a person carries the ONE action that can move it: `Resume`, which tells the server the human part
 * is done and puts the SAME step back into the workflow. It is offered only where the server says `needs: 'user'`.
 *
 * @param {object|null} team - `groupStatus().team` (the derived team view)
 * @param {{onResume?: ((step: string) => Promise<any>)|null}} [handlers]
 * @returns {HTMLElement|null}
 */
export function teamStepsRegion(team, { onResume = null } = {}) {
  const steps = Array.isArray(team?.steps) ? team.steps.filter((step) => step && typeof step.id === 'string') : [];
  if (steps.length === 0) return null;

  const list = el('ul', {
    class: 'session-progress-steps session-team-steps',
    'aria-label': 'shared workflow'
  });

  for (const step of steps) {
    const presentation = step.presentation ?? {};
    const key = typeof presentation.key === 'string' && presentation.key ? presentation.key : 'waiting';
    const label = typeof presentation.label === 'string' && presentation.label ? presentation.label : 'Waiting';
    const tone = typeof presentation.tone === 'string' && presentation.tone ? presentation.tone : 'idle';
    const hint = typeof presentation.hint === 'string' && presentation.hint ? presentation.hint : null;
    const needsUser = step.needs === 'user';

    const row = el(
      'li',
      {
        class: `session-progress-step is-${tone}`,
        'data-presentation': key,
        'data-step': step.id,
        title: hint ? `${step.id}: ${label} — ${hint}` : `${step.id}: ${label}`,
        'aria-label': `${step.id}: ${label}`
      },
      el('span', { class: 'session-progress-step-mark', 'aria-hidden': 'true' }),
      el('span', { class: 'session-progress-step-label', text: step.id }),
      el('span', { class: 'session-progress-step-status', text: label })
    );

    if (hint) row.append(el('span', { class: 'session-progress-step-hint', text: hint }));

    if (needsUser) {
      row.classList.add('is-action-required');
      if (typeof onResume === 'function') {
        row.append(
          actionButton('Resume', {
            size: 'sm',
            kind: 'secondary',
            title: `the operator has done what ${step.id} asked — hand it back to the workflow`,
            busyLabel: 'Resuming…',
            run: () => onResume(step.id)
          })
        );
      }
    }

    list.append(row);
  }

  return list;
}

/**
 * One step's result, as ONE BADGE.
 *
 * The steps are a single linear row of pills (see `.session-progress-steps`): the tone is the outcome, the
 * dot marks it, and the word is still printed inside the pill — colour is never the only signal. A step the
 * payload is still working on renders as `pending` the moment its report arrives, so the row shows the work
 * in progress instead of appearing a step late.
 */
function stepRow(step) {
  const status = STEP_STATUS[step?.status] ? step.status : null;
  if (!status) return null;

  const name = typeof step.name === 'string' && step.name.trim() ? step.name : `Step`;
  const detail = typeof step.message === 'string' && step.message.trim() ? step.message : null;

  return el(
    'li',
    {
      class: `session-progress-step is-${status}`,
      'data-status': status,
      title: detail ? `${name}: ${STEP_STATUS[status]} — ${detail}` : `${name}: ${STEP_STATUS[status]}`,
      'aria-label': `${name}: ${STEP_STATUS[status]}`
    },
    el('span', { class: 'session-progress-step-mark', 'aria-hidden': 'true' }),
    el('span', { class: 'session-progress-step-label', text: name }),
    el('span', { class: 'session-progress-step-status', text: STEP_STATUS[status] })
  );
}

/**
 * `(current / total) * 100`, or null when a bar cannot be computed.
 *
 * @param {number} current
 * @param {number} total
 * @returns {number|null}
 */
export function progressPercent(current, total) {
  if (!isCount(current) || !isCount(total) || total <= 0) return null;
  return (current / total) * 100;
}

/** One decimal at most, without a trailing `.0` (`42.9`, `50`, `0`). */
export function formatPercent(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  const rounded = Math.round(percent * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** A clamped width for the bar — the DISPLAY percentage, never the reported one. */
export function barWidth(percent) {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, percent));
}

/**
 * Patches ONE already-rendered progress region with a newer report, IN PLACE.
 *
 * WHY THIS EXISTS: a live progress report changes a few values, not the region's identity. Replacing the
 * whole region on every event throws away the bar's element — and with it the CSS width transition, the
 * focused node and any assistive-technology state — so the bar appears to jump (or not move at all) even
 * though the card was patched. This function keeps the SAME `.session-progress` root and the SAME fill
 * element, updating only what the payload changed.
 *
 * If the region's SHAPE changes (a bar appears for the first time, a message/head/step list is added or
 * removed), the caller falls back to a full render; that is a real structural change, not an update.
 *
 * @param {HTMLElement|null} host - the card's `.card-shell-progress` region
 * @param {object|null} progress - the payload's merged progress
 * @returns {boolean} true when the region was patched or removed
 */
export function patchSessionProgress(host, progress) {
  if (!host || typeof host.querySelector !== 'function') return false;

  const root = host.querySelector(':scope > .session-progress');
  if (!root) return false;

  const next = sessionProgress(progress);
  if (next === null) {
    host.remove();
    return true;
  }

  const part = (node, name) => node?.querySelector(`:scope > .${name}`) ?? null;
  const shape = (node) => ['session-progress-head', 'session-progress-message', 'session-progress-bar', 'session-progress-steps']
    .map((name) => (part(node, name) ? name : '-'))
    .join('|');
  const children = (node, parent, names) => {
    const host = part(node, parent);
    return names.map((name) => (host ? host.querySelector(`.${name}`) : null) ? name : '-').join('|');
  };

  // A structural change is rendered once; an ordinary update never is. The head and the bar are checked
  // field by field too, so a status/percent/values node appearing or disappearing never leaves stale text.
  if (
    shape(root) !== shape(next) ||
    children(root, 'session-progress-head', ['session-progress-status', 'session-progress-percent']) !==
      children(next, 'session-progress-head', ['session-progress-status', 'session-progress-percent']) ||
    children(root, 'session-progress-bar', ['session-progress-values', 'session-progress-fill', 'session-progress-track']) !==
      children(next, 'session-progress-bar', ['session-progress-values', 'session-progress-fill', 'session-progress-track'])
  ) {
    host.replaceChildren(next);
    return true;
  }

  root.className = next.className;

  const head = part(root, 'session-progress-head');
  if (head) {
    const status = part(head, 'session-progress-status');
    const nextStatus = part(next, 'session-progress-head')?.querySelector('.session-progress-status') ?? null;
    if (status && nextStatus) {
      status.textContent = nextStatus.textContent;
      status.title = nextStatus.title;
    }
    const percent = part(head, 'session-progress-percent');
    const nextPercent = part(next, 'session-progress-head')?.querySelector('.session-progress-percent') ?? null;
    if (percent && nextPercent) percent.textContent = nextPercent.textContent;
  }

  const message = part(root, 'session-progress-message');
  if (message) {
    const nextMessage = part(next, 'session-progress-message');
    message.textContent = nextMessage?.textContent ?? '';
    message.title = nextMessage?.title ?? '';
  }

  const bar = part(root, 'session-progress-bar');
  if (bar) {
    const values = part(bar, 'session-progress-values');
    const nextValues = part(next, 'session-progress-bar')?.querySelector('.session-progress-values') ?? null;
    if (values && nextValues) values.textContent = nextValues.textContent;

    // THE FILL IS THE POINT: the same node keeps its CSS transition as the width grows.
    const fill = bar.querySelector('.session-progress-fill');
    const nextFill = next.querySelector('.session-progress-bar')?.querySelector('.session-progress-fill') ?? null;
    if (fill && nextFill) fill.style.width = nextFill.style.width;

    const track = bar.querySelector('.session-progress-track');
    const nextTrack = next.querySelector('.session-progress-bar')?.querySelector('.session-progress-track') ?? null;
    if (track && nextTrack) {
      track.setAttribute('aria-valuenow', nextTrack.getAttribute('aria-valuenow') ?? '0');
      track.setAttribute('aria-valuetext', nextTrack.getAttribute('aria-valuetext') ?? '');
    }
  }

  // Steps are small rows; replacing their contents is cheap and keeps the bar node untouched.
  const steps = part(root, 'session-progress-steps');
  if (steps) {
    const nextSteps = part(next, 'session-progress-steps');
    steps.replaceChildren(...(nextSteps ? [...nextSteps.children] : []));
  }

  return true;
}

/**
 * The progress region of one session card, or null when there is nothing to show.
 *
 * @param {{status?: string|null, message?: string|null, current?: number|null, total?: number|null,
 *   steps?: Array<{name: string, status: string, message?: string}>, finished?: boolean}|null} progress
 * @returns {HTMLElement|null}
 */
export function sessionProgress(progress) {
  const status = typeof progress?.status === 'string' && progress.status.trim() ? progress.status : null;
  const message = typeof progress?.message === 'string' && progress.message.trim() ? progress.message : null;
  const current = isCount(progress?.current) ? progress.current : null;
  const total = isCount(progress?.total) ? progress.total : null;
  const steps = Array.isArray(progress?.steps) ? progress.steps.map(stepRow).filter(Boolean) : [];
  const percent = progressPercent(current, total);
  // THE ONE DISPLAYED PERCENTAGE. It is clamped to 0–100 for the bar AND for the label, so a payload
  // that reports 9 of 7 cannot draw — or print — a 128% bar; the real `9 / 7` stays beside it.
  const shown = percent === null ? null : barWidth(percent);

  // No status, no message, no numbers and no step: no progress section at all (the card shell skips the
  // region).
  if (status === null && message === null && current === null && total === null && steps.length === 0) return null;

  const head =
    status === null && shown === null
      ? null
      : el(
          'div',
          { class: 'session-progress-head' },
          status === null
            ? null
            : el('span', { class: 'session-progress-status', text: status, title: status }),
          shown === null
            ? null
            : el('span', { class: 'session-progress-percent mono', text: `${formatPercent(shown)}%` })
        );

  let bar = null;
  const values =
    current !== null && total !== null
      ? el('span', { class: 'session-progress-values mono', text: `${current} / ${total}` })
      : null;

  if (shown !== null && current !== null && total !== null) {
    const width = shown;
    const fill = el('div', { class: 'session-progress-fill' });
    fill.style.width = `${width}%`;
    bar = el(
      'div',
      { class: 'session-progress-bar' },
      values,
      el(
        'div',
        {
          class: 'session-progress-track',
          role: 'progressbar',
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': String(Math.round(width)),
          'aria-valuetext': `${current} of ${total}`
        },
        fill
      )
    );
  } else if (values !== null) {
    // A total of zero (or an impossible one) still has HONEST numbers — they are shown without a bar,
    // because there is no percentage to draw and dividing by zero is not an option.
    bar = el('div', { class: 'session-progress-bar is-values-only' }, values);
  }

  return el(
    'div',
    { class: `session-progress${progress?.finished === true ? ' is-finished' : ''}` },
    head,
    message === null ? null : el('p', { class: 'session-progress-message', text: message, title: message }),
    bar,
    // THE STEPS: one row per reported outcome, in the order the payload reported them. They are the
    // evidence behind the bar and stay visible when the run is stopped.
    steps.length ? el('ol', { class: 'session-progress-steps' }, steps) : null
  );
}
