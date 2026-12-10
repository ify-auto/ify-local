/**
 * Unit test: A MAILBOX READ ALWAYS ENDS — and ends with an answer, never with a wait.
 *
 * THE DEFECT THIS PINS. One mailbox read is ONE list call plus ONE `format=full` call PER MESSAGE, in
 * order. Each call is bounded by the Gmail client's own 15 s budget, but their SUM was not: a slow mailbox
 * turned a single `IFY.mailbox.get()` into a request longer than the budget the payload waits for, which is
 * exactly the "operation timed out after 60000ms" symptom. The read now shares ONE deadline and answers
 * `mailbox_timeout` instead of stalling, and never dresses a partial list up as success.
 *
 * Run with: node test/unit/mail-budget.test.js
 */

import { createMailService, MAILBOX_BUDGET_MS } from '../../src/mail/service.js';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Gmail controller that answers ids and then takes `perMessageMs` per message. */
function controller({ ids, perMessageMs = 0, failAfter = null } = {}) {
  return {
    async searchIds() {
      return { ok: true, ids, email: 'user@example.com', resultSizeEstimate: ids.length, nextPageToken: null };
    },
    async rawMessage({ id }) {
      if (failAfter !== null && Number(String(id).replace(/\D/g, '')) > failAfter) {
        return { ok: false, error: 'gmail_busy' };
      }
      if (perMessageMs > 0) await sleep(perMessageMs);
      // The Gmail API's own message shape — the shape `normalizeMessage` is written against.
      const raw = {
        id,
        threadId: id,
        snippet: 'body',
        internalDate: '1763200800000',
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: 'someone@example.com' },
            { name: 'To', value: 'user@example.com' },
            { name: 'Subject', value: 'hello' },
            { name: 'Date', value: 'Sat, 15 Nov 2026 10:00:00 +0000' },
            { name: 'Message-ID', value: '<m1@example.com>' }
          ],
          body: { data: Buffer.from('body').toString('base64url'), size: 4 }
        }
      };
      return { ok: true, raw, email: 'user@example.com' };
    },
    status: () => ({ connected: true, email: 'user@example.com' })
  };
}

const ids = ['m1', 'm2', 'm3', 'm4'];

// ------------------------------------------------------------------- the normal read
section(1, 'a mailbox read returns every message it was asked for');

const fast = createMailService({ gmailFor: () => controller({ ids }) });
const fastResult = await fast.search({ profileId: 'PROFILE-AAAA', filter: 'subject:hello' });
check(fastResult.ok === true, 'the read succeeded', JSON.stringify(fastResult).slice(0, 160));
check(fastResult.messages.length === ids.length, 'with every message', String(fastResult.messages.length));
check(fastResult.messages[0].subject === 'hello', 'normalized through the MIME parser', String(fastResult.messages[0]?.subject));

// ------------------------------------------------------------------- the deadline
section(2, 'a read that cannot finish inside its budget answers mailbox_timeout');

const slow = createMailService({
  gmailFor: () => controller({ ids, perMessageMs: 60 }),
  budgetMs: 20
});
const startedAt = Date.now();
const slowResult = await slow.search({ profileId: 'PROFILE-AAAA', filter: 'subject:hello' });
const elapsed = Date.now() - startedAt;

check(slowResult.ok === false, 'the read is a refusal', JSON.stringify(slowResult).slice(0, 200));
check(slowResult.error === 'mailbox_timeout', 'with mailbox_timeout', String(slowResult.error));
check(Array.isArray(slowResult.messages) === false, 'and it never returns a partial list as success');
check(elapsed < 1500, 'the answer comes from the budget, not from a 60 s wait', `${elapsed} ms`);
check(
  MAILBOX_BUDGET_MS < 60000,
  "the production budget is BELOW the payload's own 60 s request budget",
  `${MAILBOX_BUDGET_MS} ms`
);

// ------------------------------------------------------------- an unreadable message
section(3, 'one unreadable message is REPORTED, not dropped silently');

const partial = createMailService({ gmailFor: () => controller({ ids, failAfter: 2 }) });
const partialResult = await partial.search({ profileId: 'PROFILE-AAAA', filter: 'subject:hello' });
check(partialResult.ok === true, 'the read still succeeds', JSON.stringify(partialResult).slice(0, 160));
check(partialResult.messages.length === 2, 'with the messages it could read', String(partialResult.messages.length));
check(partialResult.unreadable.length === 2, 'and the ones it could not, named', JSON.stringify(partialResult.unreadable));

// ----------------------------------------------------------------- the profile rule
section(4, 'a read with no profile is refused before any Gmail call');

const none = createMailService({ gmailFor: () => controller({ ids }) });
const noProfile = await none.search({ profileId: '', filter: 'subject:hello' });
check(noProfile.ok === false && noProfile.error === 'profile_required', 'profile_required, immediately', JSON.stringify(noProfile));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
