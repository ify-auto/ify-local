/**
 * THE ORGANIZER ACTION CLASS — `actions / organizer / report | decision | plan | team`.
 *
 * THE MAIN SESSION IS THE ROUTER, AND (with a plan) THE COORDINATOR. A sub-session's events never reach
 * another sub-session directly: a child reports to the local server, the server resolves the child's OWNING
 * MAIN SESSION from its own records, and only a member of that main session may have anything delivered to
 * another of its children. This class is the PROTOCOL half of that — it validates the request and hands it
 * to the session manager, which owns the parent/child registry (`group`, `childrenOf`) and the team's
 * coordination records. Nothing here keeps a registry, a queue or a transport of its own.
 *
 * WHAT IT OWNS, and all it owns: the five standard fields of an Organizer event (see
 * `docs/organizer-contract.md`), the four action names, and the rule that `from` is a CLAIM which must match
 * the trusted bridge identity of the document that sent it. The status/target vocabulary is here too, so one
 * list serves every action that carries an event.
 *
 * WHAT IT NEVER DOES: it does not decide which session may be addressed (the manager resolves that), it does
 * not schedule or assign anything (the manager's team state does), it does not deliver anything itself, and
 * it does not read a payload's answer — a child never receives another child's data.
 */


const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** The one `lan` this class serves. */
export const ORGANIZER_LAN = 'organizer';

/** The methods this class serves. The ActionsHandler reads this, never a prototype walk. */
const ACTIONS = Object.freeze(['report', 'decision', 'plan', 'team']);

/**
 * THE FIVE STATUSES, one list for `status` and `target` — because they are the same vocabulary asked as two
 * different questions. `status` is what IS happening; `target` is what the attempt is FOR. Nothing here ever
 * treats one as the other, and an unknown value is refused rather than coerced.
 */
export const ORGANIZER_STATUSES = Object.freeze(['running', 'success', 'fail', 'skip', 'stopped']);

/** The five standard fields, and the whole of them: anything else is refused by name. */
export const ORGANIZER_FIELDS = Object.freeze(['id', 'from', 'step', 'status', 'target']);

/**
 * THE ONE OPTIONAL FIELD — what a `fail` asks for (`auto` | `user`).
 *
 * It is beside the five, not among them: an event without it means `auto` (another attempt or another session can
 * resolve it), which is the behaviour every payload had before the field existed. Only a payload that KNOWS a person
 * is required says so, and the server then stops retrying that step and marks it for the operator.
 *
 * `user`  a person must act: a CAPTCHA, an OTP to type, a verification mail, an account or permission challenge.
 * `auto`  the payload is telling the server explicitly that a retry or another member may resolve it.
 */
export const ORGANIZER_NEEDS = Object.freeze(['auto', 'user']);

/** An id or a step name is a key, not prose. */
const ID_LIMIT = 64;
const STEP_LIMIT = 64;
const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** A status or a target, trimmed and lowercased — the vocabulary is the same five words either way. */
const statusOf = (value) => (typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null);

/**
 * VALIDATES ONE ORGANIZER EVENT: exactly `{ id, from, step, status, target }`, each one checked.
 *
 * The answer is a structured result, never a throw, and never a normalization: what comes back is the event
 * as it will be recorded, with the two statuses folded into the vocabulary and nothing else touched. An extra
 * field is refused rather than ignored — a field neither side documented is a field one side invented, and
 * the contract is where it gets added.
 *
 * @param {unknown} value - the action's own `data` (the standard event)
 * @returns {{ok: true, event: object} | {ok: false, error: string, message: string}}
 */
export function standardEvent(value) {
  if (!isPlainObject(value)) {
    return refusal('invalid_event_data', `an organizer event is { ${ORGANIZER_FIELDS.join(', ')} }`);
  }

  const extra = Object.keys(value).filter(
    (key) => ORGANIZER_FIELDS.includes(key) !== true && key !== 'needs'
  );
  if (extra.length > 0) {
    return refusal(
      'unknown_event_field',
      `an organizer event carries exactly ${ORGANIZER_FIELDS.join(', ')} (and optionally needs); "${extra[0]}" is not one of them`
    );
  }

  const id = text(value.id);
  if (!id) return refusal('event_id_required', 'an organizer event needs an id');
  if (id.length > ID_LIMIT || SEGMENT.test(id) !== true) {
    return refusal(
      'invalid_event_id',
      `an organizer event id is at most ${ID_LIMIT} characters of letters, digits, dot, dash or underscore`
    );
  }

  const from = text(value.from);
  if (!from) return refusal('from_required', 'an organizer event needs the session that sent it, in `from`');

  const step = text(value.step);
  if (!step) return refusal('step_required', 'an organizer event needs the step it concerns');
  if (step.length > STEP_LIMIT || SEGMENT.test(step) !== true) {
    return refusal(
      'invalid_step',
      `a step name is at most ${STEP_LIMIT} characters of letters, digits, dot, dash or underscore`
    );
  }

  const status = statusOf(value.status);
  if (!status) return refusal('status_required', 'an organizer event needs a status');
  if (ORGANIZER_STATUSES.includes(status) !== true) {
    return refusal('invalid_status', `a status is one of ${ORGANIZER_STATUSES.join(', ')}`);
  }

  const target = statusOf(value.target);
  if (!target) return refusal('target_required', 'an organizer event needs a target');
  if (ORGANIZER_STATUSES.includes(target) !== true) {
    return refusal('invalid_target', `a target is one of ${ORGANIZER_STATUSES.join(', ')}`);
  }

  /**
   * `needs` IS OPTIONAL AND ONLY MEANINGFUL ON A `fail`: an unknown word is refused by name rather than coerced,
   * because "the payload asked for a person" and "the payload said nothing" must never be confused.
   */
  const needs = value.needs === undefined ? null : statusOf(value.needs);
  if (value.needs !== undefined && ORGANIZER_NEEDS.includes(needs) !== true) {
    return refusal('invalid_needs', `needs is one of ${ORGANIZER_NEEDS.join(', ')}`);
  }
  if (needs !== null && status !== 'fail') {
    return refusal('needs_only_on_fail', 'needs describes a failure; it accompanies a `fail` report');
  }

  return { ok: true, event: { id, from, step, status, target, ...(needs ? { needs } : {}) } };
}

export class OrganizerHandler {
  /** The methods this class serves. */
  static actions = ACTIONS;

  /**
   * @param {object} options
   * @param {object} options.sessions - the session manager (`organizerReport`, `organizerDecision`)
   */
  constructor({ sessions } = {}) {
    const needed = ['organizerReport', 'organizerDecision', 'organizerPlan', 'organizerTeam'];
    if (!sessions || needed.some((method) => typeof sessions[method] !== 'function')) {
      throw new Error('the organizer action handler needs the session manager');
    }
    this.sessions = sessions;
  }

  /** The methods this class serves. */
  get actions() {
    return ACTIONS;
  }

  /**
   * ONE CHILD'S REPORT, ROUTED THROUGH ITS OWNING MAIN SESSION.
   *
   * THE SESSION IS THE TRUSTED ONE — the bridge that carried the event belongs to exactly one session — and
   * `from` must AGREE with it. That is the whole identity rule: a document cannot report on behalf of another
   * session, because the only field it could lie in is the one that has to match.
   *
   * @param {object} data - the standard event `{ id, from, step, status, target }`
   * @param {object} context - `{ sessionId, executionId, requestedBy? }` — the trusted bridge context
   * @returns {Promise<object>} the main session's own record of the event, or a named refusal
   */
  async report(data = {}, context = {}) {
    const sessionId = text(context.sessionId);
    if (!sessionId) return refusal('unauthorized', 'an organizer event must come from a session document');

    const parsed = standardEvent(data);
    if (parsed.ok !== true) return parsed;
    if (parsed.event.from !== sessionId) {
      // THE CLAIM IS CROSS-CHECKED, and refused rather than corrected: rewriting `from` would record an event
      // under a name the payload never wrote, and answering as if it were fine would hide a bug in the
      // payload's own identity handling.
      return refusal('identity_mismatch', 'an organizer event must name the session that sent it, in `from`', {
        claimed: parsed.event.from,
        sessionId
      });
    }

    const result = await this.sessions.organizerReport(sessionId, {
      event: parsed.event,
      executionId: text(context.executionId)
    });
    return isPlainObject(result) ? result : refusal('request_failed', 'the organizer report produced no answer');
  }

  /**
   * ONE DECISION, FROM A MEMBER OF THE MAIN SESSION TO ONE CHILD OF IT.
   *
   * The request is `{ to, correlates?, event }`: the recipient and the correlation id are ROUTING metadata and
   * live beside the standard event, never inside it — the five fields stay the five fields on both sides of
   * the exchange. The manager checks that both ends belong to the same main session before anything is
   * delivered, so a child reaches no one outside its own main session.
   *
   * @param {object} data - `{ to, correlates?, event }`
   * @param {object} context - `{ sessionId, requestedBy? }` — the trusted bridge context
   * @returns {Promise<object>} the delivery's outcome, or a named refusal
   */
  async decision(data = {}, context = {}) {
    const sessionId = text(context.sessionId);
    if (!sessionId) return refusal('unauthorized', 'an organizer decision must come from a session document');

    if (!isPlainObject(data)) {
      return refusal('invalid_event_data', 'an organizer decision is { to, correlates?, event }');
    }
    const extra = Object.keys(data).filter((key) => key !== 'to' && key !== 'correlates' && key !== 'event');
    if (extra.length > 0) {
      return refusal(
        'unknown_event_field',
        `an organizer decision carries to, correlates and event; "${extra[0]}" is not one of them`
      );
    }

    const to = text(data.to);
    if (!to) return refusal('recipient_required', 'an organizer decision needs the child it is for, in `to`');

    const parsed = standardEvent(data.event);
    if (parsed.ok !== true) return parsed;
    if (parsed.event.from !== sessionId) {
      return refusal('identity_mismatch', 'an organizer decision must name the session that sent it, in `from`', {
        claimed: parsed.event.from,
        sessionId
      });
    }

    const result = await this.sessions.organizerDecision(sessionId, {
      to,
      event: parsed.event,
      correlates: text(data.correlates),
      requestedBy: text(context.requestedBy) ?? 'payload'
    });
    return isPlainObject(result) ? result : refusal('request_failed', 'the organizer decision produced no answer');
  }

  /**
   * THE TEAM'S SHARED WORKFLOW, DECLARED BY THE PAYLOAD.
   *
   * THIS IS THE ONE PLACE THE SERVER LEARNS WHAT THE WORK IS. It has no steps of its own and no idea what a
   * site needs, so the main session's coordinator states the workflow once: the steps, their dependencies,
   * their exclusivity, the member targets, the one authentication step, and the final objective. The manager
   * validates it (`session/team.js`), keeps it, and schedules from it — one plan per main session.
   *
   * The request is strictly `{ plan }`: the plan is the action's own argument, exactly as the five fields are
   * a report's, and any other key is refused by name so a payload cannot smuggle a second meaning in.
   *
   * @param {object} data - `{ plan }`
   * @param {object} context - `{ sessionId, executionId? }` — the trusted bridge context
   * @returns {Promise<object>} the main session's plan record and team view, or a named refusal
   */
  async plan(data = {}, context = {}) {
    const sessionId = text(context.sessionId);
    if (!sessionId) return refusal('unauthorized', 'an organizer plan must come from a session document');

    if (!isPlainObject(data)) return refusal('invalid_event_data', 'an organizer plan is { plan }');
    const extra = Object.keys(data).filter((key) => key !== 'plan');
    if (extra.length > 0) {
      return refusal('unknown_event_field', `an organizer plan carries plan; "${extra[0]}" is not one of them`);
    }
    // THE PLAN'S OWN SHAPE IS THE MANAGER'S TO JUDGE (`session/team.js`), so a value that is not an object is
    // refused there as `invalid_plan` — one vocabulary for one validation, never two.
    if (data.plan === undefined) {
      return refusal('plan_required', 'an organizer plan needs the workflow it declares, in `plan`');
    }

    const result = await this.sessions.organizerPlan(sessionId, {
      plan: data.plan,
      executionId: text(context.executionId)
    });
    return isPlainObject(result) ? result : refusal('request_failed', 'the organizer plan produced no answer');
  }

  /**
   * THE TEAM, AS THE CALLING MEMBER MAY READ IT.
   *
   * A member asks what its team is doing — the objective, the shared steps, the assignments, the other
   * members, and its own assignment and authentication. It is a READ: nothing here decides anything, and the
   * answer is scoped to the caller's own main session by the manager, never by the caller.
   *
   * The request carries nothing: it is `{}`, and an undocumented key is refused by name.
   *
   * @param {object} data - `{}`
   * @param {object} context - `{ sessionId, executionId? }` — the trusted bridge context
   * @returns {Promise<object>} the team view, or a named refusal
   */
  async team(data = {}, context = {}) {
    const sessionId = text(context.sessionId);
    if (!sessionId) return refusal('unauthorized', 'an organizer team read must come from a session document');

    if (!isPlainObject(data)) return refusal('invalid_event_data', 'an organizer team read carries nothing');
    const extra = Object.keys(data);
    if (extra.length > 0) {
      return refusal('unknown_event_field', `an organizer team read carries nothing; "${extra[0]}" is not one of them`);
    }

    const result = await this.sessions.organizerTeam(sessionId, { executionId: text(context.executionId) });
    return isPlainObject(result) ? result : refusal('request_failed', 'the organizer team read produced no answer');
  }
}

