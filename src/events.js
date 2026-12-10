/**
 * Payload EVENTS — the write side of the payload's public API.
 *
 * A payload script reports what happened through ONE method, `IFY.event.send(...)`, and the
 * request travels the SAME path a client-data read travels:
 *
 *   PAGE facade -> CONTENT bridge -> local runtime -> this controller -> POST /api/event
 *
 * WHAT THIS CONTROLLER OWNS (identical to the retired `client/sw/events.js`)
 *   - the frame authorization: the SHARED rule (`./authorize.js`) with the OWNER lifecycle, so an
 *     event is accepted from a frame whose session owns it, under the account signed in now, with
 *     the request naming that run's own execution id;
 *   - the manifest contract: the type must be one the ACTIVE VERIFIED manifest declares, and the
 *     event NAME must match the pattern that declaration states;
 *   - the two fields the payload cannot know authoritatively: the SESSION (the session that owns
 *     the sending frame) and the PAYLOAD identity (`<id>@<version>`). A claim that contradicts
 *     either is refused, never silently rewritten;
 *   - delivery: the server's OWN answer. `ok: true` means the server STORED the event (201);
 *     anything else is the server's error code and message, unchanged.
 *
 * WHAT IT NEVER DOES: generate the event name (the facade does, from the same declaration), invent
 * a session or a payload identity, retry, queue, or report an event as delivered because the
 * message was sent locally.
 */

import { createAuthorizer, SESSION_LIFECYCLE } from './authorize.js';

/** Structured outcomes. Lowercase, like every other controller. */
export const EVENT_ERRORS = Object.freeze({
  name_required: 'name_required',
  type_required: 'type_required',
  invalid_event_name: 'invalid_event_name',
  invalid_event_session: 'invalid_event_session',
  invalid_event_payload: 'invalid_event_payload',
  invalid_event_data: 'invalid_event_data',
  undeclared_event_type: 'undeclared_event_type',
  payload_unavailable: 'payload_unavailable',
  unauthorized: 'unauthorized',
  not_delivered: 'not_delivered'
});

/** The approved client-generated session id format (mirrors the server's own rule). */
export const SESSION_ID_PATTERN = /^SESS-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/;

/** The generic event-name shape: the EVNT prefix and uppercase-alphanumeric segments. */
export const EVENT_NAME_PATTERN = /^EVNT(-[0-9A-Z]{2,8}){2,6}$/;

/** Bounded input sizes: an event is data, not a program. */
export const EVENT_LIMITS = Object.freeze({ maxName: 64, maxType: 64, maxData: 8192 });

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The event definitions a manifest declares, in declaration order. */
export function declaredEvents(manifest) {
  const events = manifest?.schema?.events;
  if (!Array.isArray(events)) return [];
  return events.filter(
    (entry) => entry && typeof entry === 'object' && typeof entry.type === 'string' && entry.type.trim()
  );
}

/**
 * The pattern a declaration states for one field, anchored, or null when it states none.
 *
 * A pattern the engine cannot compile is treated as no pattern: a broken declaration must never
 * become an error on the way out of a payload.
 */
export function patternOf(declaration, field) {
  const body = declaration?.[field];
  if (typeof body !== 'string' || !body.trim()) return null;
  try {
    return new RegExp(`^(?:${body})$`);
  } catch {
    return null;
  }
}

/**
 * The event controller.
 *
 * It answers ONE question: "may THIS context report THIS event, and did the SERVER accept it?"
 * Every input is either AUTHORITATIVE or CLAIMED and cross-checked; nothing claimed is trusted on
 * its own, and nothing is rewritten behind the caller's back.
 */
export function createEventController({
  payloads,
  sessions = null,
  api = null,
  auth = null,
  now = () => new Date(),
  log = () => {}
} = {}) {
  if (!payloads || typeof payloads.active !== 'function') {
    throw new Error('the event controller needs the payload pipeline');
  }
  if (!api || typeof api.event !== 'function') {
    throw new Error('the event controller needs the server API');
  }

  const iso = () => now().toISOString();
  const problems = [];
  const note = (step, detail) => {
    const entry = { step, detail: detail === undefined ? null : String(detail).slice(0, 160), at: iso() };
    problems.push(entry);
    if (problems.length > 20) problems.shift();
    // The sink may be a scoped logger or a plain function; both are accepted.
    if (typeof log?.problem === 'function') log.problem('event', { step });
    else if (typeof log === 'function') log(step, detail);
  };

  /**
   * The SHARED rule, with the OWNER lifecycle: an event reports something that has ALREADY
   * happened, so it can arrive after the run that owns the frame has finished — and with `any` the
   * request must name its own run, so a finished session cannot be borrowed by a stale sender.
   */
  const { authorize } = createAuthorizer({
    sessions,
    auth,
    now,
    log,
    note,
    lifecycle: SESSION_LIFECYCLE.any
  });
  const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra, at: iso() });

  /**
   * Reports ONE event for the frame that sent it.
   *
   * @param {object} input
   * @param {object} input.event - the claimed event: `{ name, type, session?, payload?, data? }`.
   * @param {object} input.context - the sender's own context (tab/frame/url/claims).
   * @returns {Promise<object>} `{ ok: true, event }` with the STORED event, or a structured
   *   refusal. It never throws.
   */
  async function send({ event = {}, context = {} } = {}) {
    if (!isPlainObject(event)) return refusal(EVENT_ERRORS.invalid_event_data, 'an event must be an object');

    // 1. AUTHORIZATION. No authorized session, no event — the same rule that decides a read.
    const allowed = await authorize(context);
    if (allowed.ok !== true) return { ...allowed };

    // 2. THE CONTRACT FIELDS, in the server's own order, so a caller sees the same code whichever
    //    side refuses first.
    const name = String(event.name ?? '').trim();
    if (!name) return refusal(EVENT_ERRORS.name_required, 'an event needs a name');
    if (name.length > EVENT_LIMITS.maxName) {
      return refusal(
        EVENT_ERRORS.invalid_event_name,
        `an event name may not exceed ${EVENT_LIMITS.maxName} characters`
      );
    }
    if (!EVENT_NAME_PATTERN.test(name)) {
      return refusal(EVENT_ERRORS.invalid_event_name, 'an event name must be an EVNT-* identifier');
    }

    const type = String(event.type ?? '').trim();
    if (!type) return refusal(EVENT_ERRORS.type_required, 'an event needs a type');
    if (type.length > EVENT_LIMITS.maxType) {
      return refusal(
        EVENT_ERRORS.undeclared_event_type,
        `an event type may not exceed ${EVENT_LIMITS.maxType} characters`
      );
    }

    const data = event.data === undefined ? {} : event.data;
    if (!isPlainObject(data)) return refusal(EVENT_ERRORS.invalid_event_data, 'event data must be a JSON object');

    let encoded = null;
    try {
      encoded = JSON.stringify(data);
    } catch {
      return refusal(EVENT_ERRORS.invalid_event_data, 'event data must be serializable as JSON');
    }
    if (typeof encoded !== 'string') {
      return refusal(EVENT_ERRORS.invalid_event_data, 'event data must be serializable as JSON');
    }
    if (encoded.length > EVENT_LIMITS.maxData) {
      return refusal(
        EVENT_ERRORS.invalid_event_data,
        `event data may not exceed ${EVENT_LIMITS.maxData} characters`
      );
    }

    // 3. THE SESSION — the one that owns the sending frame, which the payload cannot know.
    const sessionId = typeof allowed.session.sessionId === 'string' ? allowed.session.sessionId : null;
    if (!sessionId) {
      return refusal(EVENT_ERRORS.unauthorized, 'the session that owns this frame has no identifier', {
        reason: 'no_session_id'
      });
    }
    const claimedSession =
      typeof event.session === 'string' && event.session.trim() ? event.session.trim() : null;
    if (claimedSession && !SESSION_ID_PATTERN.test(claimedSession)) {
      return refusal(EVENT_ERRORS.invalid_event_session, 'an event session must be a SESS-* identifier');
    }
    if (claimedSession && claimedSession !== sessionId) {
      return refusal(EVENT_ERRORS.invalid_event_session, 'the event names another session', {
        reason: 'session_mismatch'
      });
    }

    // 4. THE ACTIVE VERIFIED PAYLOAD — its identity is the event's payload field, and its own
    //    manifest is the contract the type and the name are checked against.
    const active = payloads.active();
    if (active.ok !== true) {
      return refusal(EVENT_ERRORS.payload_unavailable, active.message ?? 'the active payload is not available', {
        blocked: active.blocked ?? active.error ?? null
      });
    }
    const manifest = active.record?.manifest ?? null;
    if (!isPlainObject(manifest)) {
      return refusal(EVENT_ERRORS.payload_unavailable, 'the active payload has no manifest');
    }

    const identity = `${active.id}@${active.version}`;
    const claimedPayload =
      typeof event.payload === 'string' && event.payload.trim() ? event.payload.trim() : null;
    if (claimedPayload && claimedPayload !== identity) {
      return refusal(EVENT_ERRORS.invalid_event_payload, 'the event names another payload', {
        reason: 'payload_mismatch'
      });
    }

    const declaration = declaredEvents(manifest).find((entry) => entry.type.trim() === type);
    if (!declaration) {
      return refusal(
        EVENT_ERRORS.undeclared_event_type,
        `the active payload does not declare the event type "${type}"`
      );
    }
    const pattern = patternOf(declaration, 'name');
    if (pattern && !pattern.test(name)) {
      return refusal(
        EVENT_ERRORS.invalid_event_name,
        `the event name does not match the pattern the active payload declares for "${type}"`
      );
    }

    // 5. DELIVERY — the SERVER'S answer, and nothing else. A message that was sent is not an event
    //    that was recorded.
    let answer = null;
    try {
      answer = await api.event({ name, type, session: sessionId, payload: identity, data });
    } catch (error) {
      note('event', error?.message ?? error);
      return refusal(EVENT_ERRORS.not_delivered, 'the event could not be sent', { reason: 'request_failed' });
    }

    if (answer?.ok !== true) {
      return refusal(
        answer?.error ?? EVENT_ERRORS.not_delivered,
        answer?.message ?? 'the server did not accept the event',
        { status: answer?.status ?? null, reason: 'server_refused' }
      );
    }

    return { ok: true, event: answer.event ?? null, payload: identity, session: sessionId, at: iso() };
  }

  return {
    send,
    /** The codes this controller answers with, for a surface or a diagnostic. */
    errors: () => ({ ...EVENT_ERRORS }),
    problems: () => problems.map((entry) => ({ ...entry }))
  };
}
