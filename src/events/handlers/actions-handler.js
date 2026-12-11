/**
 * THE ACTIONS HANDLER — one event type, one file, no routing table of its own.
 *
 * `actions` is an ordinary event type. The manifest declares it, the dispatcher delivers it according to
 * that declaration, and the bridge sends it from the session's own document. This class is only the
 * LOCAL DESTINATION for that type, and it reads exactly three fields from the payload's `data`:
 *
 *   lan      the ACTION CLASS (`proxy`, `ui`, `organizer`)
 *   action   the method under that class (`proxy.rotation`, `ui.render`, `ui.trigger`)
 *   data     the action's own payload
 *
 * NOTHING IS INVENTED. There is no command queue, no second transport and no per-action event type:
 * every action travels the same declared `actions` event, through the same authorization and the same
 * session identity, and answers with the same handler result. A class registers which methods it serves
 * (`static actions`), so an unknown `lan` or `action` is refused BY NAME rather than by a prototype walk.
 */

import { OrganizerHandler } from './organizer-handler.js';
import { ProxyHandler } from './proxy-handler.js';
import { UIHandler } from './ui-handler.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const refusal = (error, message) => ({ ok: false, error, message });

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** The event type this handler answers for — the same name the manifest and the main server use. */
const EVENT_TYPE = 'actions';

export class ActionsHandler {
  /** The one type this handler handles. */
  static type = EVENT_TYPE;

  /**
   * @param {object} options
   * @param {object} options.sessions - the session manager the action classes call.
   */
  constructor({ sessions } = {}) {
    /**
     * lan -> action class. Each class states the methods it serves; this map is the whole routing table,
     * and adding a class is one line here plus its own file.
     */
    this.classes = new Map([
      ['proxy', new ProxyHandler({ sessions })],
      ['ui', new UIHandler({ sessions })],
      // THE MAIN SESSION'S OWN EVENTS: one child reports to the server, and a member of its main session has
      // a decision delivered back into one child (see `docs/organizer-contract.md`).
      ['organizer', new OrganizerHandler({ sessions })]
    ]);
  }

  /** The event type, as the dispatcher reads it. */
  get type() {
    return EVENT_TYPE;
  }

  /** The action classes this handler serves (`lan` values), for a diagnostic or a test. */
  lans() {
    return [...this.classes.keys()];
  }

  /**
   * Applies ONE `actions` event.
   *
   * THE ENVELOPE IS THE EVENT'S `data`: `{ lan, action, data }`. It is NOT unwrapped further — the inner
   * `data` is the action's own argument, and an action that needs nothing simply omits it.
   *
   * @param {object} event - `{ type, data, sessionId?, executionId? }`
   * @param {object} context - `{ sessionId, executionId, requestedBy? }` — the trusted bridge context
   * @returns {Promise<object>} the action's own result, or a named refusal
   */
  async handle(event = {}, context = {}) {
    if (!isPlainObject(event)) return refusal('invalid_event', 'an actions event must be an object');

    const envelope = isPlainObject(event.data) ? event.data : {};

    const lan = text(envelope.lan);
    if (!lan) return refusal('action_class_required', 'an actions event needs a `lan`');

    const handler = this.classes.get(lan);
    if (!handler) {
      return refusal('unknown_action_class', `"${lan}" is not an action class this server serves (${[...this.classes.keys()].join(', ')})`);
    }

    const action = text(envelope.action);
    if (!action) return refusal('action_required', `an actions event for "${lan}" needs an \`action\``);

    if (!handler.actions.includes(action)) {
      return refusal(
        'unknown_action',
        `"${lan}.${action}" is not an action this server serves (${handler.actions.map((entry) => `${lan}.${entry}`).join(', ')})`
      );
    }

    const result = await handler[action](isPlainObject(envelope.data) ? envelope.data : {}, context);
    return isPlainObject(result) ? result : refusal('request_failed', `the "${lan}.${action}" action produced no answer`);
  }
}
