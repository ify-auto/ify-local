/**
 * THE BOT TOKEN — one implementation for every place that has to handle it.
 *
 * WHY IT IS ITS OWN MODULE. Two features now hold a bot token: ordinary delivery (`controller.js`)
 * and the first-time setup wizard (`onboarding.js`). Both must validate it the same way, seal it the
 * same way and mask it the same way, or a token stored by one would not be readable by the other.
 * Nothing here ever logs, formats into a message, or returns the value to a caller that did not just
 * supply it.
 *
 * THE TOKEN LIVES SEALED (AES-256-GCM) under `data/config/telegram.key`, which is a separate file
 * from the Gmail and access-key keys. The database alone is not enough to read it, and deleting that
 * one file is a working "forget the bot". That is the same convention the mailbox and the saved
 * sign-in already use — this module does not invent a second one.
 */

import { createHash } from 'node:crypto';

import { open as openSecret, readKey, seal } from '../secrets.js';

/** A bot token is a key, not a document. BotFather's tokens are far shorter than this. */
export const TELEGRAM_TOKEN_CHARS = 512;

/** A Telegram bot token: `<bot id>:<secret>`, no whitespace anywhere. */
const TOKEN_SHAPE = /^[^\s:]{1,64}:[^\s]{1,256}$/;

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** A structured refusal — the same shape every module in this server answers with. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * A bot token, as this client accepts one.
 *
 * The value is never echoed back in a refusal: a person who mistyped one character must retype it,
 * and the answer they read must not contain what they typed.
 *
 * @returns {{ok: true, value: string} | {ok: false, error: string, message: string, field: string}}
 */
export function normalizeToken(value) {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (!clean) return refusal('token_required', 'A Telegram bot token is required.', { field: 'botToken' });
  if (clean.length > TELEGRAM_TOKEN_CHARS || !TOKEN_SHAPE.test(clean)) {
    return refusal(
      'token_invalid',
      'That bot token does not look right. It is the value BotFather gave you, in the form <id>:<secret>.',
      { field: 'botToken' }
    );
  }
  return { ok: true, value: clean };
}

/** The bot id a token names (the part before the colon), or null when it names none. */
export function tokenBotId(token) {
  const clean = text(token);
  if (!clean) return null;
  const id = clean.split(':', 1)[0]?.trim() ?? '';
  return /^\d{1,20}$/.test(id) ? id : null;
}

/** A non-reversible fingerprint of a token, so a change is detectable without storing it twice. */
export function fingerprintOf(token) {
  const clean = text(token);
  if (!clean) return null;
  return createHash('sha256').update(`ify-telegram-bot:${clean}`, 'utf8').digest('hex').slice(0, 32);
}

/** The masked form the page shows: a fixed run of dots and the last four characters. */
export function maskToken(token) {
  const clean = text(token);
  if (!clean) return null;
  return `${'\u2022'.repeat(8)}${clean.slice(-4)}`;
}

/** Seals one token under the Telegram key file. Throws only when the key itself is unusable. */
export function sealToken(token, file) {
  return seal({ token }, readKey({ file }));
}

/**
 * Opens the stored token, or null.
 *
 * A missing key file, a rotated one, a truncated ciphertext and a tampered record all answer null —
 * the caller reports `token_unreadable` instead of pretending a credential it cannot read.
 */
export function openToken(record, file) {
  const cipher = typeof record?.tokenCipher === 'string' ? record.tokenCipher : '';
  if (!cipher) return null;
  try {
    const key = readKey({ file, create: false });
    if (!key) return null;
    const opened = openSecret(cipher, key);
    return text(opened?.token);
  } catch {
    return null;
  }
}
