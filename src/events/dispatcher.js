/**
 * EVENT DELIVERY — the declaration contract, and the one dispatcher that applies it.
 *
 * ONE DECLARATION PER EVENT TYPE. A payload's manifest declares its events in `schema.events`
 * as an array of objects, and a declaration states exactly two things:
 *
 *   type      the event name. It is DYNAMIC — this module never enumerates event types — and it
 *             is the same name the main server validates an event `type` against, so the local
 *             handler registry is keyed by it with no second vocabulary.
 *   delivery  one of four modes:
 *               server  forward the event to the main server (the existing `POST /api/event` lane)
 *               local   dispatch it to the local handler registered for its type
 *               both    dispatch it locally AND forward it
 *               off     do neither; the event is acknowledged and dropped
 *
 * WHAT THIS MODULE DOES NOT DO. It does not name an event type, it does not know what a
 * `progress` event is, and it holds no handler logic. A handler is a class that states the ONE
 * type it handles (`type`) and implements `handle(event, context)` — one handler class per file
 * under `handlers/`. `dispatch()` resolves the handler with the EVENT'S OWN `type`.
 *
 * A DECLARATION IS DATA, NOT ROUTING. `{ type, delivery }` is the whole contract, which is why
 * normalizing a declaration returns exactly those two fields. A `handler` field, or any other
 * per-type instruction, has no meaning here: the delivery value decides WHAT happens and the
 * type value decides WHERE a local event goes.
 *
 * `off` IS A VALID STATE, NOT A MISSING HANDLER. A disabled type is acknowledged and dropped, and
 * it is never reported as a missing handler — that is how a payload declares the events it will
 * use before their handlers exist.
 *
 * THE DECLARATION IS THE SOURCE OF TRUTH FOR DELIVERY. The mode is read from the payload's
 * `schema.events` declaration for the event's `type`; an incoming event cannot override it by
 * naming a different `delivery`. A standalone dispatcher (no resolver configured) reads the event's
 * own `delivery`, which is what makes the unit tests and a one-off dispatch possible.
 */

/** The four delivery modes. Nothing else is applied. */
export const DELIVERY = Object.freeze({
  SERVER: 'server',
  LOCAL: 'local',
  BOTH: 'both',
  OFF: 'off'
});

/** The modes, in the order the contract states them. */
export const DELIVERY_MODES = Object.freeze([DELIVERY.SERVER, DELIVERY.LOCAL, DELIVERY.BOTH, DELIVERY.OFF]);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const refusal = (error, message) => ({ ok: false, error, message });

/**
 * A delivery mode, normalized, or null when the value is not one of the four.
 *
 * A declaration is DATA, so this is the only place its `delivery` string is accepted; anything
 * else is refused rather than guessed at.
 */
export function deliveryMode(value) {
  const mode = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return DELIVERY_MODES.includes(mode) ? mode : null;
}

/**
 * Validates one `schema.events` array and returns it as `{ type, delivery }` declarations.
 *
 * The answer is a structured result, never a throw: a manifest is data, and a caller decides
 * what to do with a declaration it cannot read. Nothing is coerced — a missing type, an unknown
 * delivery, a duplicate type or a non-object entry is reported with its index, and only the two
 * contract fields survive normalization.
 *
 * @param {unknown} events - `manifest.schema.events`
 * @returns {{ok: true, declarations: Array<{type: string, delivery: string}>}
 *          | {ok: false, error: string, message: string, index: number}}
 */
export function normalizeDeclarations(events) {
  if (!Array.isArray(events)) {
    return {
      ok: false,
      error: 'invalid_event_declarations',
      message: 'schema.events must be an array of { type, delivery } declarations',
      index: -1
    };
  }

  const declarations = [];
  const seen = new Set();

  for (let index = 0; index < events.length; index += 1) {
    const entry = events[index];
    if (!isPlainObject(entry)) {
      return {
        ok: false,
        error: 'invalid_event_declaration',
        message: `event declaration ${index} must be an object`,
        index
      };
    }

    const type = typeof entry.type === 'string' ? entry.type.trim() : '';
    if (!type) {
      return {
        ok: false,
        error: 'invalid_event_declaration',
        message: `event declaration ${index} needs a non-empty type`,
        index
      };
    }
    if (seen.has(type)) {
      return {
        ok: false,
        error: 'invalid_event_declaration',
        message: `event type "${type}" is declared twice`,
        index
      };
    }

    const delivery = deliveryMode(entry.delivery);

    if (!delivery) {
      return {
        ok: false,
        error: 'invalid_event_declaration',
        message: `event declaration "${type}" must state a delivery of ${DELIVERY_MODES.join(', ')}`,
        index
      };
    }

    seen.add(type);
    declarations.push({ type, delivery });
  }

  return { ok: true, declarations };
}

/**
 * The dispatcher — declare, resolve, deliver.
 *
 * It is deliberately small and class-based so one handler per file can be added without
 * touching it: register a handler, declare its type in the manifest, done.
 */
export class EventDispatcher {
  /** type -> handler instance. */
  #handlers = new Map();
  /** The main-server path (`(event, context) => Promise<result>`), or null. */
  #forward = null;
  /** `(type) => delivery`, resolving a declaration, or null. */
  #declared = null;
  #log = null;

  /**
   * @param {object} [options]
   * @param {Array<object>|Record<string, object>} [options.handlers] - handler instances. An
   *   array entry states its own `type`; a map is keyed by the event type.
   * @param {(event: object, context: object) => Promise<object>} [options.forward] - the
   *   main-server forwarding path. Absent, a `server` event is refused, not dropped silently.
   * @param {(type: string) => string|null} [options.declared] - resolves the declared delivery
   *   for a type when the event itself states none.
   * @param {object} [options.log]
   */
  constructor({ handlers = [], forward = null, declared = null, log = null } = {}) {
    this.#forward = typeof forward === 'function' ? forward : null;
    this.#declared = typeof declared === 'function' ? declared : null;
    this.#log = log ?? null;

    if (Array.isArray(handlers)) {
      for (const handler of handlers) this.register(handler);
    } else if (isPlainObject(handlers)) {
      for (const [type, handler] of Object.entries(handlers)) this.register(handler, type);
    }
  }

  /**
   * Registers the handler for ONE event type.
   *
   * The key is the event's own `type` — the same name the main server validates — so a handler
   * never needs a routing table of its own.
   */
  register(handler, type = null) {
    const key = String(type ?? handler?.type ?? '').trim();
    if (!key) throw new Error('an event handler must state the event type it handles');
    if (typeof handler?.handle !== 'function') throw new Error(`the "${key}" handler has no handle()`);
    this.#handlers.set(key, handler);
    return this;
  }

  /** The handler for one event type, or null. */
  resolve(type) {
    const key = typeof type === 'string' ? type.trim() : '';
    return key ? this.#handlers.get(key) ?? null : null;
  }

  /** The event types a local handler exists for (diagnostics; never a routing decision). */
  types() {
    return [...this.#handlers.keys()];
  }

  /**
   * The mode that applies to one event.
   *
   * THE DECLARATION IS THE SOURCE OF TRUTH. When a `declared(type)` resolver is configured (the local
   * server always configures one), the mode comes from the payload's own declaration and NOTHING the
   * event says can change it — a message cannot forward itself, or keep itself local, by naming a mode.
   * Without a resolver (a standalone dispatcher, a unit test) the event's own `delivery` is used.
   */
  deliveryOf(event = {}) {
    if (this.#declared) {
      const type = typeof event?.type === 'string' ? event.type.trim() : '';
      if (!type) return null;

      try {
        return deliveryMode(this.#declared(type));
      } catch (error) {
        this.#log?.warn?.('events', { step: 'declaration-failed', message: error?.message ?? String(error) });
        return null;
      }
    }

    return deliveryMode(event?.delivery);
  }

  /**
   * Applies ONE event's delivery.
   *
   * `off` answers without dispatching or forwarding; `local` answers with the handler's own
   * result; `server` answers with the main server's own result (so the existing event response
   * shape is unchanged); `both` answers with both, side by side. The method never throws: a
   * handler or a transport that fails becomes a structured refusal.
   */
  async dispatch(event = {}, context = {}) {
    if (!isPlainObject(event)) return refusal('invalid_event', 'an event must be an object');

    const type = typeof event.type === 'string' ? event.type.trim() : '';
    if (!type) return refusal('type_required', 'an event needs a type');

    const delivery = this.deliveryOf(event);
    if (!delivery) {
      return refusal(
        'invalid_delivery',
        `an event must state a delivery of ${DELIVERY_MODES.join(', ')} (directly or in its declaration)`
      );
    }

    // OFF: a declared type with no handler is VALID. Nothing is dispatched, nothing is forwarded,
    // and no missing-handler error is produced for it.
    if (delivery === DELIVERY.OFF) {
      return { ok: true, type, delivery, dispatched: false, forwarded: false };
    }

    if (delivery === DELIVERY.LOCAL) return this.#locally(type, event, context);
    if (delivery === DELIVERY.SERVER) return this.#forwarded(type, event, context);

    const local = await this.#locally(type, event, context);
    const server = await this.#forwarded(type, event, context);
    return {
      ok: local.ok === true && server.ok === true,
      type,
      delivery,
      dispatched: local.ok === true,
      forwarded: server.ok === true,
      local,
      server,
      event: server.ok === true ? server.event ?? null : null
    };
  }

  /** Dispatches to the handler registered for the event's type. */
  async #locally(type, event, context) {
    const handler = this.resolve(type);
    if (!handler) return refusal('handler_missing', `this server has no "${type}" handler`);

    try {
      const result = await handler.handle(event, context);
      return isPlainObject(result) ? result : refusal('request_failed', `the "${type}" handler produced no answer`);
    } catch (error) {
      this.#log?.warn?.('events', { step: 'handler-failed', type, message: error?.message ?? String(error) });
      return refusal('handler_failed', `the "${type}" handler could not complete the event`);
    }
  }

  /** Forwards to the main server through the path the caller supplied. */
  async #forwarded(type, event, context) {
    if (!this.#forward) {
      return refusal('forward_unavailable', 'this server has no main-server event path');
    }

    try {
      const result = await this.#forward(event, context);
      const answer = isPlainObject(result) ? result : refusal('not_delivered', 'the main server produced no answer');
      /**
       * THE MODE TRAVELS WITH THE ANSWER, and only a forwarded answer carries it. The payload facade uses it to
       * decide whether to hand back the whole answer or the main server's own `event` (§5.1 of the Organizer
       * contract) — without it, an answer that happens to contain an `event` (every Organizer answer does) was
       * unwrapped and the coordination metadata was lost.
       */
      return answer.ok === true ? { ...answer, delivery: DELIVERY.SERVER } : answer;
    } catch (error) {
      this.#log?.warn?.('events', { step: 'forward-failed', type, message: error?.message ?? String(error) });
      return refusal('not_delivered', 'the event could not be sent to the main server');
    }
  }
}

