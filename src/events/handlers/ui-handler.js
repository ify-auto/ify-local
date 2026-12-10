/**
 * THE UI ACTION CLASS — `actions / ui / render` and `actions / ui / trigger`.
 *
 * THE PAYLOAD OWNS THE BUTTON. It asks for one with `render`; the operator clicks it; the local server
 * pushes `trigger` back into the SAME document, where the payload's own handler (registered with
 * `IFY.events.on('actions', …)`) decides what happens. Nothing here executes code chosen by a surface,
 * and nothing here invents a second callback registry: the trigger is one more `actions` event.
 *
 * WHAT THIS FILE OWNS: the REGISTRATION CONTRACT (`id`, `label`, `disappear`) and the two calls into the
 * session manager that store and deliver it. Isolation, order and cleanup belong to the session.
 */

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** The two methods this class serves. The ActionsHandler reads this, never a prototype walk. */
const ACTIONS = Object.freeze(['render', 'trigger']);

/** A card label is a label: long enough to read, short enough to stay on one line. */
const LABEL_LIMIT = 40;

/** An action id is a key, not prose. */
const ID_LIMIT = 64;

/** The only two values `disappear` accepts, and what an omission means. */
const DISAPPEAR = Object.freeze(['on', 'off']);
const DISAPPEAR_DEFAULT = 'off';

export class UIHandler {
  static actions = ACTIONS;

  /**
   * @param {object} options
   * @param {object} options.sessions - the session manager (`registerAction`, `triggerAction`)
   */
  constructor({ sessions } = {}) {
    if (!sessions || typeof sessions.registerAction !== 'function' || typeof sessions.triggerAction !== 'function') {
      throw new Error('the ui action handler needs the session manager');
    }
    this.sessions = sessions;
  }

  get actions() {
    return ACTIONS;
  }

  /**
   * REGISTERS (or updates) one button on the requesting session's own card.
   *
   * THE SESSION AND THE RUN ARE THE CONTEXT'S. `executionId` is the run the bridge minted for the
   * document that asked, so a registration belongs to THAT document: when the document is replaced, the
   * actions from the old one go with it (the session does that, not this file).
   *
   * @param {object} data - `{ id, label, disappear? }`
   * @param {object} context - `{ sessionId, executionId? }`
   * @returns {Promise<object>} `{ ok, sessionId, action, created, actions }` or a named refusal
   */
  async render(data = {}, context = {}) {
    const sessionId = text(context.sessionId);
    if (!sessionId) {
      return { ok: false, error: 'unauthorized', message: 'an action must be registered by a session document' };
    }

    const input = isPlainObject(data) ? data : {};

    const id = text(input.id);
    if (!id) return { ok: false, error: 'action_id_required', message: 'an action needs an id' };
    if (id.length > ID_LIMIT) {
      return { ok: false, error: 'invalid_action_id', message: `an action id is at most ${ID_LIMIT} characters` };
    }

    const label = text(input.label);
    if (!label) return { ok: false, error: 'action_label_required', message: 'an action needs a label' };
    if (label.length > LABEL_LIMIT) {
      return { ok: false, error: 'invalid_action_label', message: `an action label is at most ${LABEL_LIMIT} characters` };
    }

    // OMITTED MEANS OFF: a button that stays is the safe default, and the one an operator can repeat.
    const disappear = input.disappear === undefined || input.disappear === null ? DISAPPEAR_DEFAULT : text(input.disappear);
    if (!DISAPPEAR.includes(disappear)) {
      return { ok: false, error: 'invalid_disappear', message: 'disappear is "on" or "off"' };
    }

    return this.sessions.registerAction(sessionId, {
      id,
      label,
      disappear,
      executionId: text(context.executionId)
    });
  }

  /**
   * DELIVERS one operator click to the session that registered the action.
   *
   * The id must be one THIS session registered: the manager checks the registration before anything is
   * delivered, so a surface cannot invoke an action the payload never asked for, and cannot reach another
   * session's document.
   *
   * @param {object} data - `{ id }`
   * @param {object} context - `{ sessionId, requestedBy? }`
   * @returns {Promise<object>} the session's own result: `{ ok, delivered, handled, removed, actions }`
   */
  async trigger(data = {}, context = {}) {
    const sessionId = text(context.sessionId);
    if (!sessionId) {
      return { ok: false, error: 'unauthorized', message: 'a trigger needs the session it belongs to' };
    }

    const input = isPlainObject(data) ? data : {};
    const id = text(input.id);
    if (!id) return { ok: false, error: 'action_id_required', message: 'a trigger needs the action id' };

    return this.sessions.triggerAction(sessionId, {
      id,
      requestedBy: text(context.requestedBy) ?? 'cpanel'
    });
  }
}
