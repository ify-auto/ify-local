/**
 * THE PAGE-WORLD FACADE — the `IFY` global a payload script is written against.
 *
 * WHAT IT IS
 *   A self-contained bootstrap the local server installs into the page's MAIN world as an
 *   initialization script, so it exists in every document BEFORE the site's own JavaScript. It gives
 *   the payload `window.IFY`, keeps one promise per request, and settles each promise with the local
 *   server's answer.
 *
 * HOW IT TALKS TO THE LOCAL SERVER
 *   Through the Playwright BINDING this session's browser context exposes (`window.__ifyBridge`). A
 *   binding is a real function in the main world whose body runs in the local-server process, so the
 *   payload's request reaches the module that owns the rule with no message envelope, no relay, no
 *   isolated world and no extension.
 *
 * THE TOKEN
 *   Every request carries the session's token, which lives in this closure and is never written to
 *   `window`. A script the SITE runs can call the binding, but without the token its request is
 *   refused — and even with it, the server resolves the session, the run and the document itself.
 *
 * WHAT THIS FILE IS NOT
 *   It is not the IFY runtime. It holds no session, no variable, no mailbox and no privilege. It
 *   forwards `{ use, payload }`, answers with what the server decided, and nothing here can reach the
 *   local server except through the binding.
 */

/**
 * The bootstrap. Self-contained on purpose: its SOURCE is what runs in the page, so it may reference
 * nothing outside itself. Everything it needs arrives in `config`.
 */
function bootstrap(config) {
  const KEY = 'IFY';
  const INSTALLED = '__ifyFacadeInstalled';
  const BINDING = '__ifyBridge';
  const DELIVER = '__ifyDeliver';
  /**
   * The reserved delivery channel the local server pushes `actions` through. Repeated as a module-level
   * export for the server; the literal inside the bootstrap is what makes the page implementation
   * self-contained (this function is serialised with `toString()` and may reference nothing outside).
   */
  const ACTIONS_CHANNEL = 'ACT';
  /** The reserved channel a request's ANSWER arrives on (the binding it was sent through cannot return). */
  const RESPONSE_CHANNEL = 'RSP';
  const declaredEvents = Array.isArray(config.events) ? config.events : [];
  const declaredVariables = Array.isArray(config.variables) ? config.variables : [];
  const timeoutMs = Number.isFinite(config.timeoutMs) ? config.timeoutMs : 60000;
  const token = config.token || null;
  const sessionId = config.sessionId || null;

  const state = {
    runId: config.executionId || null,
    pageId: config.pageId || null,
    context: config.context && typeof config.context === 'object' ? config.context : {}
  };

  if (window[INSTALLED] === true && window[KEY]) return { ok: true, installed: 'existing' };

  const pending = new Map();
  const subscriptions = new Map();
  /** type -> Set(handler): the RECEIVE half of `IFY.events`, fed by the server's own pushes. */
  const listeners = new Map();
  let counter = 0;
  const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

  function segment() {
    let out = '';
    for (let index = 0; index < 4; index += 1) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    return out;
  }

  function failure(code, message) {
    const error = new Error(message);
    error.code = code;
    error.ok = false;
    return error;
  }

  /**
   * THE BINDING, WHEN IT EXISTS.
   *
   * Playwright installs an exposed binding with ITS OWN document-start script, which can run AFTER the
   * script that installs this facade. A payload that reports at `document_start` — which is the whole
   * point of injecting there — would therefore find no binding on its first call and be told the runtime
   * is not attached, even though it appears a few milliseconds later in the same document.
   *
   * So the binding is WAITED FOR, briefly, instead of being read once: the wait is bounded (never a
   * hang), it never caches a function that could be replaced, and if the binding truly never arrives the
   * caller still gets the same structured refusal it always did.
   */
  function bridgeOf() {
    const candidate = window[BINDING];
    return typeof candidate === 'function' ? candidate : null;
  }

  function bridgeWhenReady(limit) {
    const now = bridgeOf();
    if (now) return Promise.resolve(now);

    return new Promise(function (resolve, reject) {
      const started = Date.now();
      (function poll() {
        const found = bridgeOf();
        if (found) {
          resolve(found);
          return;
        }
        if (Date.now() - started >= limit) {
          reject(
            failure('bridge_unavailable', 'the IFY runtime is not attached to this document (no Playwright bridge)')
          );
          return;
        }
        setTimeout(poll, 25);
      })();
    });
  }

  /** How long a call waits for the binding, at most. Shorter than any request timeout on purpose. */
  const BRIDGE_WAIT_MS = 5000;

  /**
   * ONE round trip to the local server, through the binding this session installed.
   *
   * THE BINDING CANNOT RETURN A VALUE. It is a NATIVE function — `Runtime.addBinding`, so its `toString` is
   * Chrome's and the page sees no script of the client's at all — and a native binding only reports that it
   * was called. So the request carries an id, and the answer comes back through the delivery hook the
   * server already pushes with, on a reserved channel: the same one-way path the action triggers use.
   *
   * ONE PROMISE PER ID, settled exactly once, and dropped by its own timeout if the server never answers.
   */
  function ask(use, payload, limit) {
    // SLIGHTLY INSIDE the request's own budget, so "no binding" is reported as itself (`bridge_unavailable`)
    // rather than as a generic timeout that says nothing about why.
    const budget = Number.isFinite(limit) ? limit : BRIDGE_WAIT_MS;
    const wait = Math.max(0, Math.min(budget - 50, BRIDGE_WAIT_MS));

    return bridgeWhenReady(wait)
      .then(function (bridge) {
        counter += 1;
        const id = 'RQ-' + segment() + '-' + counter;
        const envelope = {
          token: token,
          use: use,
          payload: payload || {},
          url: typeof location !== 'undefined' ? location.href : null,
          sessionId: sessionId,
          pageId: state.pageId
        };

        return new Promise(function (resolve, reject) {
          // THE WAIT IS BOUNDED HERE TOO: a request whose answer never arrives must not leak a promise.
          const timer = setTimeout(function () {
            pending.delete(id);
            reject(failure('request_timeout', 'the IFY runtime did not answer for "' + use + '"'));
          }, budget > 0 ? budget : timeoutMs);

          pending.set(id, { resolve: resolve, reject: reject, timer: timer, use: use });
          try {
            bridge(JSON.stringify({ id: id, request: envelope }));
          } catch (error) {
            pending.delete(id);
            clearTimeout(timer);
            reject(failure('bridge_unavailable', 'this document could not reach the IFY runtime'));
          }
        });
      })
      .then(function (result) {
        if (result && result.ok === true) return result.data === undefined ? null : result.data;
        throw failure(
          (result && (result.code || result.error)) || 'request_refused',
          (result && result.message) || 'the request was refused'
        );
      });
  }

  /**
   * One request with its own timeout.
   *
   * THE PENDING ENTRY LIVES IN `ask()`: the answer arrives on the response channel, addressed by the id the
   * request carried, so there is one timer and one settle per request — not a second bookkeeping layer here
   * that nothing could ever resolve.
   */
  function call(use, payload, limit) {
    const wait = Number.isFinite(limit) ? limit : timeoutMs;
    return ask(use, payload, wait);
  }

  /**
   * ONE SERVER PUSH, RUN HERE.
   *
   * The local server delivers `actions / ui.trigger` into THIS document, and the payload's own handler
   * runs in the page — the same place it rendered the button. Its answer is returned to the server,
   * because a trigger is a request, not a fan-out: `page.evaluate(__ifyDeliver(…))` resolves with it.
   *
   * A handler that throws is reported PER HANDLER, so one broken action cannot silence another.
   */
  function push(envelope) {
    const input = envelope && typeof envelope === 'object' ? envelope : {};
    const type = typeof input.type === 'string' && input.type ? input.type : 'actions';
    const registered = listeners.get(type);
    if (!registered || registered.size === 0) return { handled: false, results: [], type: type };

    const results = [];
    for (const handler of Array.from(registered)) {
      try {
        results.push(handler(input));
      } catch (error) {
        results.push({ ok: false, code: 'handler_failed', message: String((error && error.message) || error) });
      }
    }
    if (results.length === 0) return { handled: false, results: [], type: type };

    return Promise.all(
      results.map(function (value) {
        return Promise.resolve(value);
      })
    ).then(function (settled) {
      return { handled: true, results: settled, type: type };
    });
  }

  /**
   * THE DELIVERY HOOK — the ONE channel the local server pushes into this document through.
   *
   * Two kinds of delivery share it, and they answer differently:
   *
   *   a CDP subscription (`IFY.cdp.on`) is a FAN-OUT and acknowledges `true`, which is what the server's
   *   `deliver()` reads and what every existing call expects;
   *
   *   the RESERVED actions channel RETURNS the payload's own answer, because the trigger's caller is
   *   waiting for it. A channel that produces no value keeps answering `true`, so nothing changed for
   *   the subscriptions that were there first.
   */
  window[DELIVER] = function (tag, method, params) {
    const entry = subscriptions.get(tag);
    if (!entry) return false;
    let answer;
    try {
      answer = entry.handler(params || {}, method);
    } catch (error) {
      return false;
    }
    return answer === undefined ? true : answer;
  };

  // THE ACTIONS CHANNEL, registered once: the reserved tag the server pushes trigger envelopes through.
  subscriptions.set(ACTIONS_CHANNEL, {
    method: 'actions',
    handler: function (params) {
      return push(params);
    }
  });

  // THE RESPONSE CHANNEL: the answer to ONE request the binding reported. Settles the promise `ask()`
  // parked under that id, exactly once — an unknown or already-settled id is ignored, never guessed at.
  subscriptions.set(RESPONSE_CHANNEL, {
    method: 'response',
    handler: function (params) {
      const input = params && typeof params === 'object' ? params : {};
      const id = typeof input.id === 'string' ? input.id : '';
      const entry = id ? pending.get(id) : null;
      if (!entry) return false;
      pending.delete(id);
      clearTimeout(entry.timer);
      if (typeof entry.resolve === 'function') entry.resolve(input.answer === undefined ? null : input.answer);
      return true;
    }
  });

  /** The declared path for a short name (`email` → `schema.variables.account.email` when unique). */
  function normalizePath(path) {
    const wanted = typeof path === 'string' ? path.trim() : '';
    if (!wanted) return null;
    if (wanted.indexOf('schema.') === 0) return wanted;
    const full = 'schema.variables.' + wanted;
    if (declaredVariables.indexOf(full) >= 0) return full;
    const suffix = '.' + wanted.replace(/^variables\./, '');
    const found = declaredVariables.filter(function (entry) {
      return entry.slice(-suffix.length) === suffix;
    });
    return found.length === 1 ? found[0] : full;
  }

  /** The pattern one event declaration states, or the approved generic shape. */
  function patternFor(type) {
    const wanted = typeof type === 'string' ? type.trim() : '';
    const declaration = declaredEvents.filter(function (entry) {
      return entry && typeof entry.type === 'string' && entry.type.trim() === wanted;
    })[0];
    if (!declaration) throw failure('undeclared_event_type', 'the active payload declares no event "' + wanted + '"');
    let pattern = /^EVNT(-[0-9A-Z]{2,8}){2,6}$/;
    if (typeof declaration.name === 'string' && declaration.name.trim()) {
      try {
        pattern = new RegExp('^(?:' + declaration.name.trim() + ')$');
      } catch (error) {
        /* a declaration the page cannot compile falls back to the approved generic shape */
      }
    }
    return pattern;
  }

  function nameFor(type) {
    const pattern = patternFor(type);
    for (let attempt = 0; attempt < 64; attempt += 1) {
      const candidate = 'EVNT-' + segment() + '-' + segment();
      if (pattern.test(candidate)) return candidate;
    }
    throw failure('undeclared_event_type', 'no usable event name could be generated');
  }

  // ---- DOM and BOM, IN THE PAGE --------------------------------------------------

  function describe(element, index) {
    const text = String(element.innerText || element.textContent || '').trim().replace(/\s+/g, ' ');
    const rect = typeof element.getBoundingClientRect === 'function' ? element.getBoundingClientRect() : { width: 0, height: 0 };
    return {
      index: index,
      tag: element.tagName ? String(element.tagName).toLowerCase() : null,
      id: element.id || null,
      class: element.className && typeof element.className === 'string' ? element.className : null,
      name: typeof element.getAttribute === 'function' ? element.getAttribute('name') : null,
      type: typeof element.getAttribute === 'function' ? element.getAttribute('type') : null,
      text: text.slice(0, 200),
      visible: rect.width > 0 && rect.height > 0
    };
  }

  function selectorOf(args) {
    const wanted = args && typeof args.selector === 'string' ? args.selector.trim() : '';
    if (!wanted) throw failure('invalid_request', 'a DOM operation needs a selector');
    return wanted;
  }

  /** A file value is the local server's reference, resolved with an absolute stored path. */
  function isFileReference(value) {
    return Boolean(
      value && typeof value === 'object' && value.kind === 'file' && typeof value.path === 'string' && value.path.trim()
    );
  }

  function waitFor(selector, limit) {
    const budget = Number.isFinite(limit) ? Math.max(1000, limit) : 15000;
    return new Promise(function (resolve) {
      if (document.querySelector(selector)) {
        resolve(true);
        return;
      }
      let settled = false;
      const done = function (found) {
        if (settled) return;
        settled = true;
        try {
          if (observer && typeof observer.disconnect === 'function') observer.disconnect();
        } catch (error) {
          /* an observer that cannot be disconnected is already gone */
        }
        clearTimeout(timer);
        resolve(found);
      };
      const observer = new MutationObserver(function () {
        if (document.querySelector(selector)) done(true);
      });
      try {
        observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true });
      } catch (error) {
        /* a document that cannot be observed falls back to the deadline below */
      }
      const timer = setTimeout(function () {
        done(document.querySelector(selector) !== null);
      }, budget);
    });
  }

  /** ONE DOM operation, executed here (the DOM lives in this document, so no round trip is needed). */
  function domRun(op, args) {
    const selector = selectorOf(args);
    if (op === 'query') {
      const found = document.querySelectorAll(selector);
      return Promise.resolve(Array.prototype.slice.call(found, 0, 50).map(describe));
    }
    if (op === 'text') {
      const element = document.querySelector(selector);
      if (!element) return Promise.reject(failure('invalid_request', 'no element matches "' + selector + '"'));
      return Promise.resolve(String(element.innerText || element.textContent || '').trim());
    }
    if (op === 'click') {
      const element = document.querySelector(selector);
      if (!element) return Promise.reject(failure('invalid_request', 'no element matches "' + selector + '"'));
      if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'center' });
      element.click();
      return Promise.resolve({ ok: true, selector: selector, clicked: true });
    }
    if (op === 'fill') {
      const element = document.querySelector(selector);
      if (!element) return Promise.reject(failure('invalid_request', 'no element matches "' + selector + '"'));
      const next = args && args.value !== undefined && args.value !== null ? String(args.value) : '';
      if ('value' in element) {
        const prototype = Object.getPrototypeOf(element);
        const descriptor = prototype ? Object.getOwnPropertyDescriptor(prototype, 'value') : null;
        if (descriptor && typeof descriptor.set === 'function') descriptor.set.call(element, next);
        else element.value = next;
      } else {
        element.textContent = next;
      }
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
      return Promise.resolve({ ok: true, selector: selector, filled: true });
    }
    if (op === 'wait') {
      return waitFor(selector, args && args.timeoutMs).then(function (found) {
        if (found !== true) throw failure('request_timeout', '"' + selector + '" did not appear in time');
        return { ok: true, selector: selector, appeared: true };
      });
    }
    return Promise.reject(failure('unknown_action', 'domRun does not serve "' + op + '"'));
  }

  // ---- the IFY interfaces ------------------------------------------------------

  const eventHandle = Object.freeze({
    name: nameFor,

    /** `IFY.event.send('booking.started', { … })` and `IFY.event.send({ type, name?, data })`. */
    send: function (first, second) {
      const input = typeof first === 'string' ? { type: first, data: second } : first || {};
      const type = typeof input.type === 'string' ? input.type.trim() : '';
      if (!type) return Promise.reject(failure('type_required', 'an event needs a type'));
      let name = null;
      try {
        name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : nameFor(type);
      } catch (error) {
        return Promise.reject(error);
      }
      return call('event.send', {
        name: name,
        type: type,
        data: input.data === undefined ? {} : input.data,
        pageId: state.pageId,
        url: typeof location !== 'undefined' ? location.href : null
      }).then(function (answer) {
        /**
         * THE ANSWER IS THE ACTION'S OWN, AND ONLY A FORWARDED EVENT IS UNWRAPPED.
         *
         * A `server`/`both` event is answered by the main server, whose answer carries its own `event` — that is
         * the value a payload has always received, so it is still what it receives.
         *
         * A `local` answer is the handler's own object and is returned WHOLE. It used to be unwrapped whenever it
         * happened to have an `event` key, which silently reduced an Organizer answer (`{ ok, mainSessionId,
         * position, step, event, children, team }`) to the five-field event — losing exactly the coordination
         * metadata a payload needs, and making `event` mean two different things. The delivery mode decides, never
         * the shape of the answer (see `docs/organizer-contract.md` §5.1).
         */
        const forwarded = answer && (answer.delivery === 'server' || answer.delivery === 'both');
        if (forwarded) return answer.event === undefined ? answer : answer.event;
        return answer;
      });
    }
  });

  /**
   * THE EVENTS INTERFACE — `IFY.events`.
   *
   * `emit(type, data)` is the SAME call as `IFY.event.send`: one declared type, one dispatch, one answer.
   * `actions` travels here like any other declared event, which is the whole point — there is no second
   * command channel, and the manifest's own declaration decides whether an `actions` event is delivered
   * locally, forwarded, both or off.
   *
   * `on(type, handler)` is the RECEIVE half of the same interface, and it exists for one thing: a payload
   * renders a button on its session card, the operator clicks it, and the server pushes
   * `actions / ui.trigger` back INTO this document so the payload's own handler decides what happens.
   * Nothing is registered anywhere else, and no cPanel input ever becomes JavaScript: the page decides.
   */
  const eventsHandle = Object.freeze({
    /** The SAME function as `IFY.event.send`, not a wrapper: one path, one name more. */
    emit: eventHandle.send,

    /** `IFY.events.on('actions', handler)` → `{ type, off() }`. A push runs this handler in the page. */
    on: function (type, handler) {
      const wanted = typeof type === 'string' ? type.trim() : '';
      if (!wanted) throw failure('invalid_request', 'events.on(type, handler) takes an event type');
      if (typeof handler !== 'function') throw failure('invalid_request', 'events.on(type, handler) takes a handler');

      let registered = listeners.get(wanted);
      if (!registered) {
        registered = new Set();
        listeners.set(wanted, registered);
      }
      registered.add(handler);

      return {
        type: wanted,
        off: function () {
          const current = listeners.get(wanted);
          if (!current) return false;
          const removed = current.delete(handler);
          if (current.size === 0) listeners.delete(wanted);
          return removed;
        }
      };
    }
  });

  const variablesHandle = Object.freeze({
    get: function (path) {
      const wanted = normalizePath(path);
      if (!wanted) return Promise.reject(failure('invalid_request', 'variables.get() takes a declared path'));
      return call('variables.get', { path: wanted, pageId: state.pageId });
    },
    has: function (path) {
      return declaredVariables.indexOf(normalizePath(path)) >= 0;
    },
    list: function () {
      return declaredVariables.slice();
    }
  });

  const mailboxHandle = Object.freeze({
    /** `IFY.mailbox.get({ folder: 'inbox' })` or `IFY.mailbox.get({ filter: 'from:…' })`. */
    get: function (options) {
      const input = typeof options === 'string' ? { filter: options } : options || {};
      let filter = typeof input.filter === 'string' && input.filter.trim() ? input.filter.trim() : null;
      if (typeof input.folder === 'string' && input.folder.trim()) {
        const scope = 'in:' + input.folder.trim();
        filter = filter ? filter + ' ' + scope : scope;
      }
      if (!filter) return Promise.reject(failure('invalid_filter', 'mailbox.get() takes a folder or a Gmail filter'));
      return call('mailbox.get', {
        filter: filter,
        limit: Number.isInteger(input.limit) ? input.limit : null,
        pageToken: typeof input.pageToken === 'string' ? input.pageToken : null
      }).then(function (answer) {
        if (Array.isArray(answer)) return answer;
        return Array.isArray(answer && answer.emails) ? answer.emails : [];
      });
    }
  });

  const mailHandle = Object.freeze({
    get: function (filter, options) {
      return mailboxHandle.get(Object.assign({ filter: filter }, options || {}));
    }
  });

  const cdpHandle = Object.freeze({
    /** One CDP command, sent by the local server on this session's own CDP session. */
    command: function (method, params) {
      return call('cdp.command', { method: method, params: params || {} }, Math.max(timeoutMs, 90000));
    },
    /** One CDP event subscription, owned by THIS document. Returns a handle with `off()`. */
    on: function (method, handler) {
      if (typeof method !== 'string' || !method) {
        return Promise.reject(failure('invalid_request', 'cdp.on(method, handler) takes an event name'));
      }
      if (typeof handler !== 'function') {
        return Promise.reject(failure('invalid_request', 'cdp.on(method, handler) takes a handler'));
      }
      const id = 'SUB-' + segment() + '-' + segment();
      // Recorded BEFORE the server subscribes, so an event that arrives immediately is not dropped.
      subscriptions.set(id, { handler: function (params, name) { handler(params, name); }, method: method });
      return call('cdp.subscribe', { method: method, id: id, pageId: state.pageId }).then(
        function () {
          return {
            id: id,
            method: method,
            off: function () {
              subscriptions.delete(id);
              return call('cdp.unsubscribe', { id: id }).catch(function () {
                return null;
              });
            }
          };
        },
        function (error) {
          subscriptions.delete(id);
          throw error;
        }
      );
    },
    enabled: function (domain) {
      return call('cdp.enabled', { domain: domain });
    }
  });

  /** DOM: performed in this document, never through the debugger. */
  const domHandle = Object.freeze({
    query: function (selector) {
      return domRun('query', { selector: selector });
    },
    text: function (selector) {
      return domRun('text', { selector: selector });
    },
    click: function (selector) {
      return domRun('click', { selector: selector });
    },
    fill: function (selector, value) {
      const wanted = selectorOf({ selector: selector });
      // A file variable cannot be typed into an input, so it travels to the local server, which performs
      // the browser's real file-selection operation.
      if (isFileReference(value)) return call('dom.upload', { selector: wanted, file: value });
      return domRun('fill', { selector: wanted, value: value === undefined ? '' : value });
    },
    upload: function (selector, file) {
      return call('dom.upload', { selector: selectorOf({ selector: selector }), file: file });
    },
    wait: function (selector, timeoutMs) {
      return domRun('wait', { selector: selector, timeoutMs: timeoutMs });
    }
  });

  const browserHandle = Object.freeze({
    /** The document's own url, read here. */
    url: function () {
      return Promise.resolve(location.href);
    },
    open: function (url) {
      return call('browser.open', { url: url }, Math.max(timeoutMs, 60000));
    },
    navigate: function (url) {
      return call('browser.navigate', { url: url }, Math.max(timeoutMs, 60000));
    },
    reload: function (options) {
      return call('browser.reload', { ignoreCache: options === true || (options && options.ignoreCache === true) });
    }
  });

  /**
   * THE EGRESS — `IFY.proxy`.
   *
   * A payload does NOT rotate its proxy through this handle. A proxy is a LAUNCH option in this
   * architecture — Playwright applies it when the session's browser starts, and a running Chrome cannot
   * be handed another one — so a rotation is a session action, and it travels through the ONE event
   * interface like every other action a payload may ask for:
   *
   *   await IFY.events.emit('actions', { lan: 'proxy', action: 'rotation', data: { reason } });
   *
   * `set()` and `clear()` remain only so an older payload gets a refusal it can read: the local server
   * answers both with `not_supported`, because an egress belongs to the session, never to a document.
   *
   * `current()` is the one thing a document MAY read: the proxy the session is leaving by right now. A payload needs
   * it to remember which proxy created the appointment it holds, so a later rotation can keep that appointment instead
   * of deleting and re-creating it. It answers an id and a shape, never a credential.
   */
  const proxyHandle = Object.freeze({
    set: function (proxy) {
      return call('proxy.set', { proxy: proxy || null }, Math.max(timeoutMs, 45000));
    },
    clear: function () {
      return call('proxy.clear', {}, Math.max(timeoutMs, 45000));
    },
    current: function () {
      return call('proxy.status', {}, Math.max(timeoutMs, 15000));
    }
  });

  const contextHandle = function () {
    const fixed = state.context || {};
    const record = window.__ifyDocument && typeof window.__ifyDocument === 'object' ? window.__ifyDocument : null;
    return Object.freeze({
      sessionId: sessionId,
      executionId: (record && record.executionId) || state.runId || null,
      payloadId: fixed.payloadId ?? null,
      payloadVersion: fixed.payloadVersion ?? null,
      pageId: state.pageId,
      tabId: fixed.tabId ?? null,
      frameId: fixed.frameId ?? null,
      script: (record && record.script) || null,
      url: typeof location !== 'undefined' ? location.href : null
    });
  };

  /**
   * The declared-variable path proxy: `IFY.account.email.get()` reads `schema.variables.account.email`,
   * and `IFY['schema.variables.account.email'].get()` reads the same declaration.
   */
  function nested(prefix) {
    return new Proxy(
      {},
      {
        get: function (target, next) {
          if (typeof next !== 'string') return undefined;
          if (next === 'then' || next === 'catch' || next === 'finally') return undefined;
          if (next === 'get') {
            return function () {
              return variablesHandle.get(prefix);
            };
          }
          if (next === 'has') return function () { return variablesHandle.has(prefix); };
          if (next === 'list') return function () { return variablesHandle.list(); };
          return nested(prefix + '.' + next);
        }
      }
    );
  }

  const reserved = new Set([
    'then',
    'catch',
    'finally',
    'get',
    'set',
    'event',
    'events',
    'variables',
    'mailbox',
    'mail',
    'cdp',
    // The removed CDP alias: `IFY.CDP` must be ABSENT, not a variable path named "CDP".
    'CDP',
    'dom',
    'browser',
    'proxy',
    'context',
    'length',
    'name',
    'constructor',
    'prototype',
    '__proto__',
    'toString',
    'valueOf',
    'toJSON'
  ]);

  const facade = new Proxy(Object.create(null), {
    get: function (target, property) {
      if (typeof property !== 'string') return undefined;
      if (property === 'event') return eventHandle;
      if (property === 'events') return eventsHandle;
      if (property === 'variables') return variablesHandle;
      if (property === 'mailbox') return mailboxHandle;
      if (property === 'mail') return mailHandle;
      if (property === 'cdp') return cdpHandle;
      if (property === 'dom') return domHandle;
      if (property === 'browser') return browserHandle;
      if (property === 'proxy') return proxyHandle;
      if (property === 'context') return contextHandle;
      if (property === 'get') {
        return function (path) {
          return variablesHandle.get(path);
        };
      }
      if (reserved.has(property)) return undefined;
      return nested(property);
    }
  });

  try {
    Object.defineProperty(window, KEY, { value: facade, configurable: true, enumerable: false, writable: false });
    Object.defineProperty(window, INSTALLED, {
      value: true,
      configurable: true,
      enumerable: false,
      writable: false
    });
  } catch (error) {
    return { ok: false, error: 'facade_refused', message: 'the page does not allow a global to be defined' };
  }

  return { ok: true, installed: 'new' };
}

/** The expression that installs (or recognises) the facade in one document. */
export function source(config) {
  return '(' + bootstrap.toString() + ')(' + JSON.stringify(config) + ')';
}

/** The page-world name a payload script sees. */
export const KEY = 'IFY';

/**
 * The reserved delivery channel the local server pushes `actions` through — the server half of
 * `IFY.events.on`. The literal is repeated inside the bootstrap, which is serialised on its own.
 */
export const ACTIONS_CHANNEL = 'ACT';

/**
 * The page-world binding the bridge is called through, the delivery hook the server pushes answers into,
 * and the reserved channel those answers travel on. All three are repeated as literals inside the
 * bootstrap (it is serialised on its own); these exports are what the SERVER side matches against, so the
 * two can never drift apart.
 */
export const BRIDGE_BINDING = '__ifyBridge';
export const DELIVERY_HOOK = '__ifyDeliver';
export const RESPONSE_CHANNEL = 'RSP';

export { bootstrap };
