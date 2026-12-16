/**
 * FIRST-TIME TELEGRAM SETUP — the guided flow behind Notifications → Telegram.
 *
 * The user creates a bot in BotFather and pastes its token; this service proves the token with
 * `getMe`, seals it, applies the IFY brand, waits for a private `/start`, captures that chat's id and
 * sends one real message before declaring the channel connected.
 *
 * It is separate from delivery on purpose: `controller.js` decides whether an event becomes a
 * message; this module only prepares a configuration it can use. The state lives in the same
 * `settings.telegram` row under `onboarding`, and it holds NO token — only its masked hint is read
 * back. That is what lets a page refresh resume the wizard without the browser holding a credential.
 */

import { randomInt } from 'node:crypto';

import { telegramBrandLogoFile } from '../paths.js';
import {
  BRANDING_STEPS,
  BRANDING_WRITES,
  TELEGRAM_BRAND,
  TELEGRAM_BRAND_PHOTO,
  createTelegramBranding
} from './branding.js';
import { fingerprintOf, maskToken, normalizeToken, openToken, sealToken, tokenBotId } from './token.js';
import { createUpdateGate } from './update-gate.js';
import * as defaultStore from './store.js';

/** The persisted life cycle. */
export const ONBOARDING_STATES = Object.freeze({
  NOT_CONFIGURED: 'not_configured',
  CREATING: 'creating',
  AWAITING_TOKEN: 'awaiting_token',
  VALIDATING: 'validating',
  BRANDING: 'branding',
  AWAITING_START: 'awaiting_start',
  TESTING: 'testing',
  COMPLETED: 'completed',
  ERROR: 'error'
});

/** The wizard's screens, in order. */
export const ONBOARDING_SCREENS = Object.freeze({
  USERNAME: 1,
  CREATE: 2,
  TOKEN: 3,
  BRANDING: 4,
  START: 5,
  WAITING: 6,
  TEST: 7
});

/** `ify_########_bot` — exactly eight digits, leading zeros preserved. */
export const ONBOARDING_USERNAME_PATTERN = /^ify_\d{8}_bot$/;

/** The operations whose success is remembered (so one retry never repeats another). */
export const ONBOARDING_STEPS = Object.freeze([
  'validate',
  ...BRANDING_STEPS.map((entry) => entry.id),
  'chat',
  'test'
]);

/** The message the final connection test sends. It is not an event alert. */
export const ONBOARDING_FINAL_MESSAGE =
  'IFY NOTIFICATIONS\n\n' +
  'Your Telegram bot is successfully connected!\n\n' +
  'Your IFY local server is ready to send you\n' +
  'automation alerts and notifications.\n\n' +
  'Connection: Active\n' +
  'Source: IFY Local Server';

/** How long one `wait` request may hold Telegram's long poll. */
export const ONBOARDING_WAIT_SECONDS = 5;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });
const iso = (now) => now().toISOString();

/** One random eight-digit string, leading zeros included. */
function randomDigits() {
  return String(randomInt(0, 100_000_000)).padStart(8, '0');
}

/**
 * Builds the suggested username from eight digits.
 *
 * The digits are STRINGS on purpose: `04281639` must stay `04281639`, not become `4281639`.
 */
export function telegramUsernameOf(digits) {
  const clean = String(digits ?? '').replace(/\D/g, '');
  if (clean.length !== 8) throw new Error('a suggested username needs exactly eight digits');
  return `ify_${clean}_bot`;
}

/** True for a private `/start`, and only that. A group or channel command is never onboarding. */
export function isPrivateStart(update) {
  const message = update?.message ?? null;
  if (!message || message.chat?.type !== 'private') return false;
  const body = typeof message.text === 'string' ? message.text.trim() : '';
  return /^\/start(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(body);
}

/** The display name a chat is known by, in Telegram's own words. */
function chatTitleOf(chat) {
  const fullName = [text(chat?.first_name), text(chat?.last_name)].filter(Boolean).join(' ');
  return (
    text(chat?.title) ??
    text(fullName) ??
    text(chat?.username) ??
    (chat?.id ? `Chat ${chat.id}` : 'Telegram chat')
  );
}

/**
 * The onboarding service.
 */
export function createTelegramOnboarding({
  bot,
  store = defaultStore,
  file,
  logoFile = telegramBrandLogoFile,
  gate = createUpdateGate(),
  now = () => new Date(),
  digits = randomDigits,
  branding = null,
  refreshBot: refreshBotAdapter = null,
  disconnect: disconnectAdapter = null,
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (!bot || typeof bot.getMe !== 'function') throw new Error('the onboarding service needs the Bot API client');
  if (!file) throw new Error('the onboarding service needs the Telegram key file');

  const brander = branding ?? createTelegramBranding({ bot, logoFile });
  const isoNow = () => iso(now);
  const recordOf = () => store.readRecord() ?? {};

  /** A stored step result reduced to the facts a page may read. */
  const safeStep = (value) => {
    if (!isPlainObject(value)) return null;
    return { ok: value.ok === true, code: text(value.code), message: text(value.message), at: text(value.at) };
  };

  /** The onboarding record, normalized. A malformed value reads as a fresh one, never half applied. */
  function onboardingOf(record) {
    const raw = isPlainObject(record?.onboarding) ? record.onboarding : {};
    const rawSteps = isPlainObject(raw.steps) ? raw.steps : {};
    const steps = {};
    for (const id of ONBOARDING_STEPS) steps[id] = safeStep(rawSteps[id]);
    const rawBot = isPlainObject(raw.bot) ? raw.bot : {};
    const screenNumber = Number(raw.screen);
    return {
      state: typeof raw.state === 'string' ? raw.state : null,
      screen: Number.isInteger(screenNumber) && screenNumber >= 1 && screenNumber <= 7 ? screenNumber : null,
      suggestedUsername: text(raw.suggestedUsername),
      startedAt: text(raw.startedAt),
      updatedAt: text(raw.updatedAt),
      completedAt: text(raw.completedAt),
      steps,
      bot: { id: text(rawBot.id), username: text(rawBot.username), name: text(rawBot.name) },
      error: isPlainObject(raw.error)
        ? {
            step: text(raw.error.step),
            code: text(raw.error.code),
            message: text(raw.error.message),
            at: text(raw.error.at)
          }
        : null,
      offset: Number.isInteger(raw.offset) && raw.offset >= 0 ? raw.offset : null,
      legacy: raw.legacy === true
    };
  }

  /** What the stored token and chat prove right now. */
  function configuredOf(record) {
    const token = openToken(record, file);
    const tokenStored = typeof record?.tokenCipher === 'string' && record.tokenCipher.length > 0;
    return { token, tokenStored, tokenReadable: token !== null, chatId: text(record?.chatId) };
  }


  /** The authoritative state, derived from the token, the chat and the recorded life cycle. */
  function stateOf(record, onboarding, configured) {
    if (!configured.tokenStored) {
      if (onboarding.state === ONBOARDING_STATES.CREATING) return ONBOARDING_STATES.CREATING;
      if (onboarding.state === ONBOARDING_STATES.AWAITING_TOKEN) return ONBOARDING_STATES.AWAITING_TOKEN;
      if (onboarding.state === ONBOARDING_STATES.VALIDATING) return ONBOARDING_STATES.VALIDATING;
      if (onboarding.state === ONBOARDING_STATES.ERROR) return ONBOARDING_STATES.ERROR;
      return ONBOARDING_STATES.NOT_CONFIGURED;
    }
    if (configured.tokenReadable !== true) return ONBOARDING_STATES.ERROR;
    if (configured.chatId) {
      // A captured chat is not a finished setup: the final message still has to be confirmed.
      if (onboarding.state === ONBOARDING_STATES.ERROR) return ONBOARDING_STATES.ERROR;
      if (onboarding.state === ONBOARDING_STATES.TESTING) return ONBOARDING_STATES.TESTING;
      return ONBOARDING_STATES.COMPLETED;
    }
    const known = [
      ONBOARDING_STATES.VALIDATING,
      ONBOARDING_STATES.BRANDING,
      ONBOARDING_STATES.AWAITING_START,
      ONBOARDING_STATES.TESTING,
      ONBOARDING_STATES.ERROR
    ];
    return known.includes(onboarding.state) ? onboarding.state : ONBOARDING_STATES.AWAITING_START;
  }

  /** Which branding operations succeeded, and which still need work. */
  function brandingOf(onboarding) {
    const writes = BRANDING_WRITES.filter((id) => onboarding.steps[id]?.ok === true);
    const failed = [...BRANDING_WRITES, 'verify'].filter((id) => onboarding.steps[id]?.ok === false);
    const next = [...BRANDING_WRITES, 'verify'].find((id) => onboarding.steps[id]?.ok !== true) ?? null;
    return {
      complete: writes.length === BRANDING_WRITES.length && onboarding.steps.verify?.ok === true,
      writes: writes.length,
      total: BRANDING_WRITES.length,
      failed,
      next
    };
  }

  /** The screen a page should open on, from the authoritative facts. */
  function screenOf(state, onboarding) {
    if (state === ONBOARDING_STATES.NOT_CONFIGURED) return ONBOARDING_SCREENS.USERNAME;
    if (state === ONBOARDING_STATES.CREATING) return onboarding.screen === ONBOARDING_SCREENS.CREATE ? 2 : 1;
    if (state === ONBOARDING_STATES.VALIDATING) return ONBOARDING_SCREENS.TOKEN;
    if (state === ONBOARDING_STATES.AWAITING_TOKEN) return ONBOARDING_SCREENS.TOKEN;
    if (state === ONBOARDING_STATES.BRANDING) return ONBOARDING_SCREENS.BRANDING;
    if (state === ONBOARDING_STATES.AWAITING_START) {
      return onboarding.screen === ONBOARDING_SCREENS.WAITING
        ? ONBOARDING_SCREENS.WAITING
        : ONBOARDING_SCREENS.START;
    }
    if (state === ONBOARDING_STATES.TESTING || state === ONBOARDING_STATES.COMPLETED) {
      return ONBOARDING_SCREENS.TEST;
    }
    if (state === ONBOARDING_STATES.ERROR) {
      const step = onboarding.error?.step;
      if (step === 'validate' || step === 'token') return ONBOARDING_SCREENS.TOKEN;
      if (BRANDING_STEPS.some((entry) => entry.id === step)) return ONBOARDING_SCREENS.BRANDING;
      if (step === 'chat') return ONBOARDING_SCREENS.WAITING;
      if (step === 'test') return ONBOARDING_SCREENS.TEST;
      return onboarding.screen ?? ONBOARDING_SCREENS.USERNAME;
    }
    return ONBOARDING_SCREENS.USERNAME;
  }


  /**
   * THE PUBLIC ONBOARDING DOCUMENT — what the wizard reads, and nothing more.
   *
   * It never contains the token, a ciphertext, an offset or a raw Telegram update. `required` is true
   * whenever setup has not completed, which is exactly when the wizard may open.
   */
  function status() {
    const record = recordOf();
    const onboarding = onboardingOf(record);
    const configured = configuredOf(record);
    const state = stateOf(record, onboarding, configured);
    const screen = screenOf(state, onboarding);
    const steps = { ...onboarding.steps };

    // A bot connected before the wizard existed has a token and possibly no recorded validation.
    if (configured.tokenReadable && steps.validate === null) {
      steps.validate = {
        ok: true,
        code: 'telegram_token_stored',
        message: 'This bot was connected before the guided setup was added.',
        at: text(record.chatLinkedAt) ?? text(record.updatedAt)
      };
    }

    const bot = {
      id: text(record.botId) ?? onboarding.bot.id,
      username: text(record.botUsername) ?? onboarding.bot.username,
      name: text(record.botName) ?? onboarding.bot.name,
      link: null
    };
    bot.link = bot.username ? `https://t.me/${bot.username}` : null;

    return {
      required: state !== ONBOARDING_STATES.COMPLETED,
      configured: configured.tokenReadable === true && configured.chatId !== null,
      state,
      screen,
      completed: state === ONBOARDING_STATES.COMPLETED,
      suggestedUsername: onboarding.suggestedUsername ?? text(record.botUsername),
      bot,
      profile: {
        name: TELEGRAM_BRAND.name,
        description: TELEGRAM_BRAND.description,
        shortDescription: TELEGRAM_BRAND.shortDescription,
        photo: TELEGRAM_BRAND_PHOTO.url
      },
      chat: configured.chatId
        ? {
            id: configured.chatId,
            title: text(record.chatLabel),
            type: text(record.chatType),
            linkedAt: text(record.chatLinkedAt)
          }
        : null,
      steps,
      branding: brandingOf(onboarding),
      error:
        state === ONBOARDING_STATES.ERROR
          ? onboarding.error ?? {
              step: configured.tokenReadable ? 'branding' : 'token',
              code: configured.tokenReadable ? 'telegram_brand_rejected' : 'telegram_authentication',
              message: configured.tokenReadable
                ? 'The bot could not be configured. Try again.'
                : 'The stored bot token can no longer be read on this machine.',
              at: text(onboarding.updatedAt)
            }
          : null,
      tokenStored: configured.tokenStored,
      tokenReadable: configured.tokenReadable,
      tokenMasked: configured.tokenReadable ? maskToken(configured.token) : null,
      startedAt: onboarding.startedAt,
      updatedAt: onboarding.updatedAt,
      completedAt: onboarding.completedAt
    };
  }


  /** Writes the onboarding record (one settings row, one shape). */
  function persist(record, onboarding) {
    const next = { ...onboarding, updatedAt: isoNow() };
    store.writeRecord({ ...record, onboarding: next });
    return next;
  }

  /** A fresh suggestion, never the same number twice when the user asked to regenerate. */
  function makeUsername(previous = null) {
    let candidate = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        candidate = telegramUsernameOf(digits());
      } catch {
        return null;
      }
      if (candidate !== previous) break;
    }
    return candidate;
  }

  /**
   * STARTS or RESUMES setup.
   *
   * A configured bot is left exactly as it is — this is how a configured installation bypasses the
   * wizard. Otherwise it keeps an existing suggestion (a refresh must not consume a new number) unless
   * `regenerate` is asked for, and persists a state the page can resume from later.
   */
  function start({ regenerate = false } = {}) {
    const record = recordOf();
    const configured = configuredOf(record);
    if (configured.tokenReadable && configured.chatId) {
      return { ok: true, configured: true, onboarding: status() };
    }

    const current = onboardingOf(record);
    const knownUsername = text(record.botUsername);
    let suggested = current.suggestedUsername;

    if (regenerate || !suggested) {
      // A token already stored means the bot EXISTS: its real username is the only one that can be
      // opened, so it is used instead of inventing another. When Telegram has not been asked yet, the
      // value stays empty and the page refreshes the identity rather than inventing a username.
      suggested =
        !regenerate && !current.suggestedUsername && knownUsername
          ? knownUsername
          : configured.tokenStored && !knownUsername && !current.suggestedUsername
            ? null
            : makeUsername(current.suggestedUsername);
    }

    if (suggested && !ONBOARDING_USERNAME_PATTERN.test(suggested)) {
      if (knownUsername) suggested = knownUsername;
      else if (!configured.tokenReadable) {
        return refusal('username_failed', 'A suggested bot username could not be generated. Try again.');
      } else {
        suggested = null;
      }
    }
    if (!suggested && !configured.tokenStored) {
      return refusal('username_failed', 'A suggested bot username could not be generated. Try again.');
    }

    const legacy = current.legacy || (configured.tokenReadable && current.steps.validate?.ok !== true);
    // A STORED TOKEN THAT CANNOT BE OPENED (a deleted key file, a tampered row) is a token problem:
    // send the user to the token screen, not back through BotFather.
    const unreadable = configured.tokenStored && !configured.tokenReadable;
    const state = unreadable
      ? ONBOARDING_STATES.ERROR
      : configured.tokenReadable
        ? current.state === ONBOARDING_STATES.VALIDATING
          ? ONBOARDING_STATES.VALIDATING
          : current.state === ONBOARDING_STATES.BRANDING
            ? ONBOARDING_STATES.BRANDING
            : current.state === ONBOARDING_STATES.ERROR
              ? ONBOARDING_STATES.ERROR
              : ONBOARDING_STATES.AWAITING_START
        : current.state === ONBOARDING_STATES.AWAITING_TOKEN ||
            current.state === ONBOARDING_STATES.VALIDATING ||
            current.state === ONBOARDING_STATES.ERROR
          ? current.state
          : ONBOARDING_STATES.CREATING;
    const screen = unreadable
      ? ONBOARDING_SCREENS.TOKEN
      : configured.tokenReadable
        ? state === ONBOARDING_STATES.VALIDATING
          ? ONBOARDING_SCREENS.TOKEN
          : state === ONBOARDING_STATES.BRANDING || state === ONBOARDING_STATES.ERROR
            ? ONBOARDING_SCREENS.BRANDING
            : ONBOARDING_SCREENS.START
        : ONBOARDING_SCREENS.USERNAME;

    const steps = { ...current.steps };
    if (configured.tokenReadable && steps.validate === null) {
      steps.validate = {
        ok: true,
        code: 'telegram_token_stored',
        message: 'This bot was already connected.',
        at: text(record.chatLinkedAt) ?? isoNow()
      };
    }

    persist(record, {
      ...current,
      suggestedUsername: suggested,
      state,
      screen,
      steps,
      legacy,
      startedAt: current.startedAt ?? isoNow(),
      error: state === ONBOARDING_STATES.ERROR
        ? unreadable
          ? {
              step: 'token',
              code: 'token_unreadable',
              message: 'The stored bot token can no longer be read on this machine. Paste it again.',
              at: isoNow()
            }
          : current.error
        : null
    });
    log.info?.('telegram', { step: 'onboarding-started', regenerate: regenerate === true });
    return { ok: true, onboarding: status() };
  }


  /**
   * MOVES TO ONE SCREEN, refusing to skip a prerequisite.
   *
   * Back is always possible; Forward only when the fact that screen displays exists (a suggestion, a
   * proven token, an applied brand, a captured chat).
   */
  function advance(screen) {
    const wanted = Number(screen);
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > 7) {
      return refusal('invalid_screen', 'The setup step is a number from 1 to 7.');
    }

    const record = recordOf();
    const configured = configuredOf(record);
    const current = onboardingOf(record);
    const currentState = stateOf(record, current, configured);
    if (currentState === ONBOARDING_STATES.COMPLETED) {
      return { ok: true, completed: true, onboarding: status() };
    }

    const legacy = current.legacy || (configured.tokenReadable && current.steps.validate?.ok !== true);
    const suggested = current.suggestedUsername ?? text(record.botUsername);

    if (wanted >= ONBOARDING_SCREENS.CREATE && !suggested) {
      return refusal('username_required', 'Choose a suggested username before continuing.');
    }
    if (wanted >= ONBOARDING_SCREENS.BRANDING && current.steps.validate?.ok !== true && !configured.tokenReadable) {
      return refusal('token_required', 'Connect the bot with its BotFather token before continuing.');
    }
    if (wanted >= ONBOARDING_SCREENS.START && !brandingOf(current).complete && !legacy) {
      return refusal('branding_required', 'Finish the IFY branding before opening the bot.');
    }
    if (wanted === ONBOARDING_SCREENS.TEST && !configured.chatId) {
      return refusal('chat_not_linked', 'Press Start in the bot before testing the connection.');
    }

    let state = current.state;
    if (wanted <= ONBOARDING_SCREENS.CREATE) {
      state = configured.tokenReadable ? state : ONBOARDING_STATES.CREATING;
    } else if (wanted === ONBOARDING_SCREENS.TOKEN) {
      state = configured.tokenReadable ? ONBOARDING_STATES.BRANDING : ONBOARDING_STATES.AWAITING_TOKEN;
    } else if (wanted === ONBOARDING_SCREENS.BRANDING) {
      state = ONBOARDING_STATES.BRANDING;
    } else if (wanted === ONBOARDING_SCREENS.START || wanted === ONBOARDING_SCREENS.WAITING) {
      state = ONBOARDING_STATES.AWAITING_START;
    } else if (wanted === ONBOARDING_SCREENS.TEST) {
      state = configured.chatId ? ONBOARDING_STATES.TESTING : ONBOARDING_STATES.AWAITING_START;
    }

    persist(record, {
      ...current,
      state,
      screen: wanted,
      error: state === ONBOARDING_STATES.ERROR ? current.error : null
    });
    return { ok: true, onboarding: status() };
  }


  /**
   * CONNECTS THE BOT — proof, then storage, and nothing until both succeed.
   *
   * The token is validated with `getMe` BEFORE it is sealed. A failure is recorded against step 3 but
   * never stored as a token, so a mistyped value cannot become the configuration. The bot id embedded
   * in the token is compared with the id Telegram reports, which proves the token and the bot identity
   * belong together.
   */
  async function connect(token) {
    const clean = normalizeToken(token);
    if (clean.ok !== true) return clean;

    const record = recordOf();
    const current = onboardingOf(record);
    const before = configuredOf(record);
    const at = isoNow();

    // THE AUTHORITATIVE STATE WHILE THE CHECK RUNS. A concurrent read (another tab, a refresh) sees
    // "validating" rather than an unexplained pause; a failure replaces it with `error`.
    persist(record, { ...current, state: ONBOARDING_STATES.VALIDATING, screen: ONBOARDING_SCREENS.TOKEN, error: null });

    const fail = (code, message) => {
      persist(record, {
        ...current,
        state: before.tokenReadable ? current.state : ONBOARDING_STATES.ERROR,
        screen: ONBOARDING_SCREENS.TOKEN,
        steps: { ...current.steps, validate: { ok: false, code, message, at } },
        error: { step: 'token', code, message, at }
      });
      return refusal(code, message, { onboarding: status() });
    };

    let me = null;
    try {
      me = await bot.getMe(clean.value);
    } catch {
      return fail('telegram_network', 'Telegram could not be reached. Check the connection, then try again.');
    }
    if (me.ok !== true) {
      return fail(
        me.error ?? 'telegram_authentication',
        me.message ?? 'Telegram did not recognise this bot token.'
      );
    }

    const result = isPlainObject(me.result) ? me.result : {};
    if (result.is_bot !== true) {
      return fail('telegram_not_a_bot', 'That token belongs to a Telegram account that is not a bot.');
    }

    const botId = result.id === undefined || result.id === null ? null : String(result.id);
    if (!botId) return fail('telegram_bot_mismatch', 'Telegram did not report which bot this token belongs to.');
    const embeddedId = tokenBotId(clean.value);
    if (embeddedId && embeddedId !== botId) {
      return fail('telegram_bot_mismatch', 'That token does not belong to the bot Telegram reported.');
    }

    const username = text(result.username);
    if (!username) return fail('telegram_username_missing', 'Telegram did not report a username for this bot.');

    let tokenCipher = null;
    try {
      tokenCipher = sealToken(clean.value, file);
    } catch {
      return refusal('token_unreadable', 'The bot token could not be stored securely on this machine.');
    }

    const fingerprint = fingerprintOf(clean.value);
    const changedBot = before.tokenStored && fingerprint !== record.tokenFingerprint;
    const botName = text(result.first_name) ?? text(result.name) ?? username;

    const nextRecord = {
      ...record,
      tokenCipher,
      tokenFingerprint: fingerprint,
      botId,
      botUsername: username,
      botName,
      updatedAt: at
    };

    // A different bot cannot keep the old chat or branding: the chat id belongs to a bot that never
    // saw it, and every profile operation must run for the bot that is configured now.
    if (changedBot) {
      delete nextRecord.chatId;
      delete nextRecord.chatLabel;
      delete nextRecord.chatType;
      delete nextRecord.chatUserId;
      delete nextRecord.chatLinkedAt;
      nextRecord.lastTest = null;
    }

    const steps = changedBot ? { validate: null } : { ...current.steps };
    steps.validate = { ok: true, code: 'telegram_verified', message: `Telegram confirmed @${username}.`, at };

    const onboarding = {
      ...current,
      state: ONBOARDING_STATES.BRANDING,
      screen: ONBOARDING_SCREENS.BRANDING,
      suggestedUsername: current.suggestedUsername ?? username,
      bot: { id: botId, username, name: botName },
      steps,
      error: null,
      startedAt: current.startedAt ?? at,
      completedAt: null,
      legacy: false,
      offset: changedBot ? null : current.offset
    };

    store.writeRecord({ ...nextRecord, onboarding: { ...onboarding, updatedAt: at } });
    log.info?.('telegram', { step: 'onboarding-token-verified', changedBot });
    return {
      ok: true,
      bot: { id: botId, username, name: botName, link: `https://t.me/${username}` },
      onboarding: status()
    };
  }


  /**
   * APPLIES THE IFY BRAND, one operation or all of them.
   *
   * Successful operations are remembered, so `{ step: 'photo' }` after a failed photo re-sends the
   * photo and nothing else, while `{ force: true }` deliberately re-applies the whole profile. The
   * state becomes `awaiting_start` only when every write AND the read-back verification succeeded.
   */
  async function brand(step = 'all', { force = false } = {}) {
    const record = recordOf();
    const configured = configuredOf(record);
    const current = onboardingOf(record);

    if (!configured.tokenReadable) {
      return refusal('telegram_configuration', 'Connect the bot before applying its branding.');
    }
    if (current.steps.validate?.ok === false) {
      return refusal('token_required', 'Verify the bot token before applying its branding.');
    }

    const allIds = BRANDING_STEPS.map((entry) => entry.id);
    const ids = step === 'all' ? allIds : allIds.includes(step) ? [step] : null;
    if (!ids) return refusal('invalid_brand_step', 'That branding operation does not exist.');

    let outcome = null;
    try {
      outcome = await brander.run(configured.token, { steps: ids, done: current.steps, force: force === true });
    } catch (error) {
      return refusal('telegram_brand_failed', error?.message || 'The branding operation could not be completed.');
    }

    const steps = { ...current.steps };
    for (const id of ids) steps[id] = outcome.results?.[id] ?? steps[id] ?? null;

    const failedIds = ids.filter((id) => steps[id]?.ok === false);
    const pending = BRANDING_STEPS.filter((entry) => steps[entry.id]?.ok !== true);
    const allSteps = pending.length === 0;
    const at = isoNow();
    const firstFailed = failedIds[0] ?? null;

    persist(record, {
      ...current,
      steps,
      state: allSteps
        ? ONBOARDING_STATES.AWAITING_START
        : failedIds.length > 0
          ? ONBOARDING_STATES.ERROR
          : ONBOARDING_STATES.BRANDING,
      screen: allSteps ? ONBOARDING_SCREENS.START : ONBOARDING_SCREENS.BRANDING,
      error: firstFailed
        ? {
            step: firstFailed,
            code: steps[firstFailed]?.code ?? 'telegram_brand_failed',
            message: steps[firstFailed]?.message ?? 'Telegram did not accept this change.',
            at
          }
        : null
    });
    log.info?.('telegram', { step: 'onboarding-brand', stage: step, failed: failedIds.length });

    return {
      ok: failedIds.length === 0,
      complete: allSteps,
      stage: step,
      ran: outcome.ran ?? ids,
      failed: failedIds,
      results: Object.fromEntries(ids.map((id) => [id, steps[id] ?? null])),
      onboarding: status()
    };
  }


  /**
   * WAITS FOR A PRIVATE `/start` AND CAPTURES THE CHAT.
   *
   * This is a LONG POLL, not a browser timer: the page makes one request, the server holds Telegram's
   * own long poll for a few seconds, acknowledges the updates it read (so a repeated `/start` is not
   * processed twice), and answers `waiting: true` when nothing arrived. Only a PRIVATE chat's `/start`
   * is accepted; a group or channel command is ignored, and no message body is stored.
   *
   * The shared gate guarantees no other `getUpdates` consumer is running: a second consumer would
   * steal updates from this one. A busy gate is reported as "still waiting", not as a failure.
   */
  async function waitForStart({ timeout = ONBOARDING_WAIT_SECONDS } = {}) {
    const record = recordOf();
    const configured = configuredOf(record);
    const current = onboardingOf(record);
    const state = stateOf(record, current, configured);

    if (state === ONBOARDING_STATES.COMPLETED || configured.chatId) {
      return {
        ok: true,
        connected: true,
        already: true,
        chat: configured.chatId
          ? { id: configured.chatId, title: text(record.chatLabel), type: text(record.chatType) }
          : null,
        onboarding: status()
      };
    }
    if (!configured.tokenReadable) {
      return refusal('telegram_configuration', 'Connect the bot before waiting for a chat.');
    }

    const requested = Number(timeout);
    const seconds = Number.isFinite(requested)
      ? Math.min(ONBOARDING_WAIT_SECONDS, Math.max(0, Math.trunc(requested)))
      : ONBOARDING_WAIT_SECONDS;

    const gated = await gate.run('onboarding', () =>
      bot.getUpdates(configured.token, {
        limit: 100,
        timeout: seconds,
        offset: current.offset ?? 0,
        allowedUpdates: ['message']
      })
    );

    if (gated.ok !== true) {
      return {
        ok: true,
        waiting: true,
        busy: true,
        message: gated.message ?? 'Another Telegram check is already running.',
        onboarding: status()
      };
    }
    if (gated.value.ok !== true) {
      return {
        ok: false,
        error: gated.value.error ?? 'telegram_network',
        message: gated.value.message ?? 'Telegram could not be read.',
        retryable: gated.value.retryable === true,
        onboarding: status()
      };
    }

    const updates = Array.isArray(gated.value.result) ? gated.value.result : [];
    let offset = current.offset ?? 0;
    for (const update of updates) {
      if (Number.isInteger(update?.update_id)) offset = Math.max(offset, update.update_id + 1);
    }

    const acknowledged = offset > (current.offset ?? 0) ? offset : current.offset;
    const started = updates.find(isPrivateStart);

    if (!started) {
      if (acknowledged !== current.offset) persist(record, { ...current, offset: acknowledged });
      return { ok: true, waiting: true, onboarding: status() };
    }

    const chat = started.message.chat;
    const chatId = String(chat.id);
    const title = chatTitleOf(chat);
    const at = isoNow();
    const sameChat = text(record.chatId) === chatId;

    const onboarding = {
      ...current,
      offset: acknowledged,
      state: ONBOARDING_STATES.TESTING,
      screen: ONBOARDING_SCREENS.TEST,
      steps: {
        ...current.steps,
        chat: { ok: true, code: 'telegram_chat_linked', message: `Connected to ${title}.`, at }
      },
      error: null
    };

    store.writeRecord({
      ...record,
      chatId,
      chatLabel: title,
      chatType: 'private',
      // The private chat's id IS the user's id; it is stored so a later reconnect can recognise the
      // same person without keeping anything else about them.
      chatUserId: started.message.from?.id === undefined ? chatId : String(started.message.from.id),
      chatLinkedAt: at,
      botUsername: text(record.botUsername) ?? text(started.message.from?.username),
      lastTest: sameChat ? record.lastTest ?? null : null,
      syncedAt: record.syncedAt ?? at,
      updatedAt: at,
      onboarding: { ...onboarding, updatedAt: at }
    });

    log.info?.('telegram', { step: 'onboarding-chat-linked', duplicate: sameChat });
    return {
      ok: true,
      connected: true,
      chat: { id: chatId, title, type: 'private' },
      onboarding: status()
    };
  }


  /**
   * THE FINAL CONNECTION TEST — one real message to the captured chat.
   *
   * Success is Telegram's confirmation (`ok` and a `message_id`), not the request being accepted. Only
   * then is setup complete and delivery enabled. A failure leaves setup at the test screen with the
   * cause recorded, so the action can be retried without walking through branding again.
   */
  async function completeTest() {
    const record = recordOf();
    const configured = configuredOf(record);
    const current = onboardingOf(record);

    if (!configured.tokenReadable) {
      return refusal('telegram_configuration', 'Connect the bot before testing the connection.');
    }
    if (!configured.chatId) {
      return refusal('chat_not_linked', 'Press Start in the bot before testing the connection.');
    }

    let answer = null;
    try {
      answer = await bot.sendMessage(configured.token, configured.chatId, ONBOARDING_FINAL_MESSAGE);
    } catch {
      answer = { ok: false, error: 'telegram_network', retryable: true, message: 'Telegram could not be reached.' };
    }

    const confirmed = answer?.ok === true && Number(answer.result?.message_id) > 0;
    const at = isoNow();

    if (confirmed) {
      const lastTest = {
        ok: true,
        code: 'telegram_delivered',
        message: 'Telegram confirmed delivery of the connection test.',
        at
      };
      const onboarding = {
        ...current,
        state: ONBOARDING_STATES.COMPLETED,
        screen: ONBOARDING_SCREENS.TEST,
        steps: { ...current.steps, test: { ok: true, code: 'telegram_delivered', message: lastTest.message, at } },
        error: null,
        completedAt: at
      };

      store.writeRecord({
        ...record,
        enabled: true,
        lastTest,
        updatedAt: at,
        onboarding: { ...onboarding, updatedAt: at }
      });

      log.info?.('telegram', { step: 'onboarding-completed' });
      return { ok: true, code: 'telegram_delivered', message: lastTest.message, lastTest, onboarding: status() };
    }

    const code = answer?.ok === true ? 'telegram_delivery' : (text(answer?.error) ?? 'telegram_delivery');
    const message =
      answer?.ok === true
        ? 'Telegram accepted the request but did not confirm that the message was stored.'
        : (answer?.message ?? 'Telegram did not accept the test message.');

    const lastTest = { ok: false, code, message, at };
    const onboarding = {
      ...current,
      state: ONBOARDING_STATES.ERROR,
      screen: ONBOARDING_SCREENS.TEST,
      steps: { ...current.steps, test: { ok: false, code, message, at } },
      error: { step: 'test', code, message, at }
    };

    store.writeRecord({
      ...record,
      // A channel that could not deliver its own test must not claim it will deliver alerts.
      enabled: false,
      lastTest,
      updatedAt: at,
      onboarding: { ...onboarding, updatedAt: at }
    });

    log.warn?.('telegram', { step: 'onboarding-test-failed', code });
    return { ok: false, error: code, message, lastTest, onboarding: status() };
  }

  /** Refreshes the bot's identity from Telegram (the management page), never returning the token. */
  async function refreshBot() {
    if (typeof refreshBotAdapter === 'function') {
      const result = await refreshBotAdapter();
      return { ...result, onboarding: status() };
    }

    const record = recordOf();
    const configured = configuredOf(record);
    if (!configured.tokenReadable) return refusal('telegram_configuration', 'Connect a Telegram bot first.');

    const me = await bot.getMe(configured.token);
    if (me.ok !== true) {
      return {
        ok: false,
        error: me.error ?? 'telegram_authentication',
        message: me.message ?? 'Telegram did not recognise this bot token.'
      };
    }

    const current = onboardingOf(record);
    const id = me.result?.id === undefined ? null : String(me.result.id);
    const username = text(me.result?.username);
    const name = text(me.result?.first_name) ?? text(me.result?.name);
    const at = isoNow();
    store.writeRecord({
      ...record,
      ...(id ? { botId: id } : {}),
      ...(username ? { botUsername: username } : {}),
      ...(name ? { botName: name } : {}),
      updatedAt: at,
      onboarding: {
        ...current,
        bot: {
          id: id ?? current.bot.id,
          username: username ?? current.bot.username,
          name: name ?? current.bot.name
        },
        updatedAt: at
      }
    });
    return { ok: true, bot: { id, username, name }, onboarding: status() };
  }

  /** Forgets the bot and its chat, disabling delivery; the event selection is kept. */
  function disconnect() {
    if (typeof disconnectAdapter === 'function') {
      const result = disconnectAdapter();
      return { ...result, onboarding: status() };
    }

    const record = recordOf();
    store.writeRecord({
      events: Array.isArray(record.events) ? [...new Set(record.events)] : [],
      enabled: false,
      syncedAt: record.syncedAt ?? isoNow(),
      updatedAt: isoNow()
    });
    log.info?.('telegram', { step: 'onboarding-disconnected' });
    return { ok: true, disconnected: true, onboarding: status() };
  }

  return {
    status,
    start,
    advance,
    connect,
    brand,
    waitForStart,
    completeTest,
    refreshBot,
    disconnect,
    brandingSteps: () => BRANDING_STEPS.map((entry) => ({ ...entry })),
    finalMessage: () => ONBOARDING_FINAL_MESSAGE
  };
}
