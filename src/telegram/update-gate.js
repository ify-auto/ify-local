/**
 * ONE `getUpdates` CONSUMER AT A TIME.
 *
 * Telegram allows exactly one long-polling consumer per bot. This local server has two features that
 * read updates: the onboarding wizard (waiting for the user to press Start) and the "find my chat"
 * action (offering the chats that have recently talked to the bot). Both use the same bot token, so
 * running them at the same time would have them take updates from each other — one would see a chat
 * the other consumed, and neither could say why.
 *
 * This gate is the ONE place that decides who may read. It is synchronous around the whole call
 * (claim, await, release), so the second caller is told "busy" immediately instead of queueing a
 * request that would only make the conflict longer.
 */
export function createUpdateGate() {
  let active = null;

  return {
    /** True while one `getUpdates` call is in flight. */
    busy: () => active !== null,

    /** The name of the operation holding the gate, or null. */
    owner: () => active,

    /**
     * Runs `task` if the gate is free.
     *
     * @param {string} owner - a short name for the diagnostic (`onboarding`, `chat-discovery`).
     * @param {() => Promise<any>} task
     * @returns {Promise<{ok: true, value: any} | {ok: false, error: 'telegram_busy', owner: string}>}
     */
    async run(owner, task) {
      if (active !== null) {
        return {
          ok: false,
          error: 'telegram_busy',
          owner: active,
          message:
            'Another Telegram check is already running. Wait for it to finish, then try again.'
        };
      }

      active = String(owner ?? 'telegram');
      try {
        return { ok: true, value: await task() };
      } finally {
        active = null;
      }
    }
  };
}
