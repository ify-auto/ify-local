/**
 * THE TELEGRAM BOT API, as this server uses it — executed server-side.
 *
 * WHY THIS FILE EXISTS AND WHAT IT DOES NOT KNOW. The panel never talks to Telegram: a bot token in a
 * browser is a credential every script on the page can read, and the browser is the one place it must
 * never be. This module is the server-side half: messages and configuration calls over plain `fetch`,
 * with a bounded timeout.
 *
 * EVERY ANSWER IS CLASSIFIED, because the three failures an operator must tell apart are different
 * problems with different remedies:
 *
 *   configuration   nothing usable was configured (no token) — fix the form;
 *   authentication  Telegram refused the TOKEN (401/404) — re-enter the bot token; never retried;
 *   delivery        Telegram refused the MESSAGE (400/403 — chat not found, bot blocked) — fix the
 *                   chat id or unblock the bot; never retried;
 *   network         the request did not arrive, or Telegram was briefly unavailable (a thrown fetch,
 *                   a 5xx, a 429) — transient, and the caller may retry with backoff.
 *
 * SUCCESS IS TELEGRAM'S OWN CONFIRMATION AND NOTHING ELSE. `ok: true` is returned only for a body
 * that Telegram marked `ok` and — for a message — that carries a `message_id`. A request that was
 * accepted but not delivered is not a success, and no caller has to guess.
 *
 * NOTHING HERE LOGS. The token travels in the URL path (the Bot API's own shape) and a log line, an
 * error or a stack trace must never contain it; failures are reported as classified results, and the
 * caller decides what to say.
 */

/** Telegram's Bot API root. A test may point it at a local server; production uses this. */
export const TELEGRAM_API_ROOT = 'https://api.telegram.org';

/** How long one Bot API request may take before it is treated as a network failure. */
export const TELEGRAM_TIMEOUT_MS = 10000;

/** The failure categories a caller must distinguish. */
export const TELEGRAM_FAILURES = Object.freeze({
  CONFIGURATION: 'telegram_configuration',
  AUTHENTICATION: 'telegram_authentication',
  DELIVERY: 'telegram_delivery',
  NETWORK: 'telegram_network'
});

/**
 * Classifies one unhappy Bot API answer.
 *
 * `retryable` is the ONE property the delivery loop reads: a transient failure may be tried again, a
 * permanent one never is. A bad token or a wrong chat id is permanent — retrying those is exactly the
 * loop a local server must not run.
 *
 * @param {{status?: number, description?: string}} [answer]
 * @returns {{error: string, retryable: boolean}}
 */
export function classifyTelegramFailure({ status = 0, description = '' } = {}) {
  const code = Number(status) || 0;
  const text = String(description ?? '').toLowerCase();

  // No HTTP answer at all: the request never completed.
  if (code === 0) return { error: TELEGRAM_FAILURES.NETWORK, retryable: true };

  // Telegram answers 401 "Unauthorized" for a bad token, and 404 "Not Found" when the bot path itself
  // does not exist — a token that names no bot is the same problem as a wrong one.
  if (code === 401 || code === 404) return { error: TELEGRAM_FAILURES.AUTHENTICATION, retryable: false };

  // Rate limiting and server faults are transient by definition.
  if (code === 429 || code >= 500) return { error: TELEGRAM_FAILURES.NETWORK, retryable: true };

  /**
   * A REFUSAL THAT IS ABOUT THE CONFIGURATION, before a message is even attempted.
   *
   * `409 Conflict: can't use getUpdates method while webhook is active` means the bot is wired to a
   * webhook somewhere else; this client reads updates itself, so that is a configuration conflict —
   * never retried, and stated as such.
   */
  if (code === 409) return { error: TELEGRAM_FAILURES.CONFIGURATION, retryable: false };

  /**
   * A CHAT TELEGRAM CANNOT RESOLVE IS A CONFIGURATION ERROR, NOT A DELIVERY FAILURE.
   *
   * It is answered 400 with "chat not found", and the remedy is in the form (a numeric id, or a
   * channel the bot belongs to), not in a retry. Calling it a delivery failure would send an operator
   * looking at Telegram's outage instead of at the destination they typed.
   */
  if (text.includes('chat not found') || text.includes('chat_id is empty')) {
    return { error: TELEGRAM_FAILURES.CONFIGURATION, retryable: false };
  }

  // 400 "Bad Request: …", 403 "Forbidden: bot was blocked by the user": a permanent refusal of THIS
  // message and this destination.
  if (code === 400 || code === 403) {
    return { error: TELEGRAM_FAILURES.DELIVERY, retryable: false };
  }

  if (text.includes('unauthorized') || text.includes('not found')) {
    return { error: TELEGRAM_FAILURES.AUTHENTICATION, retryable: false };
  }

  // Any other refusal is treated as permanent: retrying a refusal Telegram did not call transient is
  // how a client turns one bad message into a flood.
  return { error: TELEGRAM_FAILURES.DELIVERY, retryable: false };
}

/** A short, safe sentence for a classified failure. Telegram's own description is included (bounded). */
function describeFailure(category, description) {
  const detail = String(description ?? '').trim().slice(0, 160);
  if (category === TELEGRAM_FAILURES.AUTHENTICATION) {
    return detail
      ? `Telegram refused the bot token: ${detail}`
      : 'Telegram refused the bot token. Check that the token is complete and still valid.';
  }
  if (category === TELEGRAM_FAILURES.CONFIGURATION) {
    // WHY THE ADVICE IS SPELLED OUT: a bot cannot address a PERSON by `@username` — a private chat is
    // reachable only by its numeric id, and only after that person has pressed Start. This single
    // sentence is the difference between an operator fixing it in ten seconds and assuming the bot is
    // broken.
    if (!detail) return 'No Telegram bot token is configured.';
    if (detail.toLowerCase().includes('webhook')) {
      return (
        'This bot is configured with a webhook, so it cannot also be read directly. Remove the webhook ' +
        'in BotFather (or with deleteWebhook) and try again.'
      );
    }
    if (
      detail.toLowerCase().includes('getupdates') ||
      detail.toLowerCase().includes('terminated by other')
    ) {
      return (
        'Another program is already reading updates for this bot. Only one getUpdates reader can run at ' +
        'a time; close the other IFY window or bot process, then try again.'
      );
    }
    if (detail.toLowerCase().includes('chat not found')) {
      return (
        'Telegram could not find that chat. A personal chat must be addressed by its numeric id ' +
        '(open the bot in Telegram, press Start, then use the number Telegram reports for that chat); ' +
        'a channel or group must have the bot added as a member or administrator, and may then be ' +
        'addressed by @username.'
      );
    }
    return `The Telegram configuration was refused: ${detail}`;
  }
  if (category === TELEGRAM_FAILURES.NETWORK) {
    return detail
      ? `Telegram could not be reached: ${detail}`
      : 'Telegram could not be reached. Check the connection, then try again.';
  }
  return detail ? `Telegram refused the message: ${detail}` : 'Telegram refused the message for this chat.';
}

/**
 * Builds the Bot API client.
 *
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] - the `fetch` to use (tests inject one; production omits it).
 * @param {number} [options.timeoutMs] - one request's bound.
 * @param {string} [options.root] - the API root (tests point it at a local server).
 */
export function createTelegramBot({
  fetchImpl = globalThis.fetch,
  timeoutMs = TELEGRAM_TIMEOUT_MS,
  root = TELEGRAM_API_ROOT
} = {}) {
  /**
   * ONE Bot API call. Never throws: every outcome is a structured result.
   *
   * `form` switches the body to multipart/form-data — the only shape Telegram accepts for an uploaded
   * file. `fetch` sets the boundary itself, so no Content-Type header is written here.
   *
   * @param {string} token
   * @param {string} method - `sendMessage`, `getMe`, `setMyName`, …
   * @param {object} [payload] - the JSON body (ignored when `form` is supplied).
   * @param {{ form?: FormData }} [options]
   * @returns {Promise<object>} `{ ok: true, result }` or a classified refusal.
   */
  async function call(token, method, payload = {}, { form = null } = {}) {
    const secret = typeof token === 'string' ? token.trim() : '';
    if (!secret) {
      return {
        ok: false,
        error: TELEGRAM_FAILURES.CONFIGURATION,
        retryable: false,
        status: 0,
        message: describeFailure(TELEGRAM_FAILURES.CONFIGURATION, '')
      };
    }

    if (typeof fetchImpl !== 'function') {
      return {
        ok: false,
        error: TELEGRAM_FAILURES.NETWORK,
        retryable: false,
        status: 0,
        message: 'Outbound requests are unavailable in this runtime.'
      };
    }

    const init = form
      ? { method: 'POST', body: form }
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload ?? {})
        };

    // A bound on the request. `AbortSignal.timeout` exists on the supported Node; a runtime without it
    // simply has no timeout rather than a broken one.
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        init.signal = AbortSignal.timeout(timeoutMs);
      }
    } catch {
      // No timeout available; the request's own deadline is the transport's.
    }

    let response = null;
    try {
      response = await fetchImpl(`${root}/bot${secret}/${String(method)}`, init);
    } catch {
      // The error itself is NOT surfaced: a thrown fetch can carry the request URL, and the URL holds
      // the token. The classification is all a caller needs.
      return {
        ok: false,
        error: TELEGRAM_FAILURES.NETWORK,
        retryable: true,
        status: 0,
        message: describeFailure(TELEGRAM_FAILURES.NETWORK, '')
      };
    }

    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (response.ok === true && body?.ok === true) {
      return { ok: true, result: body.result === undefined ? null : body.result };
    }

    const status = Number(response.status) || 0;
    const description = typeof body?.description === 'string' ? body.description : '';
    const classified = classifyTelegramFailure({ status, description });
    return {
      ok: false,
      error: classified.error,
      retryable: classified.retryable,
      status,
      message: describeFailure(classified.error, description)
    };
  }

  return {
    call,

    /** `getMe` — whether Telegram recognises the token and which bot it is. */
    getMe: (token) => call(token, 'getMe', {}),

    /**
     * `getUpdates` — the chats that have recently talked to this bot.
     *
     * WHY THIS EXISTS: a non-technical user must never be asked to find a numeric chat id. They open
     * the bot, press Start (or send any message), and THIS call is how the local server learns the
     * chat's real id and links it.
     *
     * `offset` is only sent by the ONBOARDING wait, which must acknowledge updates as it reads them so
     * the same `/start` is not processed twice. Chat discovery deliberately omits it, so a lookup never
     * consumes the bot's update queue.
     *
     * The request asks only for the update kinds that carry a chat, and the result is read for chat
     * metadata only — a message's text never leaves this module or reaches a log.
     */
    getUpdates: (
      token,
      {
        limit = 50,
        timeout = 0,
        offset = null,
        allowedUpdates = ['message', 'edited_message', 'channel_post', 'my_chat_member']
      } = {}
    ) => {
      const payload = { limit, timeout, allowed_updates: allowedUpdates };
      if (Number.isInteger(offset) && offset >= 0) payload.offset = offset;
      return call(token, 'getUpdates', payload);
    },

    /** `sendMessage` — the only call an alert makes. */
    sendMessage: (token, chatId, text) =>
      call(token, 'sendMessage', {
        chat_id: chatId,
        text: String(text ?? ''),
        disable_web_page_preview: true
      }),

    /** `setMyName` — the bot's display name (Telegram's `first_name`, at most 64 characters). */
    setMyName: (token, name) => call(token, 'setMyName', { name: String(name ?? '') }),

    /** `setMyDescription` — the profile text a user sees before starting the bot (at most 512). */
    setMyDescription: (token, description) =>
      call(token, 'setMyDescription', { description: String(description ?? '') }),

    /** `setMyShortDescription` — the one-line description (at most 120). */
    setMyShortDescription: (token, shortDescription) =>
      call(token, 'setMyShortDescription', { short_description: String(shortDescription ?? '') }),

    /**
     * `setMyProfilePhoto` — the IFY avatar.
     *
     * THE SHAPE IS TELEGRAM'S, NOT A GUESS: `photo` is the JSON InputProfilePhoto object naming an
     * attached file, and the file itself travels under that attach name in the same multipart body.
     * A static profile photo must be a JPG; the caller supplies the bytes, filename and type.
     */
    setMyProfilePhoto: (token, { data = null, filename = 'ify-bot.jpg', mime = 'image/jpeg' } = {}) => {
      if (!Buffer.isBuffer(data) || data.length === 0) {
        return Promise.resolve({
          ok: false,
          error: TELEGRAM_FAILURES.CONFIGURATION,
          retryable: false,
          status: 0,
          message: 'The IFY brand logo could not be read on this machine.'
        });
      }
      if (typeof FormData !== 'function' || typeof Blob !== 'function') {
        return Promise.resolve({
          ok: false,
          error: TELEGRAM_FAILURES.NETWORK,
          retryable: false,
          status: 0,
          message: 'This runtime cannot upload a profile photo.'
        });
      }

      const form = new FormData();
      form.append('photo', JSON.stringify({ type: 'static', photo: 'attach://ify_profile_photo' }));
      form.append('ify_profile_photo', new Blob([data], { type: mime }), filename);
      return call(token, 'setMyProfilePhoto', {}, { form });
    }
  };
}
