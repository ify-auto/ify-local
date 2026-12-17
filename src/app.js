/**
 * The composition root — where the six modules are wired into one application.
 *
 * This file is the local counterpart of the retired `client/sw/index.js`: it builds the objects, decides who may
 * call whom, and exposes exactly the operations the local HTTP surface needs. It contains no business
 * rule of its own — every rule lives in the module that owns it.
 *
 * THE WIRING, in one direction:
 *
 *   main-server boundary  <- credentials from the account store, base from one resolver
 *   auth controller       -> the boundary; starts/stops the payload update stream
 *   payload pipeline      -> the boundary + the store (filesystem + SQLite)
 *   browser runtime       -> the payload gate + the content bridge's reports
 *   data / events         -> the payload pipeline + the shared authorization rule
 *   sessions              -> the browser runtime + the payload pipeline + the proxy gate
 *   proxy / settings      -> SQLite + the Chrome instance (a proxy is applied, never tested)
 *
 * The account and the sessions are handed to the authorizers as LIVE delegating objects, because the
 * rules must read them at REQUEST time: a snapshot captured at construction would answer for an account
 * that may already be gone, and a run that ended must still OWN its frame while the document is open.
 *
 * No module reaches the server's database, and no module invents an endpoint: the boundary calls only
 * the five routes `docs/api.md` documents.
 */

import * as accountStore from './auth/account-store.js';
import { clientId as computeClientId } from './auth/identity.js';
import { createAuthController } from './auth/controller.js';
import { classifyAuthorization } from './auth/authorization.js';
import { createServerApi } from './main-server.js';
import { createPayloadPipeline } from './payload/pipeline.js';
import { createPayloadStore } from './payload/store.js';
import { createUpdateSocket } from './payload/updates.js';
import { matchPage, pagesWithTargets } from './payload/pages.js';
import { publicStatus } from './payload/state.js';
import { createDataController } from './data/index.js';
import { createDataScope } from './data/scope.js';
import * as mediaFiles from './media/files.js';
import { createBrowserManager } from './browser/manager.js';
import { createSessionBridge } from './browser/bridge.js';
import { EventDispatcher, normalizeDeclarations, DELIVERY } from './events/dispatcher.js';
import { ActionsHandler } from './events/handlers/actions-handler.js';
import { ProgressHandler } from './events/handlers/progress-handler.js';
import { SlotsHandler } from './events/handlers/slots-handler.js';
import { createProfilesController } from './profiles/controller.js';
import * as profilesStore from './profiles/store.js';
import { createEventController } from './events.js';
import { createProxyController } from './proxy/index.js';
import { SessionManager } from './session/manager.js';
import * as sessionStore from './session/store.js';
import { createGmailApi } from './gmail/api.js';
import { createGmailRegistry } from './gmail/registry.js';
import { migrateLegacyConfiguration, agencyOAuth, clearAgencyOAuth, credentials, saveAgencyOAuth } from './gmail/agency.js';
import { createBrowserConsoleTransport } from './gmail/console.js';
import { createConsoleBrowserManager } from './gmail/console-browser.js';
import { createConsoleSession } from './gmail/console-session.js';
import { createAudienceService } from './gmail/audience.js';
import { createOauthSetupService } from './gmail/setup.js';
import { googleConsoleProfileDir } from './paths.js';
import { profilesWithAuthorization } from './gmail/store.js';
import { createGoogleOAuth } from './gmail/oauth.js';
import { createMailService } from './mail/service.js';
import { createAuthorizer, SESSION_LIFECYCLE } from './authorize.js';
import * as settings from './config/settings.js';
import { describeMainUrl, resolveMainUrl } from './config/main-server.js';
import { createLogger } from './log.js';
import * as db from './sqlite/index.js';
import * as notificationStore from './notifications/store.js';
import { createInbox } from './notifications/inbox.js';
import { createNotificationObserver } from './notifications/observer.js';
import { createTelegramController } from './telegram/controller.js';
import { createTelegramOnboarding } from './telegram/onboarding.js';
import { createUpdateGate } from './telegram/update-gate.js';
import { createTelegramBot } from './telegram/bot.js';
import { telegramKeyFile as defaultTelegramKeyFile } from './paths.js';

/**
 * Builds the application.
 *
 * @param {object} [options]
 * @param {string|null} [options.databaseFile] - an explicit database path (tests, `:memory:`).
 * @param {string|null} [options.payloadRoot] - an explicit payload root (tests).
 * @param {object|null} [options.serverApi] - an injected main-server boundary (tests only; the
 *   authorization and payload checks still run exactly as in production).
 * @param {object} [options.log] - a log sink; a scope-named logger by default.
 */
export function createApplication({
  databaseFile = null,
  payloadRoot = null,
  serverApi = null,
  trustedKeys = undefined,
  // A TEST seam with the same meaning as the browser manager's own option: the Playwright launcher a
  // suite supplies, so it never opens the operator's real Chrome. `null` means `playwright` itself.
  browserLauncher = null,
  // A TEST seam: the profile root the session directories live under (defaults to
  // `CHROME_PROFILE_ROOT` / `<data>/chrome-profiles`), so a suite never writes next to real data.
  browserRoot = undefined,
  // A TEST seam: the `fetch` the Google OAuth client and the Gmail API use. Omitted, the real one is.
  // It exists so a suite can prove the mailbox flows end to end without a client id, a mailbox or a
  // network — never so production can point Google somewhere else.
  googleFetch = null,
  // TEST seams for the Google CONSOLE browser and session: a suite supplies its own launcher (so it never
  // opens the operator's real Chrome) and a disposable profile directory. Production uses neither.
  consoleLauncher = null,
  consoleProfileDir = undefined,
  consoleExecutable = null,
  // A TEST seam for the PLAIN sign-in window (phase 1): a suite supplies its own spawner so no real
  // Chrome window opens. Production omits it.
  consoleSignInLauncher = null,
  // A TEST seam: the URL the session navigates to (defaults to Google Cloud Console). A suite points it at
  // its own local server so it never touches Google.
  consoleUrl = null,
  // TEST seams for the TELEGRAM channel: the Bot API client a suite supplies (so nothing is sent to
  // Telegram) and the key file that seals the token (so a suite never writes next to real data).
  // Production omits both.
  telegramBot = null,
  telegramKeyFile = null,
  log = createLogger('app')
} = {}) {
  db.open(databaseFile ?? undefined);
  const store = createPayloadStore(payloadRoot ? { root: payloadRoot } : {});
  store.sweep();

  /**
   * AUTHORIZATION GATE STATE.
   *
   * The process starts blocked: a persisted account/key is NOT proof of current authorization.
   * The first `/api/auth/refresh` (or a fresh sign-in) that the main server accepts unlocks it.
   * `authorizationPurged` makes the cleanup idempotent without re-running a VACUUM on every refusal.
   */
  let authorizationBlocked = true;
  let authorizationConfirmed = false;
  let authorizationPurged = false;
  let authorizationPurgeFailed = false;
  let authorizationCleanupStarted = false;
  let authorizationLoss = 'authorization_unconfirmed';
  let authorizationExpiryTimer = null;

  // THE INBOX EXPIRES ON SCHEDULE, including while the process was down: the first sweep
  // after a start removes everything whose 24 hours ended in the meantime. The timer below
  // keeps that true while the process is idle too, so an expired entry is removed even if
  // nobody opens the page.
  const expiredNotifications = notificationStore.prune();
  if (expiredNotifications.removed > 0) {
    log.info('notifications', { step: 'expired', count: expiredNotifications.removed });
  }

  const notificationSweep = setInterval(() => {
    try {
      notificationStore.prune();
    } catch {
      // A sweep that cannot run is reported by the next read; it must not stop the process.
    }
  }, 60 * 60 * 1000);
  notificationSweep.unref?.();

  /**
   * THE BROWSER LAYER. `browser` owns one Playwright context per session (and the persistent profile
   * directory each session owns); the runtime in `./browser/runtime.js` owns what happens inside it.
   * It is built FIRST, because everything that needs a browser now asks this.
   */
  const browser = createBrowserManager({
    ...(browserRoot === undefined ? {} : { root: browserRoot }),
    ...(browserLauncher === null ? {} : { launcher: browserLauncher }),
    settings: () => settings.browserSettings(),
    log: createLogger('browser')
  });

  // CONFIGURATION MIGRATION, once: a Google OAuth application stored by the previous WEB implementation
  // is REPLACED, never reinterpreted — a Web client id is not a Desktop client id. Profile
  // authorizations and refresh tokens are left exactly where they are.
  const oauthMigration = migrateLegacyConfiguration();
  if (oauthMigration.migrated === true) {
    log.info('gmail', {
      step: 'oauth-configuration-replaced',
      from: oauthMigration.from,
      authorizationsPreserved: oauthMigration.authorizationsPreserved === true
    });
  }

  /** THE one base-URL resolver: environment override -> stored setting -> shipped default. */
  const base = () => resolveMainUrl({ override: settings.mainUrlOverride() });

  const api = serverApi ?? createServerApi({
    resolveBase: async () => base(),
    credentials: async () => accountStore.credentials(),
    // A 401/403 from ANY authenticated main-server call is an immediate revocation signal.
    // `handleServerAuthorizationRefusal` is a hoisted function defined with the central cleanup.
    onAuthorizationRefused: (detail) => handleServerAuthorizationRefusal(detail)
  });

  /**
   * THE ACTIVE PAYLOAD'S IDENTITY — resolved from what was actually selected and activated, never from a
   * shipped literal.
   *
   *   1. `selectedPayload` (a setting an operator set through the payload page) wins;
   *   2. otherwise the id of the payload that is already stored and activated (a fact written by the last
   *      successful verification);
   *   3. otherwise there is NO active payload, and every consumer is told so instead of being handed an id
   *      nobody chose.
   *
   * One pipeline is built per id and cached, so switching payloads switches the identity, the manifest and
   * the scripts that new commands use — the OLD pipeline's stored state is not migrated or mixed.
   */
  const pipelines = new Map();

  function pipelineFor(id) {
    if (authorizationBlocked) return null;
    if (!pipelines.has(id)) {
      pipelines.set(
        id,
        createPayloadPipeline({
          api,
          id,
          store,
          // The account record is the source of truth; the flags are the process's fail-closed
          // switch. Both must be true, and the snapshot itself must still classify as valid, before
          // any payload read, fetch or activation.
          authorized: () => {
            if (authorizationBlocked || !authorizationConfirmed) return false;
            try {
              return classifyAuthorization(auth.authorization()).ok === true;
            } catch {
              return false;
            }
          },
          // `trustedKeys` is a TEST seam with the same meaning as the extension's `keys` option: a suite
          // signs with a keypair it generated, and the pinned production key stays exactly as shipped.
          ...(trustedKeys === undefined ? {} : { keys: trustedKeys }),
          log: createLogger('payload')
        })
      );
    }
    return pipelines.get(id);
  }

  /** The id of the payload this client runs, or null when none was selected and none is stored. */
  function activePayloadId() {
    if (authorizationBlocked) return null;
    const selected = settings.payloadId();
    if (selected) return selected;
    return store.activePayloadIds()[0] ?? null;
  }

  /** The pipeline for the ACTIVE payload, or null. */
  function activePipeline() {
    if (authorizationBlocked) return null;
    const id = activePayloadId();
    return id === null ? null : pipelineFor(id);
  }

  /**
   * The payload pipeline AS THE REST OF THE APPLICATION SEES IT.
   *
   * It delegates to the active payload's pipeline, and answers every question with a structured refusal when
   * there is no active payload — the same shape a blocked gate uses, so a caller that already handles
   * "not ready" needs no new branch. Nothing here invents an id or a version.
   */
  const noPayload = (message = 'no payload has been selected or loaded') => ({
    ok: false,
    error: 'no_payload',
    blocked: 'no_payload',
    message
  });

  const unauthorizedPayload = () => ({
    ok: false,
    error: 'unauthorized',
    blocked: 'unauthorized',
    message: 'the local client is not authorized to use payloads'
  });

  /**
   * THE PAYLOAD-SIDE GATE. Every read/fetch/use passes the SAME authorization verdict the
   * extension boundary uses, so key expiry or a refused credential cannot be bypassed through a
   * local panel/session path that never opened an extension socket.
   */
  const payloadAccess = () => {
    if (authorizationBlocked) return { ok: false, error: 'unauthorized', reason: authorizationLoss };
    try {
      return authorizationGate();
    } catch {
      return { ok: false, error: 'unauthorized', reason: 'auth_unavailable' };
    }
  };

  /**
   * THE UPSTREAM CONNECTION'S LAST REPORTED STATE.
   *
   * ONE socket serves the whole process, so its state is remembered HERE rather than only inside a
   * payload's pipeline: a fresh installation with nothing selected still has (or has not) a live
   * connection, and the Payload page has to be able to say which. `status.stream` reports this — the
   * transport's answer — while everything else in that record is the active payload's gate.
   */
  let upstreamStream = null;

  const payloads = {
    get id() {
      return activePayloadId();
    },
    gate: () => {
      if (payloadAccess().ok !== true) {
        return { ready: false, blocked: 'unauthorized', version: null, reason: unauthorizedPayload().message };
      }
      const pipeline = activePipeline();
      return pipeline ? pipeline.gate() : { ready: false, blocked: 'no_payload', version: null, reason: noPayload().message };
    },
    active: () => {
      if (payloadAccess().ok !== true) return unauthorizedPayload();
      const pipeline = activePipeline();
      return pipeline ? pipeline.active() : noPayload();
    },
    status: () => {
      if (payloadAccess().ok !== true) {
        return {
          payloadId: null,
          version: null,
          ready: false,
          blocked: 'unauthorized',
          reason: unauthorizedPayload().message,
          state: null,
          stream: upstreamStream
        };
      }
      const pipeline = activePipeline();
      const base = pipeline
        ? pipeline.status()
        : { payloadId: null, version: null, ready: false, blocked: 'no_payload', reason: noPayload().message, state: null };
      // The CONNECTION is the process's, not a payload's: without this a client with no active payload
      // would report "Idle" while its socket was open and receiving.
      return { ...base, stream: upstreamStream ?? base.stream };
    },
    refresh: () => {
      if (payloadAccess().ok !== true) return Promise.resolve(unauthorizedPayload());
      const pipeline = activePipeline();
      return pipeline ? pipeline.refresh() : Promise.resolve(noPayload());
    },
    /**
     * THE USER-FACING DOCUMENT: the pipeline's curated status, through the same authorization gate.
     *
     * `status()` above is the internal one — it names the payload id, the verifying key and the verifier's own
     * sentences, which is what the log and the decisions need and what a browser must never receive. This is the
     * only payload document a route answers with.
     */
    publicStatus: () => {
      if (payloadAccess().ok !== true) {
        return publicStatus({
          version: null,
          ready: false,
          blocked: 'unauthorized',
          reason: unauthorizedPayload().message,
          stream: { state: upstreamStream?.state ?? 'idle' }
        });
      }
      const pipeline = activePipeline();
      const base = pipeline ? pipeline.publicStatus() : publicStatus({ blocked: 'no_payload', ready: false });
      // The CONNECTION is the process's, not a payload's (see `status()`).
      return { ...base, listening: upstreamStream?.state === 'open' || base.listening === true };
    },
    ensure: () => {
      if (payloadAccess().ok !== true) return Promise.resolve(unauthorizedPayload());
      const pipeline = activePipeline();
      return pipeline ? pipeline.ensure() : Promise.resolve(noPayload());
    },
    noteUpdate: (change) => {
      if (payloadAccess().ok !== true) return Promise.resolve(unauthorizedPayload());
      // THE MAIN SERVER ANNOUNCED A PAYLOAD, and this client has none selected: that announcement IS the
      // selection. This is how a fresh installation learns which payload it runs now that no id ships in
      // the configuration — and it is why nothing here has to guess.
      const named = typeof change?.payloadId === 'string' && change.payloadId ? change.payloadId : null;
      if (named && settings.payloadId() === null) {
        try {
          settings.selectPayload(named);
          log.info('payload', { step: 'selected', payloadId: named, source: 'update-stream' });
        } catch (error) {
          log.problem('payload', { step: 'select', message: error?.message ?? String(error) });
        }
      }

      // An update notification names its own payload id; it is routed to THAT payload's pipeline, so a
      // notification about a payload this client does not run is reported as not ours.
      const pipeline = named ? pipelines.get(named) ?? null : null;
      if (pipeline) return pipeline.noteUpdate(change);
      const active = activePipeline();
      return active ? active.noteUpdate(change) : Promise.resolve(noPayload());
    },
    noteStream: (state) => {
      upstreamStream = state && typeof state === 'object' ? { ...state } : null;
      if (authorizationBlocked) return;
      const pipeline = activePipeline();
      if (pipeline) pipeline.noteStream(state);
    },
    versions: () => {
      if (payloadAccess().ok !== true) return [];
      const pipeline = activePipeline();
      return pipeline ? pipeline.versions() : [];
    },

    /** Blocks payload use (and aborts any in-flight fetch) without deleting retained artifacts. */
    block: () => {
      authorizationBlocked = true;
      for (const pipeline of pipelines.values()) pipeline.block();
    },

    /** Re-enables retained payloads after a valid authorization is restored. */
    allow: () => {
      authorizationBlocked = false;
      for (const pipeline of pipelines.values()) pipeline.allow();
    },

    /** Blocks and purges every payload artifact and every in-memory pipeline. */
    purge: () => {
      authorizationBlocked = true;
      for (const pipeline of pipelines.values()) pipeline.block();
      pipelines.clear();
      upstreamStream = null;
      const result = store.purgeAll();
      try {
        settings.selectPayload(null);
      } catch (error) {
        log.problem('payload', { step: 'purge-selection', message: error?.message ?? String(error) });
      }
      return result;
    }
  };


  /** The live account, as the authorizers must see it. */
  const liveAuth = {
    status: () => auth.status()
  };

  /** The live coordinator, as the authorizers must see it. */
  const liveSessions = {
    activeFor: (input) => sessions.activeFor(input),
    ownerFor: (input) => sessions.ownerFor(input),
    localSessionFor: (input) => sessions.localSessionFor(input)
  };

  const data = createDataController({
    payloads,
    auth: liveAuth,
    sessions: liveSessions,
    files: mediaFiles,
    profileId: null,
    log: createLogger('data')
  });

  /**
   * THE MANIFEST, AS AN EXECUTION PLAN.
   *
   * It takes the ACTIVE payload's own manifest and nothing else — there is no local list of urls and no
   * local list of match rules anywhere in this server. A session that needs a target reads it here; the
   * browser runtime reads the same manifest through `payload/pages.js` when it decides what a document
   * runs.
   */
  function manifestTargets() {
    const active = payloads.active();
    if (active.ok !== true) return [];
    return pagesWithTargets(active.record?.manifest?.pages);
  }

  /**
   * PER-PROFILE DATA CONTROLLERS (a local addition, not part of the main-server contract).
   *
   * Each local profile owns its declared-variable values, so they are reached through a data controller bound
   * to THAT profile's storage — the same controller, the same manifest validation, a different document.
   * `dataForProfile` builds one per profile and caches it for the life of the process.
   */
  const profileDataControllers = new Map();
  const dataForProfile = (profileId) => {
    const key = String(profileId ?? '');
    if (!profileDataControllers.has(key)) {
      profileDataControllers.set(
        key,
        createDataController({
          payloads,
          storage: profilesStore.dataStore(key),
          auth: liveAuth,
          sessions: liveSessions,
          files: mediaFiles,
          profileId: key,
          log: createLogger('profiles')
        })
      );
    }
    return profileDataControllers.get(key);
  };

  const profiles = createProfilesController({ dataForProfile });


  const events = createEventController({
    payloads,
    api,
    auth: liveAuth,
    sessions: liveSessions,
    log: createLogger('events')
  });

  /**
   * THE INBOX AND ITS ANNOUNCEMENT.
   *
   * The update socket writes through `inbox.receive`, which announces a notification ONLY
   * when its id was inserted for the first time. The panel's stream subscribes here, so a
   * duplicate frame cannot add a card or play a second sound.
   */
  const notificationObserver = createNotificationObserver({
    onError: (error) =>
      log.problem('notifications', { step: 'listener-failed', message: error?.message ?? null })
  });
  const inbox = createInbox({ observer: notificationObserver });

  /**
   * TELEGRAM — the SECOND, OPTIONAL delivery channel, and it is deliberately NOT the inbox.
   *
   * It subscribes to nothing the inbox publishes: it is fed by the payload's own events as THIS
   * process accepts them (`bridge.js` -> the dispatcher -> `noteEvent`). The active manifest is its
   * only event vocabulary, so when a new payload is installed its selection is synchronized with the
   * new declarations (`sync`, called from the update path below).
   */
  const telegramFile = telegramKeyFile ?? defaultTelegramKeyFile;
  /**
   * THE SESSION REGISTRY, AS A LATE-BOUND REFERENCE.
   *
   * The Telegram controller is built before the registry (the registry needs the bridge, which needs the controller),
   * so the origin gate reads this box at CALL time instead of capturing an object that does not exist yet.
   */
  const liveSessionsRef = { current: null };
  // ONE Bot API client for delivery and setup: a stateless wrapper, so sharing it adds no consumer.
  const telegramBotClient = telegramBot ?? createTelegramBot();
  // ONE `getUpdates` gate for both features that read updates (see `telegram/update-gate.js`).
  const telegramGate = createUpdateGate();

  const telegram = createTelegramController({
    payloads,
    bot: telegramBotClient,
    file: telegramFile,
    gate: telegramGate,
    /**
     * WHICH SESSIONS THIS LOCAL SERVER OWNS — the origin gate.
     *
     * A session is local when this process holds it (live) or when its row is in this installation's database (a
     * member that was stopped, or one a restart has not loaded). A session id that answers neither cannot be the
     * source of an alert here, whatever the frame claims. Read at CALL time, because the registry is built below.
     */
    localSession: (id) => Boolean(liveSessionsRef.current?.get?.(id) ?? sessionStore.get(id)),
    log: createLogger('telegram')
  });

  /**
   * THE GUIDED SETUP — a separate service over the SAME configuration row and the SAME Bot API client.
   *
   * It shares the `getUpdates` gate with chat discovery, so the wizard waiting for Start and the
   * management action "find my chat" can never poll Telegram at the same time.
   */
  const telegramOnboarding = createTelegramOnboarding({
    bot: telegramBotClient,
    file: telegramFile,
    gate: telegramGate,
    refreshBot: () => telegram.refreshBot(),
    disconnect: () => telegram.disconnect(),
    log: createLogger('telegram')
  });

  const updates = createUpdateSocket({
    api,
    onUpdate: async (change) => {
      // RETURN the pipeline's verdict. A blocked/failed application must not be recorded as
      // "applied": updates will retry it on the next notification/reconcile instead of silently
      // losing the only frame that would have selected/fetched the payload.
      const outcome = await payloads.noteUpdate(change);
      if (outcome?.ok !== true) {
        log.problem('update', {
          step: 'blocked',
          error: outcome?.error ?? 'payload_update_not_applied',
          message: outcome?.message ?? null
        });
      }
      // A NEW ACTIVE MANIFEST REDEFINES THE EVENTS. The Telegram selection follows it: selections for
      // events that still exist are kept, removed declarations are dropped, new ones arrive UNSELECTED.
      try {
        telegram.sync();
      } catch (error) {
        log.problem('telegram', { step: 'sync-failed', message: error?.message ?? null });
      }
      return outcome;
    },
    // A standard user notification is stored in the local inbox and shown on its own page.
    // It never reaches `onUpdate`, so it cannot trigger a payload fetch or verification.
    onNotification: (notification) => {
      const saved = inbox.receive(notification);
      if (saved.ok !== true) {
        log.problem('notifications', { step: 'refused', error: saved.error });
      }
      return saved;
    },
    onAuthorizationRefused: (detail) => handleServerAuthorizationRefusal(detail),
    onState: (state) => payloads.noteStream(state)
  });

  /**
   * The proxy manager and the session registry hand each other a seam, so the proxy is built first and
   * asks the registry at CALL time whether a run is in flight.
   */
  const proxy = createProxyController({
    sessionActive: () => sessions.hasActive(),
    log: createLogger('proxy')
  });

  /**
   * THE PAYLOAD'S THREE COLLABORATORS, as LIVE delegating objects.
   *
   * Each one forwards to the module that owns the rule, and reads it at CALL time — which is what lets
   * the composition above stay readable while the objects below (the variable scope, the mailbox
   * service) are still being built. None of them holds a copy of anything.
   */
  const scope = {
    forSession: (sessionId) => dataScope.forSession(sessionId),
    forLocalProfile: (localProfileId) => dataScope.forLocalProfile(localProfileId)
  };
  const mailbox = { search: (input) => mail.search(input) };

  /**
   * THE EVENT DISPATCHER — the ONE path an event travels.
   *
   * `progress` is delivered locally (the session's card), every other declared type follows its own
   * declaration, and a `server`/`both` event is forwarded through the EXISTING main-server controller
   * (`./events.js`). One dispatcher, one handler per file, no per-type branch here.
   */
  let dispatcherInstance = null;
  /** The ACTIVE manifest's event declarations, normalized — read at CALL time, never cached. */
  function eventDeclarations() {
    const active = payloads.active();
    const raw = active.ok === true ? active.record?.manifest?.schema?.events : [];
    const normalized = normalizeDeclarations(raw);
    if (normalized.ok === true) return normalized.declarations;
    log.warn('events', { step: 'event-declaration-invalid', message: normalized.message });
    return [];
  }
  function eventDispatcher() {
    if (dispatcherInstance) return dispatcherInstance;
    const declarations = () => eventDeclarations();
    dispatcherInstance = new EventDispatcher({
      handlers: [new SlotsHandler(), new ProgressHandler({ sessions }), new ActionsHandler({ sessions })],
      forward: (event, context) =>
        events.send({
          event: { name: event.name ?? null, type: event.type ?? null, data: event.data ?? {}, payload: null },
          context: {
            tabId: context.tabId ?? null,
            frameId: context.frameId ?? 0,
            url: context.url ?? null,
            pageId: context.pageId ?? null,
            executionId: context.executionId ?? null
          }
        }),
      declared: (type) => {
        const wanted = typeof type === 'string' ? type.trim() : '';
        if (!wanted) return DELIVERY.SERVER;
        const declaration = declarations().find((entry) => entry.type === wanted);
        return declaration ? declaration.delivery : DELIVERY.SERVER;
      },
      log: createLogger('events')
    });
    return dispatcherInstance;
  }
  const dispatcher = {
    dispatch: (event, context) => eventDispatcher().dispatch(event, context),
    deliveryOf: (event) => eventDispatcher().deliveryOf(event),
    /**
     * WHETHER THE ACTIVE PAYLOAD DECLARES THIS EVENT TYPE.
     *
     * The one question the Telegram channel needs to decide that an event belongs to the LOCAL contract — asked of
     * the same declarations the dispatcher routes with, so "the payload emits it" and "the manifest declares it"
     * can never disagree.
     */
    declares: (type) => {
      const wanted = typeof type === 'string' ? type.trim() : '';
      if (!wanted) return false;
      return eventDeclarations().some((entry) => entry.type === wanted);
    }
  };


  /**
   * THE SESSION REGISTRY. Each session is a workflow binding — one local profile, one target, one proxy
   * policy — carried out by ONE persistent Playwright-controlled Chrome. The settings getter is ONE
   * object so a session reads the current policy rather than a snapshot captured at construction.
   *
   * `bridge` is a FACTORY, and it is called when a session opens its browser: by then the variable
   * scope, the mailbox service and the event dispatcher all exist, so nothing here has to be reordered
   * (and the closure reads `sessions` at CALL time, which breaks the last cycle).
   */
  const sessions = new SessionManager({
    payloads,
    auth: liveAuth,
    proxy,
    data,
    browser,
    bridge: (input) =>
      createSessionBridge({
        ...input,
        dataScope: scope,
        mail: mailbox,
        events: dispatcher,
        sessions,
        payloads,
        telegram,
        authorized: authorizationGate,
        log: createLogger('bridge')
      }),
    // A session may name a LOCAL profile; the manager refuses an id that names nothing rather than
    // storing a binding no read could ever resolve.
    localProfileExists: (profileId) => Boolean(profilesStore.get(profileId)),
    // THE VARIABLES a session's profile holds — read by the panel through ONE resolver, exactly as the
    // payload's own declared reads are.
    variablesFor: ({ sessionId }) => variablesForSession(sessionId),
    settings: () => ({ ...settings.sessionSettings(), runOnNavigation: settings.executionSettings().runOnNavigation }),
    // THE MANIFEST DECIDES WHAT A RUN OPENS. `defaultTarget` is the FIRST page that declares a `target`
    // (manifest order), and `manifestTargets` is all of them: a session start opens every declared
    // target, and the run happens in the first. No local url is consulted, because none exists.
    defaultTarget: () => manifestTargets()[0]?.target ?? null,
    manifestTargets: () => manifestTargets(),
    browserSettings: () => settings.browserSettings(),
    log: createLogger('session')
  });

  // THE REGISTRY IS PUBLISHED for the one gate that had to be built before it (Telegram's origin check).
  liveSessionsRef.current = sessions;

  /**
   * WHICH controller a declared-variable read is served from — ONE resolver, used by the payload lane
   * (`dataGet`) and by the panel's `/api/variables?session=` routes, so a surface and a payload can
   * never disagree about whose values they are looking at.
   */
  const dataScope = createDataScope({
    root: data,
    dataForProfile,
    profileExists: (profileId) => Boolean(profilesStore.get(profileId)),
    sessionById: (sessionId) => {
      const live = sessions.get(sessionId);
      if (live) return { id: live.id, localProfileId: live.localProfileId };
      const stored = sessionStore.get(sessionId);
      return stored ? { id: stored.id, localProfileId: stored.localProfileId } : null;
    },
    sessionByTab: (tabId) => sessions.localSessionFor({ tabId })
  });

  /**
   * GMAIL — three layers, and the boundary between them is the point.
   *
   *   OAuth application   `./gmail/agency.js` — ONE Google DESKTOP client (id + its non-confidential
   *                       secret, which Google requires at the token endpoint) for the whole agency,
   *                       configured on Account -> Agency and sealed at rest. No redirect URI exists:
   *                       the callback is a temporary loopback listener on an operating-system-chosen
   *                       port (`./gmail/loopback.js`). Read through a provider, so a change takes
   *                       effect on the next authorization without a restart.
   *   profile tokens      `./gmail/registry.js` + `./gmail/store.js` — one row per profile in
   *                       `profile_gmail`, each with the account it authorized and the fingerprint of the
   *                       client that issued it.
   *   mailbox reading     `./mail/service.js` — Gmail search plus the shared MIME normalization, and the
   *                       ONE thing the panel and `IFY.mail.get()` both call.
   *
   * A profile's tokens are unreachable through another profile's id: the store is keyed by profile, and
   * the routes and the payload lane both resolve the profile before anything is read.
   */
  const oauth = createGoogleOAuth({
    credentials: () => credentials(),
    ...(googleFetch ? { fetchImpl: googleFetch } : {})
  });

  const gmail = createGmailRegistry({
    oauth,
    profileExists: (profileId) => Boolean(profilesStore.get(profileId)),
    clientFingerprint: () => agencyOAuth().fingerprint,
    ...(googleFetch ? { apiFactory: (options) => createGmailApi({ ...options, fetchImpl: googleFetch }) } : {}),
    log: createLogger('gmail')
  });

  const mail = createMailService({
    gmailFor: (profileId) => gmail.controllerFor(profileId),
    limitFor: () => settings.mailSettings().defaultLimit,
    profileExists: (profileId) => Boolean(profilesStore.get(profileId))
  });

  /**
   * THE GOOGLE CLOUD CONSOLE BOUNDARY, and the services behind it.
   *
   * The transport drives an AUTHENTICATED BROWSER SESSION (`./gmail/console-browser.js` +
   * `./gmail/console-session.js`): the operator signs in to Google ONCE in a headed Chrome window IFY
   * opens on a dedicated profile, and every later audience/console operation reuses that sign-in. No
   * cookie, token or password ever reaches Node — the request is made BY THE CONSOLE PAGE (`./gmail/console.js`).
   *
   * `available` is a LIVE getter, so the two services below see exactly the truth as the session changes,
   * and they are consumed UNCHANGED. The credential write reuses the EXISTING sealed agency store, so a
   * secret produced during setup never lives anywhere else. Both services persist through the SAME settings
   * store the rest of the app uses.
   */
  const consoleBrowser = createConsoleBrowserManager({
    profileDir: consoleProfileDir ?? googleConsoleProfileDir,
    ...(consoleLauncher === null ? {} : { launcher: consoleLauncher }),
    ...(consoleSignInLauncher === null ? {} : { signInLauncher: consoleSignInLauncher }),
    executable: consoleExecutable,
    // The console window is Google's own surface: no proxy, no Morocco locale, no geolocation.
    settings: {},
    log: createLogger('console')
  });
  const consoleSession = createConsoleSession({
    browser: consoleBrowser,
    ...(consoleUrl ? { consoleUrl } : {}),
    log: createLogger('console')
  });
  const consoleTransport = createBrowserConsoleTransport({
    session: consoleSession,
    // The audience belongs to the project Configure OAuth created and recorded. The record holds the
    // project id/number only — never a client secret.
    projectNumber: () => {
      const record = settings.read('oauthSetup', null);
      const number = record && record.facts && record.facts.projectNumber;
      return typeof number === 'string' && number ? number : null;
    },
    log: createLogger('gmail')
  });
  const settingsStore = { get: (key, fallback) => settings.read(key, fallback), set: (key, value) => settings.write(key, value) };
  const audience = createAudienceService({
    transport: consoleTransport,
    storage: settingsStore,
    now: () => new Date(),
    log: createLogger('gmail')
  });
  const oauthSetup = createOauthSetupService({
    transport: consoleTransport,
    saveCredentials: (input) => saveAgencyOAuth(input),
    isConfigured: () => agencyOAuth().configured === true,
    storage: settingsStore,
    now: () => new Date(),
    log: createLogger('gmail')
  });

  /**
   * What an agency configuration change did to the profiles that were already connected.
   *
   * A client-id change invalidates every stored token (Google binds a refresh token to the client that
   * issued it) and those profiles must reconnect. There is no second kind of change any more: a Desktop
   * client has no secret to rotate and no redirect URI to edit.
   */
  function agencyImpact(changed) {
    const authorized = profilesWithAuthorization();
    const current = agencyOAuth().fingerprint;
    const reconnect = current
      ? authorized.filter((entry) => entry.clientFingerprint && entry.clientFingerprint !== current).map((entry) => entry.profileId)
      : [];
    const level =
      changed === 'client_id'
        ? 'application-changed'
        : changed === 'removed'
          ? 'removed'
          : changed === 'new'
            ? 'configured'
            : 'unchanged';

    return {
      level,
      // Only a client that cannot match the stored fingerprint needs a new consent.
      requiresReconnect: reconnect.length > 0,
      reconnect,
      authorizedProfiles: authorized.length
    };
  }

  /**
   * The SHARED authorization rule, bound to this client's live account and registry, used by the two
   * local-additions lanes (`proxyRotate`, `gmail*`). It is the SAME rule a data read uses — not a
   * second, weaker check invented for the new methods.
   */
  const { authorize: authorizeControl } = createAuthorizer({
    sessions: liveSessions,
    auth: liveAuth,
    lifecycle: SESSION_LIFECYCLE.any,
    log: createLogger('authorize')
  });

  // ---- authorization-loss coordination ---------------------------------------
  //
  // ONE cleanup for every path: sign-out, a rejected/expired key, a 401/403 from any authenticated
  // main-server call, and a local key-expiry timer. "Unconfirmed" (a transient transport failure)
  // closes connections and blocks payload use but deliberately does NOT purge; only a lost/refused
  // authorization purges.

  function clearAuthorizationExpiry() {
    if (authorizationExpiryTimer !== null) {
      clearTimeout(authorizationExpiryTimer);
      authorizationExpiryTimer = null;
    }
  }

  function authorizationRefusal(reason = authorizationLoss) {
    return {
      ok: false,
      error: 'unauthorized',
      reason: reason ?? 'authorization_unconfirmed',
      message: 'the local client is not currently authorized'
    };
  }

  /**
   * Closes every extension transport and blocks payload use. `purge: true` is the irreversible
   * path: it also removes payload files, metadata and in-memory pipelines. Idempotent.
   */
  function loseAuthorization(reason = 'authorization_lost', { purge = true } = {}) {
    authorizationBlocked = true;
    authorizationConfirmed = false;
    authorizationLoss = reason;
    clearAuthorizationExpiry();

    try {
      updates.stop();
    } catch {
      // Already stopped.
    }

    if (purge) {
      if (!authorizationPurged) {
        try {
          const result = payloads.purge();
          authorizationPurged = result?.ok === true;
        } catch (error) {
          log.problem('auth', { step: 'payload-purge-failed', message: error?.message ?? String(error) });
        }
      }
      authorizationPurgeFailed = !authorizationPurged;
      try {
        updates.forgetApplied?.();
      } catch {
        // The next reconcile is still harmless; this only affects duplicate suppression.
      }
    } else if (!authorizationPurged) {
      payloads.block();
    }

    if (!authorizationCleanupStarted) {
      authorizationCleanupStarted = true;
      try {
        const stopped = sessions.stopAll({ reason });
        if (stopped && typeof stopped.catch === 'function') {
          stopped.catch((error) =>
            log.problem('auth', { step: 'session-stop-failed', message: error?.message ?? String(error) })
          );
        }
      } catch (error) {
        log.problem('auth', { step: 'session-stop-failed', message: error?.message ?? String(error) });
      }
    }

    return { ok: true, reason, purged: authorizationPurged };
  }


  const auth = createAuthController({
    api,
    clientId: computeClientId,
    onSettled: (snapshot) => handleAuthorizationSettled(snapshot)
  });

  /** Schedules the local expiry check from the confirmed `keyExpires`. */
  function scheduleAuthorizationExpiry(snapshot) {
    clearAuthorizationExpiry();
    if (typeof snapshot?.keyExpires !== 'string' || !snapshot.keyExpires.trim()) return;

    const expires = Date.parse(snapshot.keyExpires);
    if (!Number.isFinite(expires)) return;
    const delay = expires - Date.now();

    if (delay <= 0) {
      setTimeout(() => revokeAuthorization('key_expired'), 0).unref?.();
      return;
    }

    authorizationExpiryTimer = setTimeout(() => {
      authorizationExpiryTimer = null;
      let current = null;
      try {
        current = auth.authorization();
      } catch {
        current = null;
      }
      const decision = classifyAuthorization(current);
      if (decision.reason === 'key_expired') revokeAuthorization('key_expired');
      else if (decision.ok) scheduleAuthorizationExpiry(current);
    }, Math.min(delay, 2 ** 31 - 1));
    authorizationExpiryTimer.unref?.();
  }

  /** An explicit refusal or expiry: clear the credential, purge, disconnect, and stay closed. */
  function revokeAuthorization(reason = 'main_server_refused', { key = null } = {}) {
    const message =
      reason === 'key_expired'
        ? 'the access key has expired'
        : 'the main server refused this access key';

    let revoked = null;
    try {
      revoked = auth.revoke({ code: reason, message, key });
    } catch {
      // The cleanup below still runs even if the account row cannot be rewritten.
    }
    if (revoked?.ignored === true) return { ok: false, ignored: true, reason: revoked.reason };
    loseAuthorization(reason, { purge: true });
    return { ok: true, reason };
  }

  /** Called by the one main-server boundary for any authenticated 401/403. Never logs a key. */
  function handleServerAuthorizationRefusal({ status = null, path = null, key = null } = {}) {
    log.problem('auth', { step: 'authorization-refused', status, path });
    revokeAuthorization('main_server_refused', { key });
  }

  /**
   * THE SYNCHRONOUS BOUNDARY GATE used by the extension WebSocket handshake, every extension
   * message, the extension HTTP lane and the extension gateway. It fails closed if the account
   * snapshot cannot be read.
   */
  function authorizationGate() {
    if (authorizationBlocked) return authorizationRefusal(authorizationLoss);

    let snapshot = null;
    try {
      snapshot = auth.authorization();
    } catch {
      loseAuthorization('auth_unavailable', { purge: true });
      return authorizationRefusal('auth_unavailable');
    }

    const decision = classifyAuthorization(snapshot);
    if (decision.ok) return { ok: true };

    if (decision.state === 'unconfirmed') {
      loseAuthorization(decision.reason ?? 'authorization_unconfirmed', { purge: false });
    } else {
      loseAuthorization(decision.reason ?? 'authorization_lost', { purge: true });
      if (snapshot?.state === 'signed_in') {
        setTimeout(() => {
          try {
            auth.revoke({
              code: decision.reason ?? 'authorization_lost',
              message: 'the current authorization is no longer usable'
            });
          } catch {
            // The gate stays closed.
          }
        }, 0).unref?.();
      }
    }

    return authorizationRefusal(decision.reason);
  }

  /** Restores payload use and the update socket after the main server confirms authorization. */
  function restoreAuthorization(snapshot) {
    // A purge that could not complete keeps the process closed even after a new sign-in: the
    // retained files must not become usable again. Retry once here; if it still fails, stay blocked.
    if (authorizationPurgeFailed) {
      let purged = false;
      try {
        purged = payloads.purge()?.ok === true;
      } catch (error) {
        log.problem('auth', { step: 'payload-purge-retry-failed', message: error?.message ?? String(error) });
      }
      if (!purged) {
        authorizationBlocked = true;
        authorizationConfirmed = false;
        authorizationLoss = 'purge_failed';
        return;
      }
      authorizationPurged = true;
      authorizationPurgeFailed = false;
    }

    authorizationBlocked = false;
    authorizationConfirmed = true;
    authorizationPurged = false;
    authorizationCleanupStarted = false;
    authorizationLoss = null;

    payloads.allow();
    scheduleAuthorizationExpiry(snapshot);

    try {
      updates.start();
    } catch {
      // A later valid settle can start it again.
    }
  }

  /** Classifies one settled account snapshot and applies the one cleanup policy. */
  function handleAuthorizationSettled(snapshot) {
    clearAuthorizationExpiry();
    const decision = classifyAuthorization(snapshot);

    if (decision.ok) {
      restoreAuthorization(snapshot);
      return;
    }

    if (decision.state === 'unconfirmed') {
      loseAuthorization(decision.reason ?? 'authorization_unconfirmed', { purge: false });
      return;
    }

    loseAuthorization(decision.reason ?? 'authorization_lost', { purge: true });

    // A signed-in record that is locally unusable (expired key, non-active status) must not keep
    // presenting as a usable credential. Revoke after this notification returns, never re-entrantly.
    if (snapshot?.state === 'signed_in') {
      setTimeout(() => {
        try {
          auth.revoke({
            code: decision.reason ?? 'authorization_lost',
            message:
              decision.reason === 'key_expired'
                ? 'the access key has expired'
                : 'the current authorization is no longer usable'
          });
        } catch {
          // The gate is already closed; this only tidies the account surface.
        }
      }, 0).unref?.();
    }
  }



  /**
   * THE VARIABLES a PROFILE command carries.
   *
   * ONE resolution, and it is the same one the panel's Variables page uses: the profile's own stored
   * values (`profile_data`, or `client_data` for the installation root) overlaid by THIS session's
   * overrides, validated against the active manifest — exactly the structure the payload already
   * reads, never a copy or a reshaped one.
   */
  function variablesForSession(sessionId) {
    const scope = dataScope.forSession(sessionId);
    if (scope.ok !== true) return scope;

    const snapshot = scope.controller.sessionSnapshot(sessionId);
    if (snapshot.ok !== true) {
      return { ok: false, error: snapshot.error ?? 'profile_required', message: snapshot.message ?? null };
    }

    const effective = snapshot.effective && typeof snapshot.effective === 'object' ? snapshot.effective : {};
    const validation = snapshot.effectiveValidation ?? { ok: true, errors: [] };
    if (validation.ok !== true) {
      // A payload is never handed values that contradict the manifest it will run: the PROFILE
      // command would otherwise deliver credentials the manifest itself refuses.
      return {
        ok: false,
        error: 'variables_invalid',
        message: 'this profile does not satisfy the active manifest, so no variables were sent',
        errors: validation.errors
      };
    }

    return {
      ok: true,
      variables: effective,
      source: scope.source ?? null,
      localProfileId: scope.localProfileId ?? null
    };
  }
  /** The restart/shutdown hook: stop the stream, close every session, close the database. */
  async function shutdown() {
    clearInterval(notificationSweep);
    clearAuthorizationExpiry();
    try {
      updates.stop();
    } catch {
      // Already stopped.
    }
    try {
      await sessions.stopAll({ reason: 'shutdown' });
    } catch {
      // Nothing open.
    }
    // Every browser this process launched is closed. The PROFILE DIRECTORIES are untouched, so the next
    // start of a session resumes the same browser.
    try {
      await browser.closeAll({ reason: 'shutdown' });
    } catch {
      // No browser open.
    }
    // A pending Google authorization holds a listening socket: it must not outlive this process.
    try {
      await gmail.close();
    } catch {
      // No listener open.
    }
    // The Google CONSOLE browser is closed with the process; its PROFILE stays, so the next start reuses
    // the sign-in. No stored credential and no audience membership is touched.
    try {
      await consoleBrowser.close({ reason: 'shutdown' });
    } catch {
      // No console browser open.
    }
    try {
      notificationObserver.close();
    } catch {
      // No subscriber.
    }
    // A queued Telegram delivery writes to the ledger; it is given a moment to settle so a shutdown
    // cannot close the database under it. The wait is bounded and a failure is never fatal.
    try {
      await Promise.race([telegram.idle(), new Promise((resolve) => setTimeout(resolve, 2000).unref?.())]);
    } catch {
      // A delivery that cannot settle is recorded (or abandoned) with the rest of this process.
    }
    db.close();
    return { ok: true };
  }

  /**
   * INITIAL FAIL-CLOSED STATE.
   *
   * A persisted `signed_in` record is not proof of current authorization; the process starts
   * blocked until the panel's `/api/auth/refresh` (or a sign-in) is accepted. If the persisted
   * record is already signed out/invalid, there is no authorization to wait for: purge now.
   */
  (() => {
    let snapshot = null;
    try {
      snapshot = auth.authorization();
    } catch {
      snapshot = null;
    }
    const decision = classifyAuthorization(snapshot);

    if (decision.state === 'lost') {
      loseAuthorization(decision.reason ?? 'authorization_lost', { purge: true });
      if (snapshot?.state === 'signed_in') {
        setTimeout(() => {
          try {
            auth.revoke({
              code: decision.reason ?? 'authorization_lost',
              message: 'the saved authorization is no longer usable'
            });
          } catch {
            // Already closed.
          }
        }, 0).unref?.();
      }
      return;
    }

    // A persisted valid record still needs a current main-server confirmation; retained payloads
    // are blocked (not deleted) until that confirmation arrives.
    loseAuthorization('authorization_unconfirmed', { purge: false });
  })();

  return {
    // ---- the modules, for the local API and for the tests ------------------------
    auth,
    payloads,
    authorizationGate,
    data,
    /** The one resolver a surface uses to ask "whose declared-variable values are these?". */
    dataScope,
    events,
    /**
     * THE ONE EVENT DISPATCHER, as a surface uses it.
     *
     * A cPanel button is not a command: it is the LOCAL HALF of the same `actions` event a payload sends,
     * so it goes through the same declaration, the same handler and the same answer
     * (`actions / ui / trigger`). Nothing is bypassed, and the session the trigger belongs to comes from
     * the caller's own trusted context — never from the event.
     */
    dispatch: (event, context) => dispatcher.dispatch(event, context),
    proxy,
    sessions,
    gmail,
    /** The mailbox service the panel and `IFY.mail.get()` both use. One implementation. */
    mail,
    profiles,

    /**
     * THE AGENCY'S GOOGLE APPLICATION (Account -> Agency).
     *
     * `oauth()` is the non-secret snapshot; `saveOauth()` also reports what the change did to the profiles
     * already connected, because a client-id change makes their stored tokens unusable and an operator
     * deserves the true consequence before reconnecting anything.
     */
    agency: {
      oauth: () => agencyOAuth(),
      saveOauth: (input = {}) => {
        const saved = saveAgencyOAuth(input);
        return saved.ok === true ? { ...saved, impact: agencyImpact(saved.changed) } : saved;
      },
      clearOauth: () => {
        const cleared = clearAgencyOAuth();
        return { ...cleared, impact: agencyImpact('removed') };
      },
      /** What the startup configuration migration did (never a credential). */
      migration: () => oauthMigration,

      /**
       * THE ONE-TIME SETUP (Account -> OAuth -> Configure OAuth) and the REPEATABLE AUDIENCE MANAGEMENT.
       *
       * `configure()` runs the four stages and returns the progress; `setup()` is the read the panel paints.
       * The audience methods read and write the consent screen's test-user list as a WHOLE, verifying each
       * change by reading it back. Both refuse, honestly, when there is no Google console session — the UI
       * shows the reason instead of inventing a result.
       */
      setup: () => oauthSetup.status(),
      configure: () => oauthSetup.configure(),
      resetSetup: () => oauthSetup.reset(),
      audience: () => audience.status(),
      listAudience: () => audience.list(),
      addAudience: (input = {}) => audience.add(input),
      removeAudience: (input = {}) => audience.remove(input),
      audienceActivity: () => ({ ok: true, activity: audience.activity() }),
      /** Empties the audience (used by the disconnect cleanup). */
      clearAudience: () => audience.removeAll(),

      /**
       * THE GOOGLE CONSOLE BROWSER SESSION (Account -> OAuth). `session()` is the non-secret state;
       * `connectGoogle()` launches the browser and leaves the operator to sign in; `verifyGoogle()`
       * re-checks; `disconnectGoogle({ clear })` closes it (and, with `clear`, forgets the sign-in). No
       * cookie, token or password is ever returned.
       */
      session: () => consoleSession.status(),
      connectGoogle: () => consoleSession.connect(),
      verifyGoogle: () => consoleSession.verify(),

      /**
       * DISCONNECTING THE GOOGLE ACCOUNT LEAVES NOTHING BEHIND.
       *
       * While the session is STILL authenticated the audience is EMPTIED (Google cannot be told to remove
       * test users once the account is gone), and every profile's Gmail authorization is revoked and
       * forgotten. The next connect therefore starts from a clean slate. Then the browser is closed — the
       * profile is KEPT, or removed when the operator asked for the full sign-out (`clear`).
       */
      disconnectGoogle: async (options = {}) => {
        const cleared = { audience: null, profiles: [] };

        if (consoleSession.isAuthenticated() === true) {
          try {
            cleared.audience = (await audience.removeAll()).ok === true;
          } catch {
            cleared.audience = false;
          }
        }

        for (const profile of profiles.list().profiles) {
          const found = gmail.forProfile(profile.id);
          if (found.ok !== true) continue;
          try {
            await found.controller.disconnect();
            cleared.profiles.push(profile.id);
          } catch {
            // A revocation that cannot be sent is still forgotten locally by `disconnect()`.
          }
        }

        return { ...(await consoleSession.disconnect(options)), cleared };
      }
    },
    updates,
    /**
     * THE LOCAL NOTIFICATION INBOX.
     *
     * `receive` is the update socket's write path: it stores a frame exactly once and
     * announces it only when the id is new. `subscribe` feeds the panel's SSE stream; the
     * read methods feed the page's initial, SILENT inbox render.
     */
    notifications: inbox,
    /**
     * THE TELEGRAM CHANNEL — configuration, the active manifest's events, the connection test and the
     * delivery ledger. It never reads the inbox and the inbox never reads it.
     */
    telegram,
    /**
     * THE TELEGRAM SETUP WIZARD — a separate service over the same configuration row. `status` is the
     * authoritative state a page resumes from; it never carries the token.
     */
    telegramOnboarding,
    api,
    store,

    /** The resolved main-server base and where it came from (never a credential). */
    mainServer: () => ({
      url: base(),
      source: describeMainUrl({ override: settings.mainUrlOverride() })
    }),

    /**
     * THE BROWSER LAYER, as a surface may read it.
     *
     * `browser` answers which session browsers are running (one persistent Chrome per session, each
     * with its own profile directory). It carries no payload, no credential, no cookie and no path.
     */
    browser,
    /** The browser manager's own snapshot (`running`, `online`, the profile root). */
    browsers: () => browser.status(),

    settings: {
      read: () => settings.publicSettings(),
      update: (input) => settings.update(input)
    },

    /**
     * THE VARIABLES a PROFILE command would carry for one session — exposed so the panel (and a
     * suite) can see exactly what the payload will receive, without sending a command.
     */
    variablesFor: (sessionId) => variablesForSession(sessionId),

    shutdown
  };
}
