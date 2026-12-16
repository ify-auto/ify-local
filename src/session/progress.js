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
 *   status   string   the payload's own step outcome/status ("success", "fail", "skip", "done", "Processing", …)
 *   message  string   the step name/description (a longer description when the status is a banner)
 *   audio    string   a LOGICAL sound name the payload asks for, from `media/audio.js` (§5 of the upgrade)
 *   reason   string   WHY a step was not attempted (a dependency that failed, a decision that forbade it)
 *   current  number   completed units / the 1-based index of the step just reported
 *   total    number   total units / total steps
 *   steps    array    OPTIONAL explicit step list (objects with a name and one of the four outcomes)
 *
 * FOUR STEP OUTCOMES ARE RECOGNIZED, because they are the values the payload reports for a step:
 * `success`, `fail`, `skip` and `done`.
 *
 *   - `success` is the normal result of a step that RAN and worked. It is never replaced by anything.
 *   - `done` means "this step was already successful and was therefore NOT executed again" — the report a
 *     retry, a resume or a repeated execution makes when it meets its own earlier result. It is a
 *     COMPLETED step (it counts as finished, and it satisfies completion) but it is not the report of a
 *     run: `isCompleteSuccess` still requires the run's own last word to be an explicit `success`.
 *   - `skip` means "not attempted, and here is why" (`reason`): a dependency that did not succeed, or a
 *     decision that forbade it. A step is NEVER skipped merely because it was already successful — that is
 *     `done`.
 *   - `fail` means the attempt ended without working.
 *
 * A status of `stop` (or `stopped`) means the automation has ended; the remaining declared steps become
 * `skip` at that point and no later report extends the display.
 *
 * Strings are trimmed and capped; numbers must be finite and non-negative (decimals are kept). A supplied
 * field that is malformed is DROPPED rather than failing the whole event, so one bad number cannot stop a
 * progress update. An `audio` this client has no sound for is dropped the same way — and it never refuses
 * the event, because a sound is decoration on top of the record. Unknown extra properties are ignored. An
 * event that carries no usable field at all is refused, because there would be nothing to display.
 */

import { audioTypeOf } from '../media/audio.js';

/** The longest text the card will keep for one field. */
export const TEXT_LIMIT = 200;

/** The four step outcomes the payload reports. */
export const STEP_OUTCOMES = Object.freeze(['success', 'fail', 'skip', 'done']);

/** The outcomes that mean the step is FINISHED — the ones a stop does not turn into a skip. */
export const STEP_COMPLETE = Object.freeze(['success', 'fail', 'done']);

/**
 * The most step rows one session keeps. A payload's `total` is display data, not permission to allocate
 * an unbounded list when it reports a stop; a corrupt/absurd count is capped.
 */
export const STEP_LIMIT = 200;

/**
 * THE SHAPE OF A PROXY ID — the one thing `appointmentProxy` may carry.
 *
 * It is the same alphabet a proxy record's id uses (`PRX-…`), so a payload cannot put prose (or a name, or a URL) into
 * a field a surface renders. Anything else is dropped, and the update it arrived with is still recorded.
 */
const PROXY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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
  if (status === 'done') return 'done';
  return null;
}

/** True when a step outcome means the step is FINISHED (`success`, `fail`, `done`). */
export function isStepComplete(status) {
  return STEP_COMPLETE.includes(status);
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
    const reason = text(entry.reason);
    if (reason) step.reason = reason;
    steps.push(step);
  }

  return steps;
}

/** A copied step, so a later update never mutates a value already handed to a surface. */
const copyStep = (step) => ({
  name: step.name,
  status: step.status,
  ...(step.message ? { message: step.message } : {}),
  ...(step.reason ? { reason: step.reason } : {})
});

/** A synthetic name for a declared step the payload has not named. */
const stepName = (index) => `Step ${index + 1}`;

/**
 * THE ROW THAT ALREADY CARRIES THIS STEP'S NAME — its `name`, or the `message` it was reported with.
 *
 * A payload reports its steps ONE ASSIGNMENT AT A TIME, and each assignment restarts `current` at 1. Recording by
 * position therefore made every assignment overwrite the one before it: a live member that had finished AUTH and was
 * given `SLOTS` showed `[AUTH:success, Step 2:pending, SLOTS:pending]` — its own AUTH row was rewritten by the next
 * assignment's first position, and the panel lost the very history an operator reads to follow a run. Naming the row
 * makes a step's row its own for the whole run, whatever assignment reports it.
 */
function indexOfNamedStep(next, incoming) {
  const wanted = typeof incoming.message === 'string' && incoming.message ? incoming.message : null;
  if (!wanted) return -1;
  return next.findIndex((row) => row.name === wanted || row.message === wanted);
}

/** Whether a slot is still an unnamed placeholder — the only kind a NEW named step may take over. */
const isPlaceholder = (row) =>
  !row || (row.status === 'pending' && /^Step \d+$/.test(String(row.name ?? '')));

/**
 * WHERE A NAMED STEP GOES: its own position when that slot is still an unnamed placeholder, otherwise the end.
 *
 * Taking an occupied slot is what produced the duplicates and the lost rows; a step that does not belong there is
 * appended, so every step of the run keeps one row and its own history.
 */
function slotForNamed(next, position) {
  /** No usable position (a banner that names no step index): it goes at the end. */
  if (!Number.isFinite(position) || position < 0) return next.length;
  /** Beyond the list: its own slot, which the caller pads with the unnamed gaps before it. */
  if (position >= next.length) return Math.min(position, STEP_LIMIT - 1);
  /** Inside the list: only a slot no step has claimed yet. */
  return isPlaceholder(next[position]) ? position : next.length;
}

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
  const position = Math.min(raw, STEP_LIMIT - 1);

  /** A step that already has a row KEEPS that row: its outcome is updated where the operator already sees it. */
  const named = indexOfNamedStep(next, incoming);
  let index = named >= 0 ? named : incoming.message ? slotForNamed(next, position) : position;

  // A gap the payload has not named yet is PENDING, not skipped: only a stop turns it into a skip.
  while (next.length <= index && next.length < STEP_LIMIT) next.push({ name: stepName(next.length), status: 'pending' });

  const existing = next[index];

  /**
   * HISTORY IS NEVER REWRITTEN BY `done`. A step that already reported `success` keeps it: the later `done`
   * says the work was met again, not that the step is something else now. A step that runs AFTER its `done`
   * is upgraded to the `success` it earned, and a `done` for a position nobody reported becomes that row's
   * outcome (the display a resumed run needs).
   */
  const outcome = incoming.outcome === 'done' && existing?.status === 'success' ? 'success' : incoming.outcome;

  next[index] = {
    name: incoming.message ?? existing?.name ?? stepName(index),
    status: outcome,
    ...(incoming.message ? { message: incoming.message } : {}),
    ...(incoming.reason ? { reason: incoming.reason } : {})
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
  const position = Math.min(raw, STEP_LIMIT - 1);

  /** The same rule as an outcome: a step has ONE row, and a banner for it never takes another step's place. */
  const named = indexOfNamedStep(next, incoming);
  /**
   * A BANNER NAMES NO OUTCOME, so it may never rewrite a step that is already decided — and it may not take a decided
   * step's row either. `{ status: 'Waiting for 2FA', message: 'still waiting' }` arriving while AUTH's row says
   * `success` is a status line about the RUN, not a new step; appending it turned one row into two and pushed a
   * non-step into the list. A new name only lands where nothing is decided: a free slot, or the end.
   */
  if (named < 0 && incoming.message && position < next.length && !isPlaceholder(next[position])) return next;
  const index = named >= 0 ? named : incoming.message ? slotForNamed(next, position) : position;

  while (next.length <= index && next.length < STEP_LIMIT) next.push({ name: stepName(next.length), status: 'pending' });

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
  // not already finished (success/fail/done) is uncompleted and therefore becomes skip.
  const completed = Number.isFinite(current) ? Math.min(Math.max(0, Math.floor(current)), STEP_LIMIT) : next.length;
  const size = Math.max(declared, next.length, completed);

  while (next.length < size) next.push({ name: stepName(next.length), status: 'pending' });

  for (let index = 0; index < next.length; index += 1) {
    if (isStepComplete(next[index].status)) continue;
    next[index] = {
      ...next[index],
      name: next[index].name || stepName(index),
      status: 'skip',
      reason: next[index].reason ?? 'the run stopped before this step'
    };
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
  /**
   * THE SOUND IS THE PAYLOAD'S CHOICE, VALIDATED — never inferred. `audioTypeOf` accepts one of the names
   * this client ships and nothing else: a file name, a path, a URL or an unknown word is DROPPED, and the
   * update it arrived with is still recorded. That is the whole server-side rule; it never maps a status or
   * an event type onto a sound of its own.
   */
  const askedAudio = typeof data.audio === 'string' && data.audio.trim() ? data.audio : null;
  const audio = askedAudio ? audioTypeOf(askedAudio) : null;
  /**
   * WHICH PROXY HOLDS THE ACTIVE APPOINTMENT — reported by the payload, never inferred by the server.
   *
   * An appointment belongs to the egress that created it, and a payload that keeps it across a rotation must say which
   * proxy that was. It is an ID (`PRX-…`), so it is validated as one and dropped when it is anything else; the field is
   * carried forward by `mergeProgress`, which is what makes it survive the steps that follow.
   */
  const askedProxy = typeof data.appointmentProxy === 'string' ? data.appointmentProxy.trim() : '';
  const appointmentProxy = askedProxy && PROXY_ID.test(askedProxy) ? askedProxy : null;
  /**
   * A RESULT WORD RETIRES THE LEGACY CARRIER.
   *
   * `appointmentProxy` on a progress report used to be the only way a payload could say "this proxy created the
   * appointment", and it is still accepted for a payload that sends nothing else. The moment the report states
   * `appointmentResult`, the appointment is a fact the local server keeps in its own record
   * (`session/appointment.js`) — progress must not also carry the id, or a FAILED attempt would overwrite the id
   * of the last successful one through the legacy fallback a card reads.
   */
  const appointmentReport = typeof data.appointmentResult === 'string' || isPlainObject(data.appointment);

  const progress = {
    status: text(data.status),
    message: text(data.message),
    audio,
    reason: text(data.reason),
    current: count(data.current),
    total: count(data.total),
    // THE STEP OUTCOME IS THE PAYLOAD'S STATUS, never a second field the payload does not send.
    outcome: stepStatusOf(data.status),
    // A stopped automation is a terminal report; the merge below turns the rest into skips.
    stopped: isStopStatus(data.status) === true
  };
  // An audio that was ASKED FOR and is not one of ours is reported as such — the event is still accepted.
  if (askedAudio && audio === null) progress.audioRejected = true;
  if (appointmentProxy && !appointmentReport) progress.appointmentProxy = appointmentProxy;
  if (steps.length) progress.steps = steps;

  const usable =
    progress.status !== null ||
    progress.message !== null ||
    progress.audio !== null ||
    progress.audioRejected === true ||
    progress.current !== null ||
    progress.total !== null ||
    progress.stopped === true ||
    Boolean(progress.appointmentProxy) ||
    Boolean(appointmentReport) ||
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
/**
 * THE MAIN SESSION'S OWN PROGRESS — the whole group's work, aggregated from its children.
 *
 * WHY IT LIVES HERE. `progress.js` is the ONE interpreter of what a payload reported (the module note above),
 * so the group's total is computed from the same records the individual cards show, by the same module. The
 * main session is the authoritative group-level progress source: a surface never sums cards itself, and the
 * server never invents a number a child did not report.
 *
 * THE AGGREGATION RULES, exactly:
 *
 *   1. THE UNIT IS ONE STEP OF ONE CHILD. Each child contributes the rows of its own stored, merged progress
 *      (`mergeProgress`), which keeps ONE row per declared position. A retry that reports the same step again
 *      replaces its row; it never adds one. A `done` for a row that already said `success` leaves it
 *      `success`. So no step and no child is ever counted twice, whatever the payload repeated.
 *   2. DECLARED BUT UNREPORTED WORK IS COUNTED ONCE, AS `pending`. When a child's `progress.total` is larger
 *      than its row count, the difference is `pending` work: the payload declared it and has not reported it
 *      yet. The count is capped (`STEP_LIMIT`) so a corrupt total cannot allocate a list.
 *   3. NOTHING DECLARED IS NOTHING COUNTED. A child with no progress record contributes no step rows at all
 *      (it is in the child buckets only). The aggregate never invents work for it.
 *   4. `running` vs `pending` IS THE CHILD'S LIFECYCLE, NOT A GUESS: a `pending` row of a child that is in
 *      flight (OPEN, or still starting) is `running`; the same row on an idle or stopped child is `pending`.
 *   5. `current / total` ARE STEP COUNTS: `current` is every row that is decided (`success`, `done`, `skip`,
 *      `fail`, `blocked`, `stopped`), `total` is every row. `percent` is `current / total * 100` and is `null`
 *      when `total` is 0 — the denominator is never invented, so there is no percentage before there is work.
 *   6. THE STATUS IS DERIVED, in this order: `empty` (no children), `completed` (every child completed by the
 *      one definition, `isCompleteSuccess`), `failed` (a child failed, or a step did), `stopped` (every child
 *      STOP and none completed), `running` (a child is in flight), `pending` (nothing reported yet), `mixed`.
 *   7. IT IS A PURE FUNCTION OF THE CHILDREN IT IS GIVEN. Called twice with the same children it answers the
 *      same numbers — there is no running total to drift, and a child that is removed simply stops
 *      contributing.
 *
 * @param {Array<{id?: string, state?: string, transition?: string|null, progress?: object|null,
 *   completed?: boolean, error?: object|null}>} children
 * @returns {{children: {total: number, running: number, idle: number, stopped: number, failed: number,
 *   completed: number}, steps: {total: number, pending: number, running: number, success: number,
 *   done: number, skip: number, fail: number, blocked: number, stopped: number},
 *   current: number, total: number, percent: number|null, status: string, message: string, at: string}}
 */
export function groupProgress(children) {
  const list = Array.isArray(children) ? children.filter((child) => isPlainObject(child)) : [];
  const steps = {
    total: 0,
    pending: 0,
    running: 0,
    success: 0,
    done: 0,
    skip: 0,
    fail: 0,
    blocked: 0,
    stopped: 0
  };
  const counts = { total: list.length, running: 0, idle: 0, stopped: 0, failed: 0, completed: 0 };
  /**
   * THE SAME NUMBERS, PER STEP NAME — the main session's answer to "which of the workflow's steps are done?".
   *
   * The counts above say how much is finished; they cannot say WHICH step is failing on which member, and an operator
   * watching a team needs exactly that. One entry per name, in the order the names first appear, so a surface can read
   * the workflow's own steps (`AUTH`, `APPLICATION`, …) instead of a total that means nothing on its own.
   */
  const byStep = new Map();
  const tally = (name, status, inFlight) => {
    const entry = byStep.get(name) ?? {
      name,
      total: 0,
      pending: 0,
      running: 0,
      success: 0,
      done: 0,
      skip: 0,
      fail: 0,
      blocked: 0,
      stopped: 0
    };
    entry.total += 1;
    if (status === 'pending') {
      if (inFlight) entry.running += 1;
      else entry.pending += 1;
    } else if (Object.prototype.hasOwnProperty.call(entry, status) && status !== 'total' && status !== 'running') {
      entry[status] += 1;
    }
    byStep.set(name, entry);
  };
  let current = 0;
  let reported = 0;
  let anyFailed = false;

  for (const child of list) {
    const inFlight = child?.state === 'OPEN' || child?.transition === 'starting';
    if (inFlight) counts.running += 1;
    else if (child?.state === 'STOP') counts.stopped += 1;
    else counts.idle += 1;
    if (child?.completed === true) counts.completed += 1;
    if (child?.error && !inFlight) {
      counts.failed += 1;
      anyFailed = true;
    }

    const stored = isPlainObject(child?.progress) ? child.progress : null;
    if (!stored) continue;
    reported += 1;

    const rows = Array.isArray(stored.steps) ? stored.steps.filter((step) => isPlainObject(step)) : [];
    // Rule 2: the payload's own declared total fills what it has not reported yet, once, as pending work.
    const declared =
      typeof stored.total === 'number' && Number.isFinite(stored.total)
        ? Math.min(Math.max(0, Math.floor(stored.total)), STEP_LIMIT)
        : rows.length;
    const size = Math.max(rows.length, declared);

    for (let index = 0; index < size; index += 1) {
      const status = rows[index]?.status ?? 'pending';
      const name = String(rows[index]?.name || `Step ${index + 1}`);
      steps.total += 1;
      tally(name, status, inFlight);
      if (status === 'pending') {
        // Rule 4: the same unreported row is "running" only while its child is in flight.
        if (inFlight) steps.running += 1;
        else steps.pending += 1;
        continue;
      }
      current += 1;
      if (status === 'fail') anyFailed = true;
      if (Object.prototype.hasOwnProperty.call(steps, status) && status !== 'total' && status !== 'running') {
        steps[status] += 1;
      }
    }
  }

  const total = steps.total;
  const percent = total > 0 ? (current / total) * 100 : null;

  // Rule 6: the one derived status, in the documented order.
  const status =
    list.length === 0
      ? 'empty'
      : counts.completed === list.length
        ? 'completed'
        : anyFailed
          ? 'failed'
          : counts.stopped === list.length && counts.completed === 0
            ? 'stopped'
            : counts.running > 0
              ? 'running'
              : reported === 0
                ? 'pending'
                : 'mixed';

  /**
   * THE EGRESS THAT HOLDS AN APPOINTMENT — the MAIN session's own answer.
   *
   * An appointment belongs to the egress that created it, and the payload that booked it says which proxy holds
   * it. That fact used to be derivable only from a CHILD's progress record, so a main session whose children had
   * been reloaded out of the page, pruned, or read from their stored rows could show nothing at all while the
   * appointment plainly existed. The aggregate is therefore computed HERE, where every child record is in hand,
   * and it is what the parent card reads.
   *
   * THE AUTHORITY IS THE CHILD'S APPOINTMENT RECORD (`child.appointment`, `session/appointment.js`), which is
   * written only by a confirmed booking and survives a rotation; `progress.appointmentProxy` is the LEGACY carrier
   * and remains the fallback for a session whose record predates this build.
   *
   * Distinct values only, in the children's own order, so two members sharing one egress read as one. Nothing is
   * invented: no child reported one, and the key is simply absent.
   */
  const appointmentProxies = [];
  for (const child of list) {
    const record = isPlainObject(child?.appointment) ? child.appointment : null;
    const reported = record?.hasSuccess === true && typeof record.proxyId === 'string' && record.proxyId
      ? record.proxyId
      : isPlainObject(child?.progress)
        ? child.progress.appointmentProxy
        : null;
    if (typeof reported === 'string' && reported && appointmentProxies.includes(reported) !== true) {
      appointmentProxies.push(reported);
    }
  }


  return {
    children: counts,
    /** The counts, plus `byStep` — one entry per step name, so a surface can show WHICH step is where. */
    steps: { ...steps, byStep: [...byStep.values()] },
    current,
    total,
    percent,
    status,
    message: groupMessage(status, counts, steps, current, total),
    ...(appointmentProxies.length > 0
      ? { appointmentProxy: appointmentProxies[0], appointmentProxies }
      : {}),
    at: new Date().toISOString()
  };
}

/** One human line for the group's progress region. Never a claim the numbers do not support. */
function groupMessage(status, counts, steps, current, total) {
  if (status === 'empty') return 'no session in this group yet';
  const where = `step ${current} of ${total}`;
  if (status === 'completed') return `every session completed its workflow (${where})`;
  if (status === 'failed') {
    return counts.failed > 0
      ? `${counts.failed} session${counts.failed === 1 ? '' : 's'} failed (${where})`
      : `${steps.fail} step${steps.fail === 1 ? '' : 's'} failed (${where})`;
  }
  if (status === 'stopped') return `every session is stopped (${where})`;
  if (status === 'running') {
    return `${counts.running} of ${counts.total} session${counts.total === 1 ? '' : 's'} running (${where})`;
  }
  if (status === 'pending') return 'no session has reported anything yet';
  return `${counts.completed} of ${counts.total} session${counts.total === 1 ? '' : 's'} completed (${where})`;
}

export function isCompleteSuccess(progress) {
  if (!isPlainObject(progress)) return false;
  if (progress.outcome !== 'success') return false;
  if (progress.stopped === true) return false;

  const steps = Array.isArray(progress.steps) ? progress.steps : [];
  if (steps.length === 0) return false;
  // A `done` step is a step that succeeded and was met again, so it counts as a successful one; anything
  // else — one `fail`, one `skip`, one `pending` — means the workflow did not complete.
  if (steps.some((step) => step?.status !== 'success' && step?.status !== 'done')) return false;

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

  /**
   * AN APPOINTMENT-ONLY REPORT IS NOT A BANNER.
   *
   * `Flow` sends the appointment's own fields beside the step that produced them, and again after a repair or a
   * rotation. Such a report carries no status, no message, no numbers and no step list, so merging it as a banner
   * would blank the status and the message the operator is reading. It therefore changes NOTHING here: the
   * appointment is the local server's own record (`session/appointment.js`), and the only thing this merge keeps is
   * the LEGACY id (`appointmentProxy`), which an older payload sends alone and a card may still fall back to.
   */
  const appointmentOnly =
    report.status === null &&
    report.message === null &&
    report.audio === null &&
    report.reason === null &&
    report.current === null &&
    report.total === null &&
    report.outcome === null &&
    report.stopped !== true &&
    !Array.isArray(report.steps);
  if (appointmentOnly) {
    return typeof report.appointmentProxy === 'string'
      ? { ...prev, appointmentProxy: report.appointmentProxy }
      : { ...prev };
  }


  const next = {
    status: report.status ?? null,
    message: report.message ?? null,
    audio: report.audio ?? null,
    reason: report.reason ?? null,
    current,
    total,
    outcome: report.outcome ?? null,
    /**
     * THE PROXY THAT HOLDS THE APPOINTMENT SURVIVES EVERY LATER STEP. It is a fact about the appointment, not about the
     * report that told us: a rotation, a guard, a photo attempt — none of them change which proxy created it, so the
     * value is carried from the previous record unless this report names a new one (a repair that re-created it does).
     */
    ...(report.appointmentProxy ?? prev.appointmentProxy
      ? { appointmentProxy: report.appointmentProxy ?? prev.appointmentProxy }
      : {})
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
