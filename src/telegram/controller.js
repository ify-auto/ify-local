/**
 * TELEGRAM ALERTS — the configuration, the manifest-driven event selection, and the delivery path.
 *
 * WHAT THIS MODULE IS, IN ONE SENTENCE: the local server's OWN additional notification channel — it
 * watches the events THIS process accepts from the ACTIVE payload's manifest and sends a Telegram
 * message for the ones the operator selected.
 *
 * IT IS NOT A SECOND NOTIFICATION SYSTEM, AND IT DOES NOT LISTEN TO THE FIRST ONE.
 *
 *   in-app notifications  come from the MAIN SERVER over its update socket, are stored in the local
 *                         inbox and are rendered unchanged. Telegram never subscribes to them: a
 *                         notification is not an event, and forwarding every inbox entry to Telegram
 *                         is exactly what this module does not do.
 *   telegram alerts       come from events the LOCAL RUNTIME receives from the payload it is running
 *                         (`browser/bridge.js` -> the event dispatcher -> `noteEvent` here). The active
 *                         manifest is the only source of event names; the operator's saved selection
 *                         is the only filter; the local server's own instance is the only origin.
 *
 * WHY THAT MATTERS FOR ISOLATION: there is no route on this server that accepts an event from
 * anywhere else — no HTTP endpoint, no socket, no queue another process can write to. An event
 * reaches `noteEvent` only through a live session's content bridge, so an event belonging to another
 * local server instance cannot exist in this instance's process at all. The type is then checked
 * against the CURRENT manifest again, so a stale payload's event (a type a new manifest no longer
 * declares) is refused even if a document somehow emitted it.
 *
 * THE CONFIGURATION lives in ONE settings row (see `store.js`); the bot token is sealed at rest and is
 * never returned, logged or formatted into a message.
 *
 * DELIVERY NEVER TOUCHES THE AUTOMATION. `noteEvent` is called AFTER the dispatcher has produced its
 * answer, it is wrapped by the caller in a try/catch, and it returns immediately: the request is an
 * asynchronous, bounded, deduplicated side effect whose only record is the ledger
 * (`telegram_deliveries`). A Telegram outage therefore changes nothing about the event just processed.
 */

import { createHash } from 'node:crypto';

import { declaredEvents } from '../events.js';
import { telegramKeyFile } from '../paths.js';
import { TELEGRAM_TOKEN_CHARS, fingerprintOf, maskToken, normalizeToken, openToken, sealToken } from './token.js';
import { createUpdateGate } from './update-gate.js';
import { createTelegramBot } from './bot.js';
import * as defaultStore from './store.js';

/** The bounds this integration enforces. */
export const TELEGRAM_LIMITS = Object.freeze({
  /** A Bot API token is a key, not a document. */
  tokenChars: TELEGRAM_TOKEN_CHARS,
  /** A chat id: a numeric id (optionally negative, for a group) or `@channelname`. */
  chatChars: 128,
  /** How many delivery attempts one event gets (the first one included). */
  maxAttempts: 3,
  /** The pause before the second attempt; each further pause is multiplied by `retryFactor`. */
  retryBaseMs: 1000,
  retryFactor: 4,
  /** How many ledger rows one read returns. */
  history: 100
});

/** The token helpers are ONE implementation (`./token.js`); these names keep the controller's surface. */
export { fingerprintOf, maskToken, normalizeToken };

/** A chat id: a numeric id (groups are negative) or a public channel name. */
const CHAT_SHAPE = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,63})$/;

/** The one message the Test action sends. It names this product and nothing else. */
export const TELEGRAM_TEST_MESSAGE =
  'IFY ALERT\n\nThis is a test message from your IFY Local Server.\nIf you can read this, Telegram alerts are configured correctly.';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** A structured refusal — the same shape every module in this server answers with. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** The default pause between two delivery attempts. Unref'd, so it never holds the process open. */
const defaultSleep = (ms) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

/**
 * A chat id, as this client accepts one.
 *
 * A person pastes a numeric id (`-1001234567890` for a group) or a public `@name`. Anything with
 * whitespace, an address or a path is refused by name instead of being sent to Telegram and failing
 * there — the validation the "enable" action relies on.
 */
export function normalizeChatId(value) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!clean) return refusal('chat_id_required', 'A Telegram chat id is required.', { field: 'chatId' });
  if (clean.length > TELEGRAM_LIMITS.chatChars || !CHAT_SHAPE.test(clean)) {
    return refusal(
      'chat_id_invalid',
      'That chat id does not look right. A personal chat uses its numeric id (message the bot first); ' +
        'a channel or group may use @username when the bot is a member.',
      { field: 'chatId' }
    );
  }
  return { ok: true, value: clean };
}

/** One manifest declaration as the page and the message need it. */
function describeEvent(declaration) {
  const type = text(declaration?.type);
  if (!type) return null;
  const description = text(declaration?.description);
  return { type, description, label: description ?? type };
}

/** The event definitions of ONE manifest, in declaration order. */
export function eventsOf(manifest) {
  return declaredEvents(manifest)
    .map(describeEvent)
    .filter((entry) => entry !== null);
}

/**
 * THE CHATS A BOT HAS RECENTLY TALKED TO, as link candidates — metadata only.
 *
 * This is how a non-technical user connects without ever seeing a numeric id: they press Start in the
 * bot, and the id arrives here. `getUpdates` returns whole messages; this function reads the `chat`
 * of each one and DISCARDS everything else (no text, no sender details), so nothing from a message
 * body can reach a log, a ledger or the page.
 *
 * Deduplicated by chat id, most recently active first. A chat's display name is its title, or its
 * first/last name, or its username — the same words the user sees in Telegram.
 */
export function chatsOf(updates) {
  const byId = new Map();
  for (const update of Array.isArray(updates) ? updates : []) {
    const entry =
      update?.message ?? update?.edited_message ?? update?.channel_post ?? update?.my_chat_member ?? null;
    const chat = entry?.chat;
    if (!chat || chat.id === undefined || chat.id === null) continue;

    const id = String(chat.id);
    const fullName = [text(chat.first_name), text(chat.last_name)].filter(Boolean).join(' ');
    const name = text(chat.title) ?? text(fullName) ?? text(chat.username) ?? `Chat ${id}`;
    const date = Number(update?.date ?? entry?.date ?? 0) || 0;

    const previous = byId.get(id);
    if (!previous || date > previous.date) {
      byId.set(id, {
        id,
        type: text(chat.type) ?? 'unknown',
        title: text(name) ?? `Chat ${id}`,
        username: text(chat.username),
        date
      });
    }
  }

  return [...byId.values()]
    .sort((a, b) => b.date - a.date)
    .map((entry) => ({ id: entry.id, type: entry.type, title: entry.title, username: entry.username }));
}


/**
 * The reference an alert may state, or null.
 *
 * An allowlisted identity-like field, short, containing no whitespace and no `@` (so an address can
 * never be published). Anything else is simply absent.
 */
export function referenceOf(data) {
  if (!isPlainObject(data)) return null;
  const keys = ['applicantId', 'applicant', 'applicationId', 'application', 'reference', 'accountId'];
  for (const key of keys) {
    const value = data[key];
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const clean = String(value).trim();
    if (!clean || clean.length > 64 || /[\s@]/.test(clean)) continue;
    return clean;
  }
  return null;
}

/**
 * The stable identity of ONE event emission.
 *
 * The payload generates a fresh `EVNT-…` name for every emission, which is exactly what makes the
 * name a per-emission identity: the same frame delivered twice carries the same name, while two
 * separate emissions of the same type do not. Session and execution are included so two sessions
 * emitting the same name (they cannot, but a forged frame could claim it) never collapse into one
 * message. When a name is absent, the event's own data is the identity.
 */
export function telegramEventIdentity(event = {}, context = {}) {
  const sessionId = text(event.sessionId) ?? text(context.sessionId) ?? '';
  const executionId = text(event.executionId) ?? text(context.executionId) ?? '';
  const type = text(event.type) ?? '';
  const name = text(event.name) ?? '';
  const data = name ? '' : JSON.stringify(event.data ?? {});
  return createHash('sha256')
    .update(`ify-telegram:${sessionId}|${executionId}|${type}|${name}|${data}`, 'utf8')
    .digest('hex')
    .slice(0, 40);
}

/**
 * THE MESSAGE, composed from facts that are safe to disclose.
 *
 * It contains IFY branding, the manifest event's name, its description when the manifest declares
 * one, the event's timestamp, and the session and applicant/account references when they are
 * available. It contains NO token, password, cookie, address or event data: the only things read
 * from the event are its declared type, its timestamp, its session id and one allowlisted reference.
 */
export function formatTelegramAlert({ declaration, event = {}, context = {} } = {}) {
  const type = text(declaration?.type) ?? text(event.type) ?? 'event';
  const description = text(declaration?.description);
  const at = text(event.at) ?? text(context.at) ?? new Date().toISOString();
  const sessionId = text(event.sessionId) ?? text(context.sessionId);
  const reference = referenceOf(event.data);

  const lines = ['IFY ALERT', ''];
  lines.push(`Event: ${type}`);
  if (description) lines.push(`Description: ${description}`);
  lines.push(`Time: ${at}`);
  if (sessionId) lines.push(`Session: ${sessionId}`);
  if (reference) lines.push(`Reference: ${reference}`);
  lines.push('', 'Source: IFY Local Server');
  return lines.join('\n');
}


/**
 * The Telegram controller.
 *
 * @param {object} options
 * @param {object} options.payloads - the payload pipeline (`active()`), the source of manifest events.
 * @param {object} [options.bot] - the Bot API client (tests inject one; production omits it).
 * @param {() => Date} [options.now]
 * @param {(ms: number) => Promise<void>} [options.sleep] - the retry pause (tests make it immediate).
 * @param {object} [options.store] - the persistence module.
 * @param {string} [options.file] - the key file that seals the token.
 * @param {object} [options.log]
 */
export function createTelegramController({
  payloads,
  bot = null,
  now = () => new Date(),
  sleep = defaultSleep,
  store = defaultStore,
  file = telegramKeyFile,
  /** The ONE getUpdates gate this process shares with onboarding (see `./update-gate.js`). */
  gate = createUpdateGate(),
  /**
   * `(sessionId) => boolean` — WHICH SESSIONS THIS LOCAL SERVER OWNS.
   *
   * The origin gate. An event may only alert when the session that emitted it is one of THIS process's own sessions
   * (live, or a row it recorded). Without this verifier the controller cannot prove ownership, so it relies on the
   * caller's trusted context — which is only ever the content bridge, whose `sessionId` is closure-bound to the
   * session it serves.
   */
  localSession = null,
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (!payloads || typeof payloads.active !== 'function') {
    throw new Error('the telegram controller needs the payload pipeline');
  }

  const api = bot ?? createTelegramBot();
  const iso = () => now().toISOString();

  /** The deliveries this process has in flight, so a shutdown or a test can wait for them. */
  const inFlight = new Set();

  /**
   * THE DIAGNOSTIC RING — why each event was, or was not, delivered.
   *
   * A bounded, in-memory list (the ledger is the durable record of QUEUED deliveries; this is the trail of the
   * decisions that never reached it). It names the event's type, the session that emitted it and a stable step code —
   * never a message body, a token, a chat id or an applicant's details.
   */
  const DIAGNOSTIC_LIMIT = 300;
  const trail = [];
  function diagnose(step, detail = {}, { log: logIt = null } = {}) {
    const entry = {
      step: String(step ?? 'unknown').slice(0, 40),
      at: iso(),
      type: text(detail.type),
      sessionId: text(detail.sessionId),
      id: text(detail.id),
      code: text(detail.code),
      reason: text(detail.reason)
    };
    trail.push(entry);
    if (trail.length > DIAGNOSTIC_LIMIT) trail.shift();

    /**
     * WHAT IS LOGGED. A payload reports `progress` many times per run and Telegram is not subscribed to it by
     * default, so recording "received, then not selected" for every step at INFO would bury the one line an operator
     * needs. Skips are kept in the TRAIL (that is what `diagnostics()` is for); the log carries the decisions that
     * actually matter for delivery — a refusal, a queued message, a confirmation, a failure.
     */
    const shouldLog =
      logIt ??
      (entry.step === 'rejected' ||
        entry.step === 'queued' ||
        entry.step === 'delivered' ||
        entry.step === 'delivery-failed');
    if (shouldLog) {
      const payloadLog = {
        step: entry.step,
        type: entry.type,
        sessionId: entry.sessionId,
        id: entry.id,
        code: entry.code
      };
      if (entry.step === 'delivery-failed' || entry.step === 'rejected') log.warn?.('telegram', payloadLog);
      else log.info?.('telegram', payloadLog);
    }
    return entry;
  }

  const listOf = (value) =>
    Array.isArray(value) ? [...new Set(value.map((entry) => text(entry)).filter(Boolean))] : [];

  /**
   * THE AVAILABLE EVENTS — read from the ACTIVE manifest, every time.
   *
   * Nothing is cached and nothing is hardcoded: the manifest the runtime is about to execute is the
   * only list. A payload that is not ready answers a refusal, so a status read never shows the events
   * of a payload that can no longer run.
   */
  function availability() {
    let active = null;
    try {
      active = payloads.active();
    } catch (error) {
      log.warn?.('telegram', { step: 'payload-unavailable', message: error?.message ?? null });
      active = null;
    }
    if (active?.ok !== true) {
      return {
        ok: false,
        events: [],
        reason: active?.error ?? 'payload_unavailable',
        message: active?.message ?? 'the active payload is not available'
      };
    }
    return { ok: true, events: eventsOf(active.record?.manifest ?? null), reason: null };
  }

  /** The stored configuration resolved into the facts a caller may see. */
  function configuredState(record) {
    const token = openToken(record, file);
    const chat = text(record?.chatId);
    const chatId = chat && chat.length <= TELEGRAM_LIMITS.chatChars && CHAT_SHAPE.test(chat) ? chat : null;
    return {
      token,
      tokenStored: typeof record?.tokenCipher === 'string' && record.tokenCipher.length > 0,
      tokenReadable: token !== null,
      chatId,
      chatLabel: text(record?.chatLabel),
      chatType: text(record?.chatType),
      chatUserId: text(record?.chatUserId),
      chatLinkedAt: text(record?.chatLinkedAt),
      botId: text(record?.botId),
      botName: text(record?.botName),
      botUsername: text(record?.botUsername),
      configured: token !== null && chatId !== null
    };
  }

  /** A connection-test result as the page may see it (no token, no chat, no internals). */
  function safeTest(value) {
    if (!isPlainObject(value)) return null;
    return {
      ok: value.ok === true,
      code: text(value.code),
      message: text(value.message),
      at: text(value.at)
    };
  }

  /**
   * THE PUBLIC CONFIGURATION — the one document the frontend reads.
   *
   * It carries NO token: the masked hint is derived from the sealed value at read time and is the only
   * trace of it that leaves this process. Selections are reported already synchronized with the active
   * manifest, and the stale ones are removed from the stored row on the same pass, so the list a page
   * shows can never describe an event the active payload does not declare.
   */
  function status() {
    const record = store.readRecord();
    const available = availability();

    const stored = listOf(record?.events);
    const known = new Set(available.events.map((entry) => entry.type));
    // A PAYLOAD THAT IS NOT READY PROVES NOTHING ABOUT ITS EVENTS, so the stored selection is left
    // exactly as it is; only a ready manifest can retire an identifier.
    const retiredBefore = listOf(record?.retired);
    const retired = available.ok === true ? [...new Set([...retiredBefore, ...stored.filter((type) => !known.has(type))])] : retiredBefore;
    const restored = available.ok === true ? retired.filter((type) => known.has(type)) : [];
    const selected = available.ok === true ? [...new Set([...stored.filter((type) => known.has(type)), ...restored])] : stored;
    const dropped = available.ok === true ? stored.filter((type) => !known.has(type)) : [];

    let current = record;
    if (record && (dropped.length > 0 || restored.length > 0)) {
      current = store.writeRecord({
        ...record,
        events: selected,
        retired: retired.filter((type) => !known.has(type)),
        updatedAt: iso(),
        syncedAt: iso()
      });
    }

    const state = configuredState(current);
    const problem = !state.tokenStored
      ? 'not_configured'
      : !state.tokenReadable
        ? 'token_unreadable'
        : !state.chatId
          ? 'chat_not_linked'
          : null;

    return {
      configured: state.configured,
      enabled: current?.enabled === true,
      chatId: state.chatId,
      chatLinked: state.chatId !== null,
      chatLabel: state.chatLabel,
      chatType: state.chatType,
      chatUserId: state.chatUserId,
      chatLinkedAt: state.chatLinkedAt,
      botId: state.botId,
      botName: state.botName,
      botUsername: state.botUsername,
      tokenStored: state.tokenStored,
      tokenReadable: state.tokenReadable,
      tokenMasked: state.tokenReadable ? maskToken(state.token) : null,
      problem,
      updatedAt: text(current?.updatedAt),
      syncedAt: text(current?.syncedAt),
      lastTest: safeTest(current?.lastTest),
      events: available.events.map((entry) => ({ ...entry, selected: selected.includes(entry.type) })),
      availableCount: available.events.length,
      selectedCount: selected.length,
      eventsAvailable: available.ok === true,
      eventsReason: available.ok === true ? null : available.reason
    };
  }


  /**
   * SYNCHRONIZES the stored selection with the active manifest.
   *
   * Called when an update is applied and at the start of every configuration read: selections for events that still
   * exist are preserved, selections for events the manifest no longer declares are moved to `retired` — NOT thrown
   * away — and newly declared events become available unselected (this method never enables one).
   *
   * WHY RETIRED RATHER THAN DROPPED. A manifest update is a new version of the same payload, and an event may be
   * absent from one version's declaration and present again in the next (a rename back, a temporarily disabled
   * declaration, a rollback). Dropping the operator's choice on the first such frame silently unsubscribed them, and
   * the next booking produced no alert — with nothing on screen saying why. Retiring keeps the choice for when the
   * identifier is declared again, while never showing a selection the active payload cannot emit.
   *
   * A payload that is not ready is left alone — "unknown" is not "removed".
   */
  function sync() {
    const record = store.readRecord();
    if (!record) return { ok: true, changed: false, dropped: [] };

    const available = availability();
    if (available.ok !== true) return { ok: true, changed: false, available: false, dropped: [] };

    const stored = listOf(record.events);
    const known = new Set(available.events.map((entry) => entry.type));
    const selected = stored.filter((type) => known.has(type));
    const dropped = stored.filter((type) => !known.has(type));
    const retiredBefore = listOf(record.retired);
    const retired = [...new Set([...retiredBefore, ...dropped])];
    const restored = retired.filter((type) => known.has(type));

    if (dropped.length === 0 && restored.length === 0) {
      return { ok: true, changed: false, available: true, dropped: [] };
    }

    store.writeRecord({
      ...record,
      events: [...new Set([...selected, ...restored])],
      retired: retired.filter((type) => !known.has(type)),
      updatedAt: iso(),
      syncedAt: iso()
    });
    if (dropped.length > 0) log.info?.('telegram', { step: 'selection-synchronized', dropped: dropped.length });
    if (restored.length > 0) log.info?.('telegram', { step: 'selection-restored', restored: restored.length });
    return { ok: true, changed: true, available: true, dropped, restored };
  }

  /**
   * SAVES the bot token and chat id (the page's Save / Update).
   *
   * A blank token PRESERVES the stored one — the page never receives it back, so an update that only
   * changes the chat id must not require retyping it. A supplied token is validated, sealed, and
   * fingerprinted; the token itself is never echoed in the answer. Both must be present and readable
   * before the configuration is reported as `configured` (and therefore before it can be enabled).
   */
  function save(input = {}) {
    const { botToken, chatId } = isPlainObject(input) ? input : {};
    const record = store.readRecord() ?? {};
    const next = {
      ...record,
      events: listOf(record.events),
      /** A retired choice is carried forward, so a later manifest can restore it (see `sync`). */
      retired: listOf(record.retired),
      enabled: record.enabled === true
    };

    if (Object.prototype.hasOwnProperty.call(input ?? {}, 'chatId')) {
      const clean = normalizeChatId(chatId);
      if (clean.ok !== true) return clean;
      next.chatId = clean.value;
    } else if (text(record.chatId)) {
      next.chatId = text(record.chatId);
    }

    const supplied = typeof botToken === 'string' ? botToken.trim() : '';
    const chatSupplied = Object.prototype.hasOwnProperty.call(input ?? {}, 'chatId');
    let tokenChanged = false;
    let sameBot = true;
    if (supplied) {
      const clean = normalizeToken(supplied);
      if (clean.ok !== true) return clean;
      try {
        next.tokenCipher = sealToken(clean.value, file);
      } catch {
        return refusal('token_unreadable', 'The bot token could not be stored securely on this machine.');
      }
      next.tokenFingerprint = fingerprintOf(clean.value);
      tokenChanged = true;
      // Only an EXISTING token can be "the same bot"; a first save is not a replacement.
      sameBot = Boolean(record.tokenFingerprint) && next.tokenFingerprint === record.tokenFingerprint;
    } else if (typeof record.tokenCipher === 'string' && record.tokenCipher) {
      next.tokenCipher = record.tokenCipher;
    }

    /**
     * A DIFFERENT BOT CANNOT ADDRESS THE OLD CHAT. Replacing the token forgets the linked chat (and
     * the bot's own name), so the next Connect finds the chat of the bot that is actually configured
     * instead of sending to a chat the new bot may never have seen. A chat supplied IN THE SAME save
     * is the caller's own choice and is kept.
     */
    const replacedBot = tokenChanged && !sameBot && Boolean(record.tokenFingerprint);
    if (replacedBot && !chatSupplied) {
      delete next.chatId;
      delete next.chatLabel;
      delete next.chatType;
      delete next.chatLinkedAt;
      delete next.chatUserId;
      delete next.botId;
      delete next.botName;
      delete next.botUsername;
      // A NEW BOT IS A NEW SETUP. An onboarding record that described the previous bot must not make
      // the page claim this one is branded and connected.
      delete next.onboarding;
      next.lastTest = null;
    }

    if (typeof next.tokenCipher !== 'string' || !next.tokenCipher) {
      return refusal('token_required', 'A Telegram bot token is required.', { field: 'botToken' });
    }
    if (openToken(next, file) === null) {
      return refusal('token_unreadable', 'The stored bot token can no longer be read on this machine.');
    }

    // A changed destination or token makes the previous connection test describe something else.
    const destinationChanged =
      replacedBot || (text(next.chatId) ?? null) !== (text(record.chatId) ?? null);
    if (destinationChanged) next.lastTest = null;
    else next.lastTest = safeTest(record.lastTest);
    next.updatedAt = iso();
    next.syncedAt = iso();
    store.writeRecord(next);

    return { ok: true, changed: destinationChanged, tokenChanged, telegram: status() };
  }

  /**
   * ENABLES or DISABLES Telegram delivery.
   *
   * Enabling is REFUSED unless the configuration is usable right now: a token that is stored, readable
   * and valid-shaped plus a valid chat id. That is what stops a client from claiming it will notify
   * when it holds nothing it could send with.
   */
  function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') {
      return refusal('invalid_enabled', 'The Telegram notification setting is true or false.');
    }

    const record = store.readRecord();
    if (enabled === true) {
      const state = configuredState(record);
      if (!state.tokenStored) {
        return refusal('not_configured', 'Save a bot token and a chat id before enabling Telegram alerts.');
      }
      if (!state.tokenReadable) {
        return refusal('token_unreadable', 'The stored bot token can no longer be read on this machine.');
      }
      if (!state.chatId) {
        return refusal('chat_not_linked', 'Connect a Telegram chat before enabling Telegram alerts.');
      }
    }

    const next = {
      ...(record ?? {}),
      events: listOf(record?.events),
      enabled
    };
    next.updatedAt = iso();
    store.writeRecord(next);
    return { ok: true, telegram: status() };
  }


  /**
   * SAVES the event selection.
   *
   * Every named type must be declared by the ACTIVE manifest: an unknown or stale identifier is
   * refused by name rather than stored, because a selection that names an event nobody can emit is a
   * promise the client would never keep.
   */
  function selectEvents(types) {
    if (!Array.isArray(types)) {
      return refusal('invalid_events', 'The event selection is an array of event types.');
    }

    const available = availability();
    if (available.ok !== true) {
      return refusal('payload_unavailable', 'The active payload is not available, so its events cannot be selected.');
    }

    const known = new Set(available.events.map((entry) => entry.type));
    const wanted = listOf(types);
    const unknown = wanted.filter((type) => !known.has(type));
    if (unknown.length > 0) {
      return refusal(
        'unknown_event',
        `"${unknown[0]}" is not an event of the active payload.`,
        { type: unknown[0] }
      );
    }

    const record = store.readRecord() ?? {};
    const next = { ...record, events: wanted };
    // AN EXPLICIT CHOICE ENDS A RETIREMENT: the operator just selected an event the active manifest declares.
    next.retired = listOf(record.retired).filter((type) => !wanted.includes(type));
    next.updatedAt = iso();
    next.syncedAt = iso();
    store.writeRecord(next);
    return { ok: true, telegram: status() };
  }

  /**
   * FINDS AND LINKS THE CHAT — the whole "no numeric id" flow.
   *
   * A person saves the bot token once, opens the bot in Telegram and presses Start. This call asks
   * Telegram which chats recently talked to the bot, keeps the most recent one (or the one the page
   * chose by name from `candidates`), and stores its numeric id and display name. Nothing about the
   * message is kept: only the chat.
   *
   * It also calls `getMe` first, because it turns "open your bot" into "open @ify_bot" for someone who
   * does not know a bot has a username.
   */
  async function discoverChat({ chatId } = {}) {
    const record = store.readRecord();
    const state = configuredState(record);
    if (!state.tokenStored) {
      return refusal('telegram_configuration', 'Save the bot token first.');
    }
    if (!state.tokenReadable) {
      return refusal('token_unreadable', 'The stored bot token can no longer be read on this machine.');
    }

    const me = await api.getMe(state.token);
    if (me.ok !== true) {
      return {
        ok: false,
        error: me.error ?? 'telegram_authentication',
        message: me.message ?? 'Telegram did not recognise this bot token.'
      };
    }
    const botUsername = text(me.result?.username) ?? state.botUsername ?? null;

    const updates = await gate.run('chat-discovery', () => api.getUpdates(state.token, { limit: 50 }));
    if (updates.ok !== true) {
      return {
        ok: false,
        error: updates.error === 'telegram_busy' ? 'telegram_busy' : (updates.error ?? 'telegram_network'),
        message:
          updates.message ??
          (updates.error === 'telegram_busy'
            ? 'Another Telegram check is already running. Wait for it to finish, then try again.'
            : 'Telegram could not be read.')
      };
    }
    if (updates.value.ok !== true) {
      return {
        ok: false,
        error: updates.value.error ?? 'telegram_network',
        message: updates.value.message ?? 'Telegram could not be read.'
      };
    }

    const candidates = chatsOf(updates.value.result);
    const at = iso();

    if (candidates.length === 0) {
      const name = botUsername ? `@${botUsername}` : 'your bot';
      store.writeRecord({ ...record, botUsername, updatedAt: at });
      return {
        ok: false,
        error: 'telegram_no_chat',
        botUsername,
        message: `No chat has opened ${name} yet. Open Telegram, find ${name}, press Start (or send any message), then click Check again.`
      };
    }

    const chosen = chatId
      ? candidates.find((entry) => entry.id === String(chatId).trim())
      : candidates[0];
    if (!chosen) {
      return {
        ok: false,
        error: 'telegram_chat_not_found',
        botUsername,
        message: 'That chat has not messaged this bot yet. Open it in Telegram and press Start first.'
      };
    }

    // Re-linking the SAME chat keeps its last connection test: nothing about the destination changed.
    const sameChat = text(record.chatId) === chosen.id;
    store.writeRecord({
      ...record,
      botUsername,
      chatId: chosen.id,
      chatLabel: chosen.title,
      chatType: chosen.type,
      chatLinkedAt: at,
      lastTest: sameChat ? safeTest(record.lastTest) : null,
      updatedAt: at,
      syncedAt: record.syncedAt ?? at
    });

    return {
      ok: true,
      linked: true,
      chat: { id: chosen.id, type: chosen.type, title: chosen.title, username: chosen.username },
      candidates,
      botUsername,
      telegram: status()
    };
  }

  /**
   * TESTS THE CONNECTION — a real message to the configured chat.
   *
   * The answer is Telegram's own: success only when `sendMessage` confirmed the delivery (an
   * answer marked `ok` that carries the id of the stored message). A configuration problem, an
   * authentication problem and a delivery problem are reported as different codes, and the result is
   * recorded so the page can still show it after a reload.
   */
  async function test() {
    const record = store.readRecord();
    const state = configuredState(record);

    const failedTest = (code, message) => {
      const at = iso();
      if (record) store.writeRecord({ ...record, lastTest: { ok: false, code, message, at }, updatedAt: at });
      return { ok: false, error: code, message, lastTest: { ok: false, code, message, at } };
    };

    if (!state.tokenStored) {
      return failedTest('telegram_configuration', 'Save a bot token and a chat id before testing the connection.');
    }
    if (!state.tokenReadable) {
      return failedTest('token_unreadable', 'The stored bot token can no longer be read on this machine.');
    }
    if (!state.chatId) {
      return failedTest('chat_not_linked', 'Connect a Telegram chat before testing the connection.');
    }

    const answer = await api.sendMessage(state.token, state.chatId, TELEGRAM_TEST_MESSAGE);
    const confirmed = answer.ok === true && Number(answer.result?.message_id) > 0;
    const at = iso();

    if (confirmed) {
      const result = {
        ok: true,
        code: 'telegram_delivered',
        message: 'Telegram confirmed delivery of the test message.',
        at
      };
      store.writeRecord({ ...record, lastTest: result, updatedAt: at });
      return { ...result, lastTest: result };
    }

    const code = answer.error ?? 'telegram_delivery';
    const message =
      answer.ok === true
        ? 'Telegram accepted the request but did not confirm that the message was stored.'
        : (answer.message ?? 'Telegram did not accept the test message.');
    return failedTest(code, message);
  }

  /**
   * REFRESHES THE BOT'S OWN IDENTITY from `getMe` (the management page's "Refresh information").
   *
   * It changes nothing about delivery and never returns the token: it exists so a page that was open
   * while the bot's name or username changed can show the truth without asking for the token again.
   */
  async function refreshBot() {
    const record = store.readRecord();
    const state = configuredState(record);
    if (!state.tokenStored) {
      return refusal('telegram_configuration', 'Connect a Telegram bot first.');
    }
    if (!state.tokenReadable) {
      return refusal('token_unreadable', 'The stored bot token can no longer be read on this machine.');
    }

    const me = await api.getMe(state.token);
    if (me.ok !== true) {
      return {
        ok: false,
        error: me.error ?? 'telegram_authentication',
        message: me.message ?? 'Telegram did not recognise this bot token.'
      };
    }

    const id = me.result?.id === undefined || me.result?.id === null ? null : String(me.result.id);
    const bot = {
      id,
      username: text(me.result?.username),
      name: text(me.result?.first_name) ?? text(me.result?.name)
    };
    const at = iso();
    store.writeRecord({
      ...record,
      ...(bot.id ? { botId: bot.id } : {}),
      ...(bot.username ? { botUsername: bot.username } : {}),
      ...(bot.name ? { botName: bot.name } : {}),
      updatedAt: at
    });

    return { ok: true, bot, telegram: status() };
  }

  /**
   * DISCONNECTS THE BOT — the one destructive action of this channel.
   *
   * The sealed token, the fingerprint, the chat, the bot identity, the last test and the onboarding
   * record are REMOVED from the settings row, and delivery is disabled before anything else. The event
   * selection is deliberately kept: it describes which events the operator wants, not which bot
   * receives them, so a later setup does not have to choose them again.
   *
   * The key file is left in place. It seals nothing once the ciphertext is gone, and deleting it
   * would be a second, unrelated operation with its own consequences.
   */
  function disconnect() {
    const record = store.readRecord();
    if (!record) return { ok: true, disconnected: true, telegram: status() };

    store.writeRecord({
      events: listOf(record.events),
      enabled: false,
      syncedAt: record.syncedAt ?? iso(),
      updatedAt: iso()
    });
    log.info?.('telegram', { step: 'disconnected' });
    return { ok: true, disconnected: true, telegram: status() };
  }


  /** Writes one delivery's outcome, never letting a closed database escape into the queue. */
  function settle(id, value) {
    try {
      store.settleDelivery(id, value);
    } catch (error) {
      log.problem?.('telegram', { step: 'settle-failed', message: error?.message ?? null });
    }
  }

  /**
   * ONE DELIVERY, with a bounded retry.
   *
   * Only a failure the Bot API client classified as TRANSIENT is retried, at most `maxAttempts`
   * times, with a growing pause. A bad token or a wrong chat id is permanent and is recorded as a
   * failure immediately — the loop a local server must not run. Every outcome is written to the
   * ledger; nothing here can throw into the caller.
   */
  async function deliver(id, token, chatId, message, attemptNo, shape = {}) {
    let answer = null;
    try {
      answer = await api.sendMessage(token, chatId, message);
    } catch (error) {
      answer = {
        ok: false,
        error: 'telegram_network',
        retryable: true,
        status: 0,
        message: 'Telegram could not be reached.'
      };
      log.problem?.('telegram', { step: 'send-failed', message: error?.message ?? null });
    }

    const confirmed = answer?.ok === true && Number(answer.result?.message_id) > 0;
    if (confirmed) {
      settle(id, { status: 'sent', attempts: attemptNo, error: null });
      diagnose('delivered', { ...shape, id });
      return { ok: true, attempts: attemptNo };
    }

    const transient = answer?.retryable === true && answer?.ok !== true;
    if (transient && attemptNo < TELEGRAM_LIMITS.maxAttempts) {
      const pause = TELEGRAM_LIMITS.retryBaseMs * TELEGRAM_LIMITS.retryFactor ** (attemptNo - 1);
      await sleep(pause);
      return deliver(id, token, chatId, message, attemptNo + 1, shape);
    }

    const code = answer?.ok === true ? 'telegram_delivery' : (text(answer?.error) ?? 'telegram_delivery');
    settle(id, { status: 'failed', attempts: attemptNo, error: code });
    diagnose('delivery-failed', { ...shape, id, code });
    log.warn?.('telegram', { step: 'delivery-failed', id, code, attempts: attemptNo });
    return { ok: false, attempts: attemptNo, error: code };
  }

  /** Starts one delivery in the background, and tracks it so a test or a shutdown can wait. */
  function queueDelivery(id, token, chatId, message, shape = {}) {
    const task = deliver(id, token, chatId, message, 1, shape)
      .catch((error) => {
        log.problem?.('telegram', { step: 'delivery-crashed', message: error?.message ?? null });
        settle(id, { status: 'failed', attempts: 1, error: 'telegram_delivery' });
        return { ok: false };
      })
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
    return task;
  }

  /**
   * ONE EVENT RECEIVED BY THIS LOCAL SERVER — the whole delivery decision, decided HERE.
   *
   * The gates, in order, and every one of them can only say no:
   *
   *   0. ORIGIN — the event came from a session THIS local server executes, and not from the remote main server.
   *      The caller's context carries `origin: 'local-session'` (set by the content bridge itself, never by the
   *      payload); a `remote`/`main-server` origin is refused, and a stated local origin is verified against the
   *      sessions this process owns. An event that cannot prove local ownership never alerts, whatever its name.
   *   1. a configuration exists and delivery is ENABLED;
   *   2. its token is readable and its chat id usable;
   *   3. the event names a type;
   *   4. the ACTIVE manifest declares that type (a stale event from an older payload never passes);
   *   5. the operator SELECTED that type;
   *   6. the event was not already claimed (the duplicate guard);
   *   7. a message can be composed.
   *
   * Every decision is recorded in the diagnostic trail, so "why was no message sent?" has one answer per event. It
   * returns immediately; the request itself is queued. It never throws: the caller is the content bridge, and an
   * alert must not be able to change an automation's outcome.
   */
  function noteEvent(event = {}, context = {}) {
    try {
      const type = text(event.type);
      const sessionId = text(event.sessionId) ?? text(context.sessionId);
      const origin = text(context.origin);

      diagnose('received', { type, sessionId });

      /**
       * THE ORIGIN GATE. An event the remote main server generated (a notification, a forwarded frame, anything a
       * `remote` source claims) is never an alert for this machine's operator. When the caller says the event came
       * from a local session, the session id must be one this server owns.
       */
      if (origin === 'remote' || origin === 'main-server') {
        diagnose('rejected', { type, sessionId, code: 'remote_origin' });
        return { ok: true, skipped: 'remote_origin' };
      }
      if (origin === 'local-session' && typeof localSession === 'function') {
        if (!sessionId || localSession(sessionId) !== true) {
          diagnose('rejected', { type, sessionId, code: 'not_local' });
          return { ok: true, skipped: 'not_local' };
        }
      }

      const record = store.readRecord();
      if (!record || record.enabled !== true) {
        diagnose('skipped', { type, sessionId, code: 'disabled' });
        return { ok: true, skipped: 'disabled' };
      }

      const state = configuredState(record);
      if (!state.token || !state.chatId) {
        diagnose('skipped', { type, sessionId, code: 'unconfigured' });
        return { ok: true, skipped: 'unconfigured' };
      }

      if (!type) {
        diagnose('skipped', { sessionId, code: 'no_type' });
        return { ok: true, skipped: 'no_type' };
      }

      const available = availability();
      if (available.ok !== true) {
        diagnose('skipped', { type, sessionId, code: 'no_payload' });
        return { ok: true, skipped: 'no_payload' };
      }

      const declaration = available.events.find((entry) => entry.type === type);
      if (!declaration) {
        diagnose('skipped', { type, sessionId, code: 'undeclared' });
        return { ok: true, skipped: 'undeclared' };
      }

      // SELECTION IS READ HERE, after the type was checked against the current manifest.
      const selected = new Set(listOf(record.events));
      if (!selected.has(type)) {
        diagnose('skipped', { type, sessionId, code: 'not_selected' });
        return { ok: true, skipped: 'not_selected' };
      }

      // COMPOSE BEFORE CLAIMING: a message that cannot be built must not leave a 'pending' row.
      const message = formatTelegramAlert({ declaration, event, context });

      const id = telegramEventIdentity(event, context);
      const claimed = store.claimDelivery({
        id,
        type,
        eventName: text(event.name),
        sessionId,
        executionId: text(event.executionId) ?? text(context.executionId),
        at: text(event.at) ?? text(context.at) ?? iso()
      });
      if (claimed.claimed !== true) {
        diagnose('skipped', { type, sessionId, id, code: 'duplicate' });
        return { ok: true, skipped: 'duplicate', id };
      }

      queueDelivery(id, state.token, state.chatId, message, { type, sessionId });
      diagnose('queued', { type, sessionId, id });
      return { ok: true, queued: true, id, type };
    } catch (error) {
      log.problem?.('telegram', { step: 'note-failed', message: error?.message ?? null });
      return { ok: false, error: 'telegram_failed', message: 'the Telegram alert could not be prepared' };
    }
  }

  /** The recent deliveries (a diagnostic list; no message text, no chat id, no token). */
  function deliveries({ limit = TELEGRAM_LIMITS.history } = {}) {
    return store.listDeliveries({ limit });
  }

  /**
   * THE DIAGNOSTIC TRAIL — why each event was (or was not) delivered, newest last.
   *
   * Every step is one of the named decisions this module makes: `received`, `rejected` (with `remote_origin` /
   * `not_local`), `skipped` (with `disabled`, `unconfigured`, `no_type`, `no_payload`, `undeclared`, `not_selected`,
   * `duplicate`), `queued`, `delivered`, `delivery-failed`. It carries the event's type, the originating session and a
   * code — never a message, a token, a chat id or any applicant detail.
   */
  function diagnostics({ limit = 50 } = {}) {
    const wanted = Number.isInteger(limit) && limit > 0 ? Math.min(limit, DIAGNOSTIC_LIMIT) : 50;
    return trail.slice(-wanted).map((entry) => ({ ...entry }));
  }

  /** Resolves once every queued delivery has settled. Used by a shutdown and by the tests. */
  async function idle() {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    return { ok: true, pending: inFlight.size };
  }

  return {
    /** The configuration as the page reads it. */
    status,
    /** The events of the active manifest, as declarations. */
    availableEvents: () => availability(),
    save,
    setEnabled,
    selectEvents,
    discoverChat,
    test,
    refreshBot,
    disconnect,
    noteEvent,
    sync,
    deliveries,
    /** The decision trail (why an alert was or was not sent). Never a message body, token or chat id. */
    diagnostics,
    idle,
    /** The shared `getUpdates` gate, so onboarding and delivery cannot poll at the same time. */
    updateGate: gate,
    /** The ledger's row count (diagnostics). */
    deliveryCount: () => store.countDeliveries()
  };
}

