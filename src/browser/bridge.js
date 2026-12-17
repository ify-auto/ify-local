/**
 * THE PAYLOAD ↔ LOCAL-SERVER BRIDGE.
 *
 * ONE BRIDGE PER SESSION, ONE BINDING PER BROWSER CONTEXT.
 *
 * Playwright exposes `window.__ifyBridge` in the page's main world, and the function's BODY RUNS HERE,
 * in the local-server process. So a payload's `IFY.variables.get('email')` is one call into this
 * module — no WebSocket, no HTTP route, no message envelope, no relay, no extension.
 *
 * WHAT THIS MODULE IS RESPONSIBLE FOR
 *
 *   1. THE TOKEN. Every request carries the per-context secret that was registered with the document
 *      script. A request without it is refused before anything is read: a script the SITE runs can
 *      call the binding, and it does not have the token.
 *   2. THE SESSION. The bridge is built for ONE session and closure-binds it. A request cannot name
 *      another session, and `sessionId` in the request is only ever checked, never trusted.
 *   3. THE ANSWER SHAPE the facade already expects: `{ ok: true, data }` or `{ ok: false, code,
 *      message }`. The public IFY API is unchanged because this is the same contract as before.
 *
 * WHAT IT IS NOT
 *
 *   It is not a second public API and not a second event system: every use below calls the module that
 *   already owns the rule — the declared-variable scope, the mailbox service, the event dispatcher (and
 *   through it the manifest contract, the main server, and every local handler including the session
 *   actions), and the session's own browser operations.
 */

/** The uses a document may ask for. Anything else is refused by name. */
export const USES = Object.freeze([
  'variables.get',
  'mailbox.get',
  'event.send',
  'proxy.set',
  'proxy.clear',
  /**
   * THE EGRESS, READ — which proxy this document is leaving by, right now.
   *
   * A payload needs it for one thing a document cannot infer: an appointment created through one proxy belongs to that
   * proxy, and a later rotation must not silently re-create it somewhere else. Reading is safe (an id, never a
   * credential); `proxy.set`/`proxy.clear` stay refused, because an egress belongs to the session and not to a document.
   */
  'proxy.status',
  'navigation.report',
  'cdp.command',
  'cdp.subscribe',
  'cdp.unsubscribe',
  'cdp.enabled',
  'dom.upload',
  'browser.open',
  'browser.navigate',
  'browser.reload'
]);

/** The largest request this bridge will look at (an event is data, not a program). */
export const REQUEST_LIMIT = 256 * 1024;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const isText = (value) => typeof value === 'string' && value.trim().length > 0;


/**
 * Builds one session's bridge.
 *
 * @param {object} options
 * @param {string} options.sessionId - the session this bridge serves (closure-bound, never a claim)
 * @param {string} options.token - the secret the document script carries
 * @param {() => string|null} [options.executionId] - the run the local server minted for this document
 * @param {() => string|null} [options.url] - the document's own url, as the browser reports it
 * @param {(url: string) => (object|null)} [options.page] - the manifest page for a url, or null
 * @param {() => ({tabId?: number, frameId?: number}|null)} [options.frame] - the LOCAL page key this
 *   session's documents belong to. Playwright's binding source carries `{ context, page, frame }` and no
 *   tab id, so the frame the RUN is recorded under has to come from the session itself — otherwise every
 *   declared read would be authorized against no page at all.
 * @param {object} options.dataScope - the one declared-variable scope resolver
 * @param {object|null} [options.mail] - the mailbox service
 * @param {object} options.events - the EventDispatcher (local handlers + main-server forwarding)
 * @param {object|null} [options.telegram] - the Telegram controller (`noteEvent`). When present, an
 *   ACCEPTED event is reported to it AFTER the dispatch answer exists; it is optional so a bridge can
 *   be built without the channel, and it can never change the dispatch answer.
 * @param {object} options.sessions - the session manager (`get`, `pageNavigation`)
 * @param {object} options.payloads - the payload pipeline (`active`)
 * @param {() => {ok: boolean}} [options.authorized] - the local authorization gate
 * @param {object} options.ops - the session's own browser operations (see `runtime.js`)
 * @param {() => Date} [options.now]
 * @param {object} [options.log]
 */
export function createSessionBridge({
  sessionId,
  token,
  executionId = () => null,
  url = () => null,
  page = () => null,
  frame = () => null,
  dataScope,
  mail = null,
  events,
  telegram = null,
  sessions,
  payloads,
  authorized = null,
  ops,
  now = () => new Date(),
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (!isText(sessionId)) throw new Error('the bridge needs the session it serves');
  if (!isText(token)) throw new Error('the bridge needs the token the document carries');
  if (!dataScope || typeof dataScope.forSession !== 'function') {
    throw new Error('the bridge needs the declared-variable scope resolver');
  }
  if (!events || typeof events.dispatch !== 'function') throw new Error('the bridge needs the event dispatcher');
  if (!sessions || typeof sessions.pageNavigation !== 'function') throw new Error('the bridge needs the session manager');
  if (!ops) throw new Error('the bridge needs the session browser operations');

  const iso = () => now().toISOString();

  /** The local authorization gate. Synchronous, fail-closed, and checked before anything is resolved. */
  function allowed() {
    if (typeof authorized !== 'function') return { ok: true };
    try {
      const decision = authorized();
      if (decision?.ok === true) return { ok: true };
      return refused('unauthorized', decision?.message ?? 'the local client is not currently authorized');
    } catch {
      return refused('unauthorized', 'the local client could not establish authorization');
    }
  }

  /** The payload identity the ACTIVE pipeline holds — never a claim from the page. */
  function activePayload() {
    const active = payloads.active();
    if (active?.ok !== true) return null;
    return { id: active.id ?? null, version: active.version ?? null };
  }

const refused = (code, message) => ({ ok: false, code, message });


  /**
   * ONE REQUEST.
   *
   * @param {object} source - Playwright's binding source (`{ frame, page }`)
   * @param {object} input - `{ token, use, payload, url, sessionId, pageId }`
   * @returns {Promise<object>} `{ ok, data }` or `{ ok: false, code, message }` — never a throw
   */
  async function request(source, input = {}) {
    if (!isPlainObject(input)) return refused('invalid_request', 'a bridge request must be an object');
    if (input.token !== token) return refused('unauthorized', 'this document is not allowed to use this bridge');
    if (isText(input.sessionId) && input.sessionId !== sessionId) {
      return refused('unauthorized', 'this bridge serves another session');
    }

    const use = isText(input.use) ? input.use.trim() : '';
    if (!USES.includes(use)) return refused('unknown_request', `"${use}" is not a request this bridge serves`);

    const gate = allowed();
    if (gate.ok !== true) return gate;

    const payload = isPlainObject(input.payload) ? input.payload : {};
    if (JSON.stringify(payload).length > REQUEST_LIMIT) {
      return refused('invalid_request', 'the request is too large');
    }

    // THE MANIFEST IS THE AUTHORITY ON WHETHER A URL IS A PAGE. A document on a url no page matches
    // may not read anything.
    const frameUrl = isText(input.url) ? input.url : url();
    const matched = page(frameUrl);
    if (!matched) return refused('page_not_matched', 'this document is not a page of the active payload');

    const active = activePayload();
    // THE PAGE KEY, from the two places it can come from. Playwright's binding source has no `tabId`; the
    // session does, and it is the key its runs are recorded under (and the one every authorization check
    // asks for). A source that names one wins, so a future multi-tab binding needs no change here.
    const ownFrame = (() => {
      try {
        const value = typeof frame === 'function' ? frame() : null;
        return value && typeof value === 'object' ? value : null;
      } catch {
        return null;
      }
    })();
    const tabId = Number.isInteger(source?.tabId)
      ? source.tabId
      : Number.isInteger(ownFrame?.tabId)
        ? ownFrame.tabId
        : null;
    const frameId = Number.isInteger(source?.frameId)
      ? source.frameId
      : Number.isInteger(ownFrame?.frameId)
        ? ownFrame.frameId
        : 0;

    const context = {
      sessionId,
      executionId: executionId(),
      pageId: matched.id ?? null,
      payloadId: active?.id ?? null,
      payloadVersion: active?.version ?? null,
      url: frameUrl,
      tabId,
      frameId
    };

    try {
      switch (use) {
        case 'variables.get':
          return await dataRead(payload, context);
        case 'mailbox.get':
          return await mailGet(payload);
        case 'event.send':
          return await eventSend(payload, context);
        case 'proxy.set':
        case 'proxy.clear':
          // A PROXY IS A LAUNCH OPTION in this architecture: it is chosen on the session, and it takes
          // effect when that session is restarted. Changing it under a running browser is not offered.
          return refused(
            'not_supported',
            'a proxy belongs to the session: select it on the session and restart it to change the egress'
          );
        case 'proxy.status':
          /** A READ: the proxy this document leaves by, so a payload can remember what created an appointment. */
          return await ops.proxyStatus();
        case 'navigation.report':
          return await navigationReport(payload, context);
        case 'cdp.command':
          return await ops.cdpCommand(payload.method, payload.params);
        case 'cdp.subscribe':
          return await ops.cdpSubscribe(payload.method, payload.id);
        case 'cdp.unsubscribe':
          return await ops.cdpUnsubscribe(payload.id);
        case 'cdp.enabled':
          return await ops.cdpEnabled(payload.domain);
        case 'dom.upload':
          return await ops.upload(payload.selector, payload.file);
        case 'browser.open':
          return await ops.open(payload.url);
        case 'browser.navigate':
          return await ops.navigate(payload.url);
        case 'browser.reload':
          return await ops.reload(payload.ignoreCache === true);
        default:
          return refused('unknown_request', `"${use}" is not a request this bridge serves`);
      }
    } catch (error) {
      log.problem('bridge', {
        step: 'request-failed',
        use,
        sessionId,
        message: String(error?.message ?? error).slice(0, 200)
      });
      return refused('request_failed', 'the local server could not complete the request');
    }
  }

const served = (data) => ({ ok: true, data: data === undefined ? null : data });


  /** ONE declared-variable read, from the profile the SESSION runs as. */
  async function dataRead(payload, context) {
    const scope = dataScope.forSession(sessionId);
    if (scope.ok !== true) return refused(scope.error ?? 'profile_required', scope.message ?? null);

    const result = await scope.controller.get({
      path: isText(payload.path) ? payload.path.trim() : null,
      // THE PAYLOAD ASKS FOR THE BYTES: a `file` declaration's value arrives with a `dataUrl`, because a
      // script in the page cannot open a local path. The panel's own reads do not set this.
      bytes: true,
      context: {
        tabId: context.tabId,
        frameId: context.frameId,
        url: context.url,
        pageId: context.pageId,
        executionId: context.executionId,
        payloadId: context.payloadId,
        payloadVersion: context.payloadVersion
      }
    });
    return result?.ok === true
      ? served(result.value === undefined ? null : result.value)
      : refused(result?.error ?? 'data_unavailable', result?.message ?? 'the declared value could not be read');
  }

  /** ONE mailbox read, for the profile this session runs as. */
  async function mailGet(payload) {
    if (!mail || typeof mail.search !== 'function') {
      return refused('mail_unavailable', 'this client has no mailbox service');
    }

    const session = sessions.get(sessionId);
    if (!session) return refused('session_unknown', 'this client does not hold a live session with that id');
    if (!session.localProfileId) {
      return refused(
        'profile_required',
        'this session has no local profile: attach one to the session so its mailbox can be read'
      );
    }

    const found = await mail.search({
      profileId: session.localProfileId,
      filter: isText(payload.filter) ? payload.filter.trim() : null,
      limit: Number.isInteger(payload.limit) ? payload.limit : null,
      pageToken: isText(payload.pageToken) ? payload.pageToken : null
    });
    if (found?.ok !== true) {
      return refused(found?.error ?? 'mail_unavailable', found?.message ?? 'the mailbox could not be read');
    }
    return served({
      profileId: found.profileId,
      email: found.email,
      filter: found.filter,
      emails: found.messages,
      unreadable: found.unreadable,
      limit: found.limit,
      nextPageToken: found.nextPageToken,
      resultSizeEstimate: found.resultSizeEstimate
    });
  }

  /**
   * ONE APPLICATION EVENT.
   *
   * The TYPE and the NAME come from the payload; the SESSION, the EXECUTION, the PAYLOAD IDENTITY and
   * the DOCUMENT come from this server. The dispatcher then applies the manifest's own declaration:
   * local handler, main-server forward, both, or off.
   */
  async function eventSend(payload, context) {
    const type = isText(payload.type) ? payload.type.trim() : '';
    if (!type) return refused('type_required', 'an event needs a type');

    const event = {
      type,
      name: isText(payload.name) ? payload.name.trim() : null,
      data: isPlainObject(payload.data) ? payload.data : {},
      sessionId,
      executionId: context.executionId,
      url: context.url,
      pageId: context.pageId
    };

    const result = await events.dispatch(
      event,
      // THE FRAME TRAVELS WITH THE EVENT. The dispatcher hands this context to the forward path, which
      // authorizes with the shared rule — and that rule decides on the SENDER's tab and frame. Without
      // them a forwarded event is refused with "the request has no tab context" before the main server
      // is ever asked, which is why a `server`/`both` event could never be delivered.
      {
        sessionId,
        executionId: context.executionId,
        url: context.url,
        pageId: context.pageId,
        tabId: context.tabId,
        frameId: context.frameId,
        at: iso()
      }
    );

    /**
     * THE TELEGRAM CHANNEL, fed by THIS local instance's own accepted event — INDEPENDENTLY OF THE REMOTE LEG.
     *
     * THE BUG THIS FIXES. `slots` and `book` are declared `delivery: "server"`, and their dispatch answers with the
     * MAIN SERVER's result. Caution said "only alert when the dispatch said ok" — so with no reachable main server
     * (offline, unconfigured, authorization lost) the two events an operator actually wants an alert for were
     * refused and NOTHING was ever sent, even though the booking had just happened on this machine. That made the
     * alert channel depend on the remote server, which it must never do.
     *
     * WHAT QUALIFIES AN EVENT NOW: it was emitted by a session THIS process runs (the bridge is closure-bound to it),
     * and its type is declared by the ACTIVE payload manifest. That is the local origin and the local contract, and
     * it is checked HERE — not by the remote answer. `noteEvent` then applies the operator's selection, the
     * duplicate guard and the delivery rules, and it never throws into this request.
     *
     * AN EVENT THE LOCAL CONTRACT DOES NOT DECLARE IS STILL NOT AN ALERT: a stale document, a foreign name or a
     * rejected frame produces no message, exactly as before.
     */
    const declaredLocally =
      typeof events.declares === 'function' ? events.declares(type) === true : result?.ok === true;
    if (declaredLocally) {
      try {
        telegram?.noteEvent?.(
          {
            type,
            name: event.name,
            data: event.data,
            sessionId,
            executionId: context.executionId,
            at: iso()
          },
          {
            url: context.url,
            pageId: context.pageId,
            sessionId,
            executionId: context.executionId,
            /**
             * THE ORIGIN IS STATED BY THE SERVER, NOT BY THE PAYLOAD. Only the content bridge can say this, because
             * only it knows which session the document belongs to; a frame that claimed it would still have to name
             * a session this process owns for the alert to be allowed.
             */
            origin: 'local-session'
          }
        );
      } catch (error) {
        log.problem('telegram', {
          step: 'note-failed',
          message: String(error?.message ?? error).slice(0, 160)
        });
      }
    }

    if (result?.ok === true) return served(result);
    return refused(result?.error ?? 'not_delivered', result?.message ?? 'the event was not accepted');
  }

  /**
   * A NAVIGATION the document observed (an SPA route change).
   *
   * The document reports; the SERVER decides — `runOnNavigation`, the ACTIVE manifest and the duplicate
   * rule are applied by the session manager, exactly as they are for a navigation the browser performs
   * itself.
   */
  async function navigationReport(payload, context) {
    const reported = isText(payload.url) ? payload.url : context.url;
    const decision = await sessions.pageNavigation({
      sessionId,
      url: reported,
      tabId: context.tabId,
      transition: isText(payload.transition) ? payload.transition : 'spa'
    });
    return served(decision ?? { ok: true });
  }

  return { request, sessionId, uses: () => [...USES] };
}
