/**
 * THE SLOTS HANDLER — a FORWARD-ONLY event type.
 *
 * `slots` is declared `both` by the shipped payload. The dispatcher calls this handler for the local half and
 * forwards the same event to the main server once; this class is the local destination that makes the mode
 * legal, and it deliberately holds no state and performs no work of its own.
 *
 * WHAT IT NEVER DOES: it does not forward anything itself — that would deliver the event twice — it does not
 * touch a session, and it knows about no other event type.
 */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const refusal = (error, message) => ({ ok: false, error, message });

/** The event type this handler answers for — the same name the manifest and the main server use. */
const EVENT_TYPE = 'slots';

export class SlotsHandler {
  /** The one type this handler handles. */
  static type = EVENT_TYPE;

  /** The event type, as the dispatcher reads it. */
  get type() {
    return EVENT_TYPE;
  }

  /**
   * Answers the LOCAL half of a `both` event.
   *
   * The answer states which event was accepted so a log or a diagnostic can follow it; the forward itself is
   * the dispatcher's, so this handler must never perform one. No payload data is echoed back.
   *
   * @param {object} event - `{ type, data, sessionId?, executionId? }`
   * @param {object} context - the authenticated connection's own context
   * @returns {Promise<object>} an acknowledgement, never a refusal for a well-formed event
   */
  async handle(event = {}, context = {}) {
    if (!isPlainObject(event)) {
      return refusal('invalid_event', 'a slots event must be an object');
    }

    return {
      ok: true,
      type: EVENT_TYPE,
      forwarded: true,
      sessionId: event.sessionId ?? context.sessionId ?? null,
      executionId: event.executionId ?? context.executionId ?? null
    };
  }
}
