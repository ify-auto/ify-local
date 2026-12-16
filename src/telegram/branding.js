/**
 * THE BOT'S IFY BRAND — what the wizard writes, and how each operation is verified.
 *
 * A USER SHOULD NEVER HAVE TO EDIT A BOT PROFILE IN BOTFATHER. Once the token is validated, this
 * module sets the name, the description, the short description and the profile photo through the
 * official Bot API, from the local server, with the user's own token. Every operation is
 * independently recorded, so a failed photo does not cause a successful name to be written again.
 *
 * WHAT TELEGRAM ACTUALLY CONFIRMS:
 *
 *   setMyName / setMyDescription / setMyShortDescription / setMyProfilePhoto answer `True` when they
 *   succeeded. There is no read-back method for a bot's description or photo, so their proof is that
 *   answer and nothing more — this module never claims to have verified what Telegram does not expose.
 *   `getMe` does expose the bot's NAME (`first_name`) and username, so the last step verifies those,
 *   which is also what catches a token that names a different bot than the one the wizard showed.
 *
 * The profile photo is a static JPG (Bot API `InputProfilePhotoStatic`) sent as multipart with
 * `photo={"type":"static","photo":"attach://ify_profile_photo"}` and the file under
 * `ify_profile_photo` — the shape Telegram's own `Sending Files` section specifies.
 */

import { readFileSync } from 'node:fs';

/** The IFY identity a bot receives. `name` is bounded by Telegram at 64 characters. */
export const TELEGRAM_BRAND = Object.freeze({
  name: 'IFY Notifications',
  description:
    'IFY Notifications sends alerts from your IFY Local Server: appointments, booking updates and ' +
    'the events you choose in the panel. Messages arrive privately in this chat.',
  shortDescription: 'Alerts from your IFY Local Server.'
});

/** How the profile photo is described to Telegram and to the page. */
export const TELEGRAM_BRAND_PHOTO = Object.freeze({
  /** The public path the page displays (the same file that is uploaded). */
  url: '/assets/brand/ify-bot.jpg',
  filename: 'ify-bot.jpg',
  mime: 'image/jpeg'
});

/** The operations, in the order the wizard shows them. */
export const BRANDING_STEPS = Object.freeze([
  { id: 'name', label: 'Setting bot name', method: 'setMyName' },
  { id: 'description', label: 'Setting description', method: 'setMyDescription' },
  { id: 'shortDescription', label: 'Setting short description', method: 'setMyShortDescription' },
  { id: 'photo', label: 'Uploading profile photo', method: 'setMyProfilePhoto' },
  { id: 'verify', label: 'Verifying bot profile', method: 'getMe' }
]);

/** The four write operations (the verify step is not a profile value). */

/**
 * Builds the branding operations.
 *
 * @param {object} options
 * @param {object} options.bot - the Bot API client (a fake in tests).
 * @param {string} options.logoFile - the absolute path of the IFY bot avatar.
 * @param {(path: string) => Buffer} [options.readFile] - injectable for a test.
 * @param {() => Date} [options.now]
 */
export function createTelegramBranding({ bot, logoFile, readFile = readFileSync, now = () => new Date() } = {}) {
  if (!bot || typeof bot.getMe !== 'function') throw new Error('the branding module needs the Bot API client');

  /** The logo bytes, read once per process. A failure is reported, never replaced by a placeholder. */
  let logo = null;
  function logoOf() {
    if (logo) return logo;
    try {
      const data = readFile(logoFile);
      if (!Buffer.isBuffer(data) || data.length === 0) throw new Error('the IFY brand logo is empty');
      logo = data;
      return logo;
    } catch (error) {
      const problem = new Error('The IFY brand logo could not be read on this machine.');
      problem.code = 'telegram_logo_unreadable';
      problem.cause = error;
      throw problem;
    }
  }

  /** Telegram's `True` answer, and nothing else, is success for a write operation. */
  const confirmed = (answer) => answer?.ok === true && answer.result === true;

  /**
   * Runs ONE operation and answers what Telegram said.
   *
   * @param {string} token
   * @param {'name'|'description'|'shortDescription'|'photo'|'verify'} id
   * @returns {Promise<{ok: boolean, code: string, message: string, at: string}>}
   */
  async function step(token, id) {
    const at = iso(now);

    try {
      let answer = null;

      if (id === 'name') answer = await bot.setMyName(token, TELEGRAM_BRAND.name);
      else if (id === 'description') answer = await bot.setMyDescription(token, TELEGRAM_BRAND.description);
      else if (id === 'shortDescription') {
        answer = await bot.setMyShortDescription(token, TELEGRAM_BRAND.shortDescription);
      } else if (id === 'photo') {
        answer = await bot.setMyProfilePhoto(token, {
          data: logoOf(),
          filename: TELEGRAM_BRAND_PHOTO.filename,
          mime: TELEGRAM_BRAND_PHOTO.mime
        });
      } else if (id === 'verify') {
        answer = await bot.getMe(token);
        if (answer?.ok === true) {
          const name = text(answer.result?.first_name) ?? text(answer.result?.name);
          const isBot = answer.result?.is_bot === true;
          if (!isBot) {
            return { ok: false, code: 'telegram_brand_unverified', message: 'Telegram did not report a bot for this token.', at };
          }
          if (name !== TELEGRAM_BRAND.name) {
            return {
              ok: false,
              code: 'telegram_brand_unverified',
              message: `Telegram still reports this bot's name as “${name ?? 'unknown'}”.`,
              at
            };
          }
          return { ok: true, code: 'telegram_brand_verified', message: 'Telegram reports the IFY name for this bot.', at };
        }
      } else {
        return { ok: false, code: 'telegram_brand_step', message: 'That branding operation does not exist.', at };
      }

      if (confirmed(answer)) {
        return { ok: true, code: 'telegram_brand_applied', message: 'Telegram accepted the change.', at };
      }

      return {
        ok: false,
        code: typeof answer?.error === 'string' ? answer.error : 'telegram_brand_failed',
        message: typeof answer?.message === 'string' ? answer.message : 'Telegram did not accept this change.',
        at
      };
    } catch (error) {
      return {
        ok: false,
        code: error?.code === 'telegram_logo_unreadable' ? error.code : 'telegram_brand_failed',
        message: error?.message || 'The branding operation could not be completed.',
        at
      };
    }
  }

  /**
   * Runs a sequence, skipping operations already recorded as successful unless `force` is set.
   *
   * THE SKIP IS THE IDEMPOTENCE: a retry after a failed photo re-sends only the photo, and pressing
   * "update branding" later re-applies everything deliberately.
   *
   * @param {string} token
   * @param {{ steps?: string[], done?: object, force?: boolean }} [options]
   * @returns {Promise<{ok: boolean, results: object, failed: string[], ran: string[]}>}
   */
  async function run(token, { steps = BRANDING_STEPS.map((entry) => entry.id), done = {}, force = false } = {}) {
    const results = { ...(done && typeof done === 'object' ? done : {}) };
    const failed = [];
    const ran = [];

    for (const id of steps) {
      if (!BRANDING_STEPS.some((entry) => entry.id === id)) continue;
      const previous = results[id];
      if (!force && previous?.ok === true) continue;

      const result = await step(token, id);
      results[id] = result;
      ran.push(id);
      if (result.ok !== true) failed.push(id);
    }

    return { ok: failed.length === 0, results, failed, ran };
  }

  return { step, run, brand: TELEGRAM_BRAND, photo: TELEGRAM_BRAND_PHOTO };
}

export const BRANDING_WRITES = Object.freeze(
  BRANDING_STEPS.filter((entry) => entry.id !== 'verify').map((entry) => entry.id)
);

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const iso = (now) => now().toISOString();
