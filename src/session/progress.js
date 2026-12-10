/**
 * PROGRESS — the local server's own reading of an `event/notify` whose type (or name) is `progress`.
 *
 * PURE: no socket, no session, no storage. It takes the payload's progress object and returns either a
 * sanitized value a card can display, or a structured refusal. The LOCAL SERVER is the only interpreter;
 * the extension transports the event and the main server never sees it.
 *
 * THE CONTRACT IS DELIBERATELY OPEN. Every field is optional and a status is not constrained to an
 * enum, because the payload owns its own words:
 *
 *   status   string   the payload's own step outcome/status ("success", "fail", "skip", "Processing", …)
 *   message  string   the step name/description (a longer description when the status is a banner)
 *   audio    string   a LOGICAL sound name the payload asks for (the page owns the mapping)
 *   current  number   completed units / the 1-based index of the step just reported
 *   total    number   total units / total steps
 *   steps    array    OPTIONAL explicit step list (objects with a name and one of the three outcomes)
 *
 * THREE STEP OUTCOMES ARE RECOGNIZED, because they are the values the payload reports for a step:
 * `success`, `fail` and `skip`. A status of `stop` (or `stopped`) means the automation has ended; the
 * remaining declared steps become `skip` at that point and no later report extends the display.
 *
 * Strings are trimmed and capped; numbers must be finite and non-negative (decimals are kept). A supplied
 * field that is malformed is DROPPED rather than failing the whole event, so one bad number cannot stop a
 * progress update. Unknown extra properties are ignored. An event that carries no usable field at all is
 * refused, because there would be nothing to display.
 */

/** The longest text the card will keep for one field. */
export const TEXT_LIMIT = 200;

/** The three step outcomes the payload reports. */
export const STEP_OUTCOMES = Object.freeze(['success', 'fail', 'skip']);

/**
 * The most step rows one session keeps. A payload's `total` is display data, not permission to allocate
 * an unbounded list when it reports a stop; a corrupt/absurd count is capped.
 */
export const STEP_LIMIT = 200;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A display string, or null. Never throws, never coerces. */
function text(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, TEXT_LIMIT) : null;
}

/** A display number, or null. Finite and >= 0 only; decimals are preserved. */
function count(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

const refusal = (error, message) => ({ ok: false, error, message });

/**
 * One of the three outcomes, normalized, or null.
 *
 * The payload's own spelling is accepted case-insensitively; `failed`/`skipped` are the same outcome as
 * `fail`/`skip` (the shipped payload uses the past tense). Anything else is NOT an outcome — it is a
 * banner status and is carried verbatim.
 */
export function stepStatusOf(value) {
  if (typeof value !== 'string') return null;
  const status = value.trim().toLowerCase();
  if (status === 'success') return 'success';
  if (status === 'fail' || status === 'failed') return 'fail';
  if (status === 'skip' || status === 'skipped') return 'skip';
  return null;
}

/** True when the payload reports that the automation has stopped. */
export function isStopStatus(value) {
  if (typeof value !== 'string') return false;
  const status = value.trim().toLowerCase();
  return status === 'stop' || status === 'stopped';
}

/**
 * The explicit `steps` array as `{ name, status, message? }`, or an empty list.
 *
 * A step is kept only when it states a non-empty name AND one of the three outcomes. A pending/unusable
 * entry is dropped rather than guessed at; `skipRemaining()` fills those on a stop.
 */
function stepList(value) {
  if (!Array.isArray(value)) return [];
  const steps = [];

  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    const name = text(entry.name ?? entry.label ?? entry.title ?? entry.step);
    const status = stepStatusOf(entry.status ?? entry.outcome);
    if (!name || !status) continue;

    const step = { name, status };
    const message = text(entry.message);
    if (message) step.message = message;
    steps.push(step);
  }

  return steps;
}

/** A copied step, so a later update never mutates a value already handed to a surface. */
const copyStep = (step) => ({
  name: step.name,
  status: step.status,
  ...(step.message ? { message: step.message } : {})
});

/** A synthetic name for a declared step the payload has not named. */
const stepName = (index) => `Step ${index + 1}`;

/**
 * Records ONE reported outcome at its `current` position (1-based), or appends it.
 *
 * The label comes from the payload's `message`; when that is absent the existing step's name is kept, and
 * a step never reported before is named by its position. The values are copies: a caller's object is never
 * retained or mutated.
 */
function recordStep(steps, incoming, current) {
  const next = steps.map(copyStep);
  const raw = Number.isFinite(current) ? Math.max(0, Math.floor(current) - 1) : next.length;
  // A corrupt/absurd index can never allocate an unbounded list.
  const index = Math.min(raw, STEP_LIMIT - 1);

  // A gap the payload has not named yet is PENDING, not skipped: only a stop turns it into a skip.
  while (next.length <= index) next.push({ name: stepName(next.length), status: 'pending' });

  const existing = next[index];
  next[index] = {
    name: incoming.message ?? existing?.name ?? stepName(index),
    status: incoming.outcome,
    ...(incoming.message ? { message: incoming.message } : {})
  };

  return next;
}

/**
 * Records the step the payload is WORKING ON, from a report that names a position but no outcome.
 *
 * WHY THIS EXISTS: a payload reports `{ status: 'Processing', message: 'Filling the form', current: 3 }` while
 * it works and `{ status: 'success', current: 3 }` when that step is done. Recording only the second one made
 * the card a step behind — the row for step 3 appeared when step 3 was already over, so the operator saw a
 * list that never showed the work in progress. This adds the row at the position the report names, as
 * `pending`, the moment the event arrives; the outcome then replaces it.
 *
 * A STEP THAT IS ALREADY DECIDED IS NEVER TAKEN BACK: `success`/`fail`/`skip` are the payload's word about a
 * finished step, and a later banner for the same position must not reopen it.
 */
function recordRunningStep(steps, incoming, current) {
  const next = steps.map(copyStep);
  const raw = Math.max(0, Math.floor(current) - 1);
  const index = Math.min(raw, STEP_LIMIT - 1);

  while (next.length <= index) next.push({ name: stepName(next.length), status: 'pending' });

  const existing = next[index];
  if (existing?.status && existing.status !== 'pending') return next;

  next[index] = {
    name: incoming.message ?? existing?.name ?? stepName(index),
    status: 'pending',
    ...(incoming.message ? { message: incoming.message } : {})
  };

  return next;
}

/**
 * Marks every uncompleted step as `skip`, and fills the declared total.
 *
 * A step that already reports `success` or `fail` is COMPLETED and keeps its outcome; everything else —
 * including a step the payload never named — becomes `skip`. That is exactly "the remaining uncompleted
 * steps are skipped when the automation stops".
 */
function skipRemaining(steps, total, current) {
  const next = steps.map(copyStep);

  const declared = Number.isFinite(total) ? Math.min(Math.max(0, Math.floor(total)), STEP_LIMIT) : next.length;
  // `current` is the payload's own count; it is used to fill the declared total, while EVERY step that is
  // not already success/fail is uncompleted and therefore becomes skip.
  const completed = Number.isFinite(current) ? Math.min(Math.max(0, Math.floor(current)), STEP_LIMIT) : next.length;
  const size = Math.max(declared, next.length, completed);

  while (next.length < size) next.push({ name: stepName(next.length), status: 'pending' });

  for (let index = 0; index < next.length; index += 1) {
    if (next[index].status === 'success' || next[index].status === 'fail') continue;
    next[index] = { ...next[index], name: next[index].name || stepName(index), status: 'skip' };
  }

  return next;
}

/**
 * Normalizes one progress object.
 *
 * @param {unknown} data - the payload's progress fields
 * @returns {{ok: true, progress: {status: string|null, message: string|null, audio: string|null,
 *            current: number|null, total: number|null, outcome: string|null, stopped: boolean,
 *            steps?: Array<{name: string, status: string, message?: string}>}}
 *          | {ok: false, error: string, message: string}}
 */
export function normalizeProgress(data) {
  if (!isPlainObject(data)) {
    return refusal('invalid_event_data', 'progress data must be an object');
  }

  const steps = stepList(data.steps);
  const progress = {
    status: text(data.status),
    message: text(data.message),
    audio: text(data.audio),
    current: count(data.current),
    total: count(data.total),
    // THE STEP OUTCOME IS THE PAYLOAD'S STATUS, never a second field the payload does not send.
    outcome: stepStatusOf(data.status),
    // A stopped automation is a terminal report; the merge below turns the rest into skips.
    stopped: isStopStatus(data.status) === true
  };
  if (steps.length) progress.steps = steps;

  const usable =
    progress.status !== null ||
    progress.message !== null ||
    progress.audio !== null ||
    progress.current !== null ||
    progress.total !== null ||
    progress.stopped === true ||
    Boolean(progress.steps);
  if (!usable) {
    return refusal('invalid_event_data', 'progress carries no usable field (status, message, audio, current, total, steps)');
  }

  return { ok: true, progress };
}

/**
 * WHETHER A SESSION'S WHOLE WORKFLOW FINISHED SUCCESSFULLY — the ONE definition of "completed".
 *
 * This is a GROUP rule with a single source, so the server (which stops the siblings) and the cPanel (which
 * categorises a child as *Completed successfully*) can never disagree about it:
 *
 *   1. the LAST report the payload made was an explicit `success` (`progress.outcome`), never a stop, a skip,
 *      an arbitrary banner or a failure;
 *   2. the session recorded at least one step — a claim of success with no step list is a claim, not a result;
 *   3. EVERY step is `success` — one `fail`, one `skip` or one `pending` step means the workflow did not
 *      complete, whatever the last banner said;
 *   4. when the payload declared a total and a position, the position reached the total. A payload that says
 *      "success" at step 5 of 7 has not finished the workflow.
 *
 * A session that was stopped after succeeding keeps this: the flag describes the RUN, not the browser, so a
 * finished workflow is never re-read as a failure because the operator (or the group rule) closed Chrome
 * afterwards.
 *
 * @param {object|null} progress - a stored/merged progress value (`session/progress.js` shape)
 * @returns {boolean}
 */
export function isCompleteSuccess(progress) {
  if (!isPlainObject(progress)) return false;
  if (progress.outcome !== 'success') return false;
  if (progress.stopped === true) return false;

  const steps = Array.isArray(progress.steps) ? progress.steps : [];
  if (steps.length === 0) return false;
  if (steps.some((step) => step?.status !== 'success')) return false;

  const total = typeof progress.total === 'number' && Number.isFinite(progress.total) ? progress.total : null;
  const current = typeof progress.current === 'number' && Number.isFinite(progress.current) ? progress.current : null;
  if (total !== null && current !== null && current < total) return false;

  return true;
}

/**
 * Merges one normalized report into the session's existing progress state.
 *
 * THE BANNER FIELDS MOVE, THE STEP LIST ACCUMULATES. A report whose status is `success`/`fail`/`skip`
 * records (or replaces) the step at `current`; a `stop` report marks every remaining declared step as
 * `skip` and finishes the display; an explicit `steps` array replaces the list with the payload's own.
 * Any other status updates only the status/message/numbers the card already shows, so an existing step
 * list is never lost by a banner update.
 *
 * @param {object|null} previous - the session's stored progress (or null)
 * @param {object} incoming - one `normalizeProgress(...).progress`
 * @returns {object} the next progress value
 */
export function mergeProgress(previous, incoming) {
  const prev = isPlainObject(previous) ? previous : {};
  const report = isPlainObject(incoming) ? incoming : {};

  let steps = Array.isArray(prev.steps) ? prev.steps.map(copyStep) : [];
  const current = report.current ?? prev.current ?? null;
  const total = report.total ?? prev.total ?? null;

  const next = {
    status: report.status ?? null,
    message: report.message ?? null,
    audio: report.audio ?? null,
    current,
    total,
    outcome: report.outcome ?? null
  };

  if (report.stopped === true) {
    steps = skipRemaining(steps, total, current);
    next.steps = steps;
    // THE DISPLAY FINISHES AT THE TOTAL IT WAS DECLARED. Skipped work is processed work, so the bar is
    // complete rather than stranded at the last number that happened to be reported.
    next.total = Number.isFinite(total) ? total : steps.length;
    next.current = Number.isFinite(next.total) ? next.total : steps.length;
    next.stopped = true;
    next.finished = true;
    return next;
  }

  if (Array.isArray(report.steps) && report.steps.length) {
    steps = report.steps.map(copyStep);
  } else if (report.outcome) {
    steps = recordStep(steps, report, current);
  } else if (Number.isFinite(current) && current > 0) {
    // A BANNER THAT NAMES A POSITION IS A STEP BEING WORKED ON, and it is shown NOW (as `pending`) instead of
    // waiting for the outcome that will replace it.
    steps = recordRunningStep(steps, report, current);
  }

  if (steps.length) next.steps = steps;

  // A FINISHED RUN ACCEPTS NO LATER STEP. The session guard refuses those reports; carrying the flag here
  // keeps a stored/restored value honest too.
  if (prev.finished === true) {
    next.finished = true;
    next.stopped = prev.stopped === true;
  }

  return next;
}
