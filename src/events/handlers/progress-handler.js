/**
 * THE PROGRESS HANDLER — one event type, one file, no routing.
 *
 * `progress` is the first type implemented locally. It is DELIVERED by the dispatcher, which
 * resolves this class from the event's own `type`; this file never decides whether a `progress`
 * event should be local, forwarded, both or off — the declaration does.
 *
 * WHAT IT OWNS: turning one raw `progress` event into the session manager's own call. The
 * manager remains the only interpreter of the fields (it normalizes with `session/progress.js`)
 * and the only authority on the session/execution the event belongs to; this class supplies the
 * event's context and nothing else.
 *
 * WHAT IT NEVER DOES: it does not know about any other event type, it does not forward anything,
 * and it does not store progress itself.
 */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const refusal = (error, message) => ({ ok: false, error, message });

/** The event type this handler answers for — the same name the manifest and the main server use. */
const EVENT_TYPE = 'progress';

export class ProgressHandler {
  /** The one type this handler handles. */
  static type = EVENT_TYPE;

  /**
   * @param {object} options
   * @param {object} options.sessions - the session manager (`progress`).
   */
  constructor({ sessions } = {}) {
    if (!sessions || typeof sessions.progress !== 'function') {
      throw new Error('the progress handler needs the session manager');
    }
    this.sessions = sessions;
  }

  /** The event type, as the dispatcher reads it. */
  get type() {
    return EVENT_TYPE;
  }

  /**
   * Applies one progress event.
   *
   * The notification contract nests the payload's own object under `data`; a flat object is accepted
   * too, because the manager's normalizer reads only the five progress fields and ignores an envelope.
   * THE SESSION comes from the trusted context the bridge built — never from the event — so one
   * document can never write progress into another session's card.
   *
   * @param {object} event - `{ type, data, sessionId?, executionId? }`
   * @param {object} context - `{ sessionId }` of the session that owns the document
   * @returns {Promise<object>} the session manager's own result (stored, or a structured refusal)
   */
  async handle(event = {}, context = {}) {
    const sessionId = typeof context.sessionId === 'string' ? context.sessionId.trim() : '';
    if (!sessionId) {
      return refusal('unauthorized', 'a progress event must come from a session document');
    }

    const payload = isPlainObject(event.data)
      ? isPlainObject(event.data.data)
        ? event.data.data
        : event.data
      : null;

    const result = await this.sessions.progress({
      sessionId,
      executionId: typeof event.executionId === 'string' && event.executionId ? event.executionId : null,
      data: payload
    });

    return isPlainObject(result) ? result : refusal('request_failed', 'the progress handler produced no answer');
  }
}
