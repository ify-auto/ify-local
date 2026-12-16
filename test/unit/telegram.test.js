/**
 * Unit test: THE TELEGRAM CHANNEL — configuration, manifest events, selection and delivery.
 *
 * WHAT THIS PROVES, in the order the requirements state them:
 *
 *   1. the token and the chat id are validated, and the token is SEALED (never stored in clear text);
 *   2. the public configuration carries a MASKED token and never the value;
 *   3. the available events are the ACTIVE manifest's declarations — nothing hardcoded;
 *   4. a selected event produces exactly one message, an unselected one produces none;
 *   5. a duplicate delivery is refused by the ledger, and an event a manifest no longer declares is
 *      refused even if something emits it (another instance's or a stale event);
 *   6. the message is IFY-branded, states the event, its description, its time and its references,
 *      and contains no token, password, cookie or address;
 *   7. delivery retries are BOUNDED and only for transient failures — a bad token is never retried;
 *   8. a manifest change preserves existing selections, removes stale ones and does not enable new
 *      events;
 *   9. the HTTP routes expose the configuration and the ledger, and never the token;
 *  10. the in-app notification inbox is untouched by all of this.
 *
 * The database is a real temporary SQLite file, the key file is a temporary file, and the Bot API is
 * a fake — no network, no Chrome.
 *
 * Run with: node test/unit/telegram.test.js
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../../src/sqlite/index.js';
import * as settings from '../../src/config/settings.js';
import { createInbox } from '../../src/notifications/inbox.js';
import { createNotificationObserver } from '../../src/notifications/observer.js';
import {
  TELEGRAM_LIMITS,
  chatsOf,
  createTelegramController,
  formatTelegramAlert,
  maskToken,
  normalizeChatId,
  normalizeToken,
  referenceOf,
  telegramEventIdentity
} from '../../src/telegram/controller.js';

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-telegram-'));
const databaseFile = join(scratch, 'local.db');
const keyFile = join(scratch, 'telegram.key');

db.open(databaseFile);

const TOKEN = '123456789:AAH7h2Qk9Lm3Np5Rr8Tt1Vv4Wx6Yz0';
const CHAT = '-1001234567890';

/** A manifest with the declarations a payload would deliver. */
const manifestOf = (events) => ({
  id: 'blsify',
  version: '1.0.0',
  engine: '2.0.0',
  schema: { events },
  pages: []
});

const SLOTS = { type: 'slots', delivery: 'server', description: 'An appointment appeared.' };
const BOOK = { type: 'book', delivery: 'server' };
const ACTIONS = { type: 'actions', delivery: 'local' };

/** A pipeline whose active payload is `manifest`, exactly as `payloads.active()` answers. */
const pipelineOf = (manifest) => ({
  active: () => ({ ok: true, id: manifest.id, version: manifest.version, record: { manifest } })
});

/** A Bot API fake: records every call and answers from a queue of scripted results. */
function fakeBot(answers = null, { updates = [], me = { ok: true, result: { username: 'ify_bot' } } } = {}) {
  const calls = [];
  const queue = Array.isArray(answers) ? [...answers] : null;

  return {
    calls,
    async sendMessage(token, chatId, text) {
      calls.push({ method: 'sendMessage', token, chatId, text });
      if (queue && queue.length > 0) return queue.shift();
      return { ok: true, result: { message_id: 100 + calls.length } };
    },
    async getMe(token) {
      calls.push({ method: 'getMe', token });
      return me;
    },
    async getUpdates(token, options) {
      calls.push({ method: 'getUpdates', token, options });
      return { ok: true, result: updates };
    }
  };
}

/** One Telegram update carrying a chat — the shape `getUpdates` returns. */
const updateOf = (chat, date = 1) => ({ update_id: date, date, message: { message_id: date, date, chat } });

/** A controller over a fresh configuration and a scripted bot. */
function controllerOf(manifest, { bot = fakeBot(), sleep = async () => {} } = {}) {
  settings.remove('telegram');
  db.get().prepare('DELETE FROM telegram_deliveries').run();
  const telegram = createTelegramController({
    payloads: pipelineOf(manifest),
    bot,
    file: keyFile,
    sleep,
    log: { info() {}, warn() {}, problem() {} }
  });
  return { telegram, bot };
}

const SESSION = 'SESS-AB12-CD34-EF56-GH78';

/** Saves the suite's complete configuration into one controller. */
const configured = (telegram) => telegram.save({ botToken: TOKEN, chatId: CHAT });

/** One event emission, as the bridge reports it. */
const emission = (overrides = {}) => ({
  type: 'slots',
  name: 'EVNT-AB12-CD34',
  data: { applicantId: 'APP-9001', password: 'never-send-me', token: 'also-never' },
  sessionId: SESSION,
  executionId: 'RUN-1',
  at: '2026-12-16T10:00:00.000Z',
  ...overrides
});

// ------------------------------------------------------------------ [1] validation
section(1, 'a chat id and a bot token are validated before anything is stored');

{
  check(normalizeChatId('').ok === false && normalizeChatId('').error === 'chat_id_required', 'an empty chat id is refused');
  check(normalizeChatId('@ify_channel').ok === true, 'a public channel name is accepted');
  check(normalizeChatId('-1001234567890').ok === true, 'a negative numeric id (a group) is accepted');
  check(normalizeChatId('123 456').ok === false, 'a chat id with whitespace is refused');
  check(normalizeChatId('someone@example.com').ok === false, 'an email is not a chat id');
  check(normalizeChatId('x'.repeat(TELEGRAM_LIMITS.chatChars + 1)).ok === false, 'an oversized chat id is refused');

  check(normalizeToken(TOKEN).ok === true, 'a BotFather token is accepted');
  check(normalizeToken('not-a-token').ok === false, 'a value without the id:secret shape is refused');
  check(normalizeToken('').ok === false && normalizeToken('').error === 'token_required', 'an empty token is refused');

  const refusal = normalizeToken('bad');
  check(!JSON.stringify(refusal).includes('bad'), 'a refusal never echoes the value it refused');

  check(maskToken(TOKEN).endsWith(TOKEN.slice(-4)), 'the mask ends with the last four characters');
  check(!maskToken(TOKEN).includes(TOKEN.slice(0, 12)), 'the mask never contains the leading characters');
}

// ---------------------------------------------------------------- [2] the configuration
section(2, 'the configuration is saved, updated, sealed, and read back masked');

{
  const { telegram } = controllerOf(manifestOf([SLOTS, BOOK, ACTIONS]));

  const before = telegram.status();
  check(before.configured === false && before.problem === 'not_configured', 'nothing is configured at first');

  const enableFirst = telegram.setEnabled(true);
  check(enableFirst.ok === false && enableFirst.error === 'not_configured', 'enabling before configuring is refused');

  const badChat = telegram.save({ botToken: TOKEN, chatId: 'nope nope' });
  check(badChat.ok === false && badChat.error === 'chat_id_invalid', 'an invalid chat id is refused by the server');

  const missingToken = telegram.save({ chatId: CHAT });
  check(missingToken.ok === false && missingToken.error === 'token_required', 'a configuration needs a token');

  const saved = telegram.save({ botToken: TOKEN, chatId: CHAT });
  check(saved.ok === true, 'a complete configuration is saved');
  check(saved.telegram.configured === true && saved.telegram.chatId === CHAT, 'it reports the chat id');
  check(saved.telegram.tokenMasked?.endsWith(TOKEN.slice(-4)) === true, 'and a masked token');

  // THE TOKEN IS SEALED AT REST, and the public document never carries it.
  const row = db.get().prepare("SELECT value FROM settings WHERE key = 'telegram'").get();
  check(!String(row?.value ?? '').includes(TOKEN), 'the stored settings row does not contain the token');
  check(!JSON.stringify(telegram.status()).includes(TOKEN), 'the public configuration does not contain the token');
  check(!JSON.stringify(saved).includes(TOKEN), 'the save answer does not contain the token');

  // AN UPDATE THAT OMITS THE TOKEN KEEPS THE STORED ONE.
  const updated = telegram.save({ chatId: '@ify_channel' });
  check(updated.ok === true && updated.telegram.chatId === '@ify_channel', 'updating the chat id keeps the token');
  check(updated.telegram.tokenMasked?.endsWith(TOKEN.slice(-4)) === true, 'and the mask still describes it');

  // ATOMIC VALIDATION: a refused update changes nothing.
  const refusedUpdate = telegram.save({ chatId: 'not valid' });
  check(
    refusedUpdate.ok === false && telegram.status().chatId === '@ify_channel',
    'a refused update changes nothing'
  );

  // A missing key file makes the token unreadable — reported, never invented.
  const keyText = readFileSync(keyFile, 'utf8');
  rmSync(keyFile, { force: true });
  const unreadable = telegram.status();
  check(unreadable.tokenReadable === false && unreadable.problem === 'token_unreadable', 'a missing key file is reported');
  writeFileSync(keyFile, keyText, 'utf8');
  check(telegram.status().tokenReadable === true, 'restoring the key file makes it readable again');

  // ENABLING requires a usable configuration.
  const enabled = telegram.setEnabled(true);
  check(enabled.ok === true && enabled.telegram.enabled === true, 'a configured channel can be enabled');
  const disabled = telegram.setEnabled(false);
  check(disabled.ok === true && disabled.telegram.enabled === false, 'and disabled again');
}


// ------------------------------------------------------ [3] the manifest's events
section(3, 'the available events are the ACTIVE manifest declarations — nothing hardcoded');

{
  const { telegram } = controllerOf(manifestOf([SLOTS, BOOK, ACTIONS]));
  const status = telegram.status();

  check(status.events.map((entry) => entry.type).join(',') === 'slots,book,actions', 'the events are the manifest declarations', JSON.stringify(status.events));
  check(status.events[0]?.description === SLOTS.description, 'a declared description is carried');
  check(status.events[1]?.description === null, 'an event with no description carries none, not an invented one');
  check(status.selectedCount === 0 && status.events.every((entry) => entry.selected === false), 'nothing is selected at first');

  const unknown = telegram.selectEvents(['slots', 'from-another-instance']);
  check(unknown.ok === false && unknown.error === 'unknown_event', 'an unknown identifier cannot be selected');
  check(telegram.status().selectedCount === 0, 'and the refused selection changed nothing');

  const selected = telegram.selectEvents(['slots', 'slots', 'book']);
  check(selected.ok === true, 'a selection of declared events is accepted');
  check(selected.telegram.selectedCount === 2, 'duplicate identifiers collapse into one selection');
  check(
    selected.telegram.events.filter((entry) => entry.selected).map((entry) => entry.type).join(',') === 'slots,book',
    'exactly the chosen events are selected'
  );

  const cleared = telegram.selectEvents([]);
  check(cleared.ok === true && cleared.telegram.selectedCount === 0, 'the selection can be emptied');

  const noPayload = createTelegramController({
    payloads: { active: () => ({ ok: false, error: 'payload_unavailable', message: 'not ready' }) },
    bot: fakeBot(),
    file: keyFile,
    sleep: async () => {}
  });
  const unavailable = noPayload.status();
  check(unavailable.eventsAvailable === false && unavailable.events.length === 0, 'a payload that is not ready lists no events');
  check(noPayload.selectEvents(['slots']).ok === false, 'and nothing can be selected from it');
}

// ------------------------------------------------------- [4] delivery and isolation
section(4, 'a selected event is delivered once; unselected, stale and duplicate events are not');

{
  const { telegram, bot } = controllerOf(manifestOf([SLOTS, BOOK]));
  configured(telegram);
  telegram.selectEvents(['slots']);
  telegram.setEnabled(true);

  const first = telegram.noteEvent(emission(), {});
  check(first.ok === true && first.queued === true, 'a selected event is queued for delivery');
  await telegram.idle();

  check(bot.calls.length === 1 && bot.calls[0].method === 'sendMessage', 'exactly one message was sent', String(bot.calls.length));
  const ledger = telegram.deliveries();
  check(ledger.length === 1 && ledger[0].status === 'sent' && ledger[0].type === 'slots', 'the ledger records the delivery');
  check(ledger[0].sessionId === SESSION, 'it carries the session reference');
  check(!JSON.stringify(ledger).includes('never-send-me'), 'the ledger stores no event data');

  const duplicate = telegram.noteEvent(emission(), {});
  check(duplicate.skipped === 'duplicate', 'the same emission delivered twice is recognized');
  await telegram.idle();
  check(bot.calls.length === 1, 'and produces no second message');

  const unselected = telegram.noteEvent(emission({ type: 'book', name: 'EVNT-ZZ99-YY88' }), {});
  check(unselected.skipped === 'not_selected', 'an unselected event produces nothing');
  await telegram.idle();
  check(bot.calls.length === 1, 'and sent no message');

  // AN EVENT THIS MANIFEST DOES NOT DECLARE — a stale emission, or one from another instance that
  // somehow reached this process — is refused before anything is queued.
  const foreign = telegram.noteEvent(emission({ type: 'from-another-instance', name: 'EVNT-FO11-RE12' }), {});
  check(foreign.skipped === 'undeclared', 'an undeclared/foreign event identifier produces nothing');
  await telegram.idle();
  check(bot.calls.length === 1 && telegram.deliveries().length === 1, 'and wrote no ledger row');

  // THE DISABLED CHANNEL SAYS NOTHING.
  telegram.setEnabled(false);
  const disabled = telegram.noteEvent(emission({ type: 'slots', name: 'EVNT-DI33-SA44' }), {});
  check(disabled.skipped === 'disabled', 'a disabled channel sends nothing');
  await telegram.idle();
  check(bot.calls.length === 1, 'and no message was sent');

  // A DIFFERENT EMISSION of the same type is a new message (the name is the identity).
  telegram.setEnabled(true);
  telegram.noteEvent(emission({ name: 'EVNT-NE55-WW66' }), {});
  await telegram.idle();
  check(bot.calls.length === 2, 'a new emission of the same type is delivered');
}


// ------------------------------------------------------------- [5] the message itself
section(5, 'the message is IFY-branded and carries no secret');

{
  const { telegram, bot } = controllerOf(manifestOf([SLOTS]));
  configured(telegram);
  telegram.selectEvents(['slots']);
  telegram.setEnabled(true);
  telegram.noteEvent(emission(), {});
  await telegram.idle();

  const text = bot.calls[0]?.text ?? '';
  check(text.startsWith('IFY ALERT'), 'it starts with the IFY heading', text);
  check(text.includes('Event: slots'), 'it names the manifest event');
  check(text.includes('Description: An appointment appeared.'), "it states the declaration's description");
  check(text.includes('Time: 2026-12-16T10:00:00.000Z'), 'it states the event timestamp');
  check(text.includes(`Session: ${SESSION}`), 'it states the session reference');
  check(text.includes('Reference: APP-9001'), 'it states the applicant reference');
  check(text.includes('Source: IFY Local Server'), 'it names this server as the source');
  check(!text.includes('never-send-me') && !text.includes('also-never'), 'it carries no event data');
  check(!text.includes(TOKEN), 'it contains no bot token');
  check(!text.includes('@'), 'it contains no address');

  const noDescription = formatTelegramAlert({
    declaration: { type: 'book', description: null },
    event: emission({ type: 'book' })
  });
  check(
    noDescription.includes('Event: book') && !noDescription.includes('Description:'),
    'a declaration with no description adds no Description line'
  );

  check(referenceOf({ email: 'person@example.com' }) === null, 'an address is never published as a reference');
  check(referenceOf({ applicantId: 'APP-1' }) === 'APP-1', 'an allowlisted reference is used');
  check(referenceOf({ applicantId: 'has space' }) === null, 'a reference with whitespace is ignored');
  check(referenceOf({ password: 'secret' }) === null, 'a secret-looking field is never a reference');

  const identity = telegramEventIdentity(emission(), {});
  check(identity === telegramEventIdentity(emission(), {}), 'an event identity is stable');
  check(
    identity !== telegramEventIdentity(emission({ name: 'EVNT-OT77-HE88' }), {}),
    'a different emission has a different identity'
  );
}


// --------------------------------------------------------------- [6] retries are bounded
section(6, 'transient failures retry with a bound; a bad token or chat is never retried');

{
  const transient = [
    { ok: false, error: 'telegram_network', retryable: true, status: 500, message: 'Telegram is unavailable.' },
    { ok: false, error: 'telegram_network', retryable: true, status: 0, message: 'Telegram could not be reached.' }
  ];
  const scripted = fakeBot(transient);
  const { telegram } = controllerOf(manifestOf([SLOTS]), { bot: scripted });
  configured(telegram);
  telegram.selectEvents(['slots']);
  telegram.setEnabled(true);
  telegram.noteEvent(emission(), {});
  await telegram.idle();

  check(scripted.calls.length === 3, 'two transient failures are retried up to the bound', String(scripted.calls.length));
  const recovered = telegram.deliveries()[0];
  check(
    recovered?.status === 'sent' && recovered?.attempts === 3,
    'the delivery succeeds and records its attempts',
    JSON.stringify(recovered)
  );

  const authBot = fakeBot([
    { ok: false, error: 'telegram_authentication', retryable: false, status: 401, message: 'Unauthorized' }
  ]);
  const { telegram: authTelegram } = controllerOf(manifestOf([SLOTS]), { bot: authBot });
  configured(authTelegram);
  authTelegram.selectEvents(['slots']);
  authTelegram.setEnabled(true);
  authTelegram.noteEvent(emission(), {});
  await authTelegram.idle();

  check(authBot.calls.length === 1, 'a bad token is NOT retried', String(authBot.calls.length));
  const failedRow = authTelegram.deliveries()[0];
  check(
    failedRow?.status === 'failed' && failedRow?.error === 'telegram_authentication',
    'and the failure is recorded',
    JSON.stringify(failedRow)
  );

  // The worst case: every attempt transient, so the bound is what stops it.
  const down = [
    { ok: false, error: 'telegram_network', retryable: true, status: 503, message: 'unavailable' },
    { ok: false, error: 'telegram_network', retryable: true, status: 503, message: 'unavailable' },
    { ok: false, error: 'telegram_network', retryable: true, status: 503, message: 'unavailable' }
  ];
  const alwaysDown = fakeBot(down);
  const { telegram: downTelegram } = controllerOf(manifestOf([SLOTS]), { bot: alwaysDown });
  configured(downTelegram);
  downTelegram.selectEvents(['slots']);
  downTelegram.setEnabled(true);
  downTelegram.noteEvent(emission(), {});
  await downTelegram.idle();

  check(
    alwaysDown.calls.length === TELEGRAM_LIMITS.maxAttempts,
    'delivery stops at the attempt bound',
    String(alwaysDown.calls.length)
  );
  check(downTelegram.deliveries()[0]?.status === 'failed', 'and the ledger says it failed');
}

// ------------------------------------------------------ [7] a manifest change synchronizes
section(7, 'a new active manifest keeps valid selections, removes stale ones, and enables nothing');

{
  let active = manifestOf([SLOTS, BOOK]);
  const mutable = createTelegramController({
    payloads: { active: () => ({ ok: true, id: 'blsify', version: '2.0.0', record: { manifest: active } }) },
    file: keyFile,
    bot: fakeBot(),
    sleep: async () => {}
  });
  configured(mutable);
  mutable.selectEvents(['slots', 'book']);
  check(mutable.status().selectedCount === 2, 'two events are selected on the first manifest');

  active = manifestOf([SLOTS, ACTIONS]);
  const after = mutable.status();
  check(after.events.map((entry) => entry.type).join(',') === 'slots,actions', 'the event list follows the new manifest');
  check(after.events.find((entry) => entry.type === 'slots')?.selected === true, 'a selection that still exists is preserved');
  check(after.events.find((entry) => entry.type === 'actions')?.selected === false, 'a newly declared event is NOT enabled automatically');
  check(after.selectedCount === 1, 'the removed event is no longer selected');

  const storedRow = db.get().prepare("SELECT value FROM settings WHERE key = 'telegram'").get();
  const stored = JSON.parse(storedRow.value);
  check(
    Array.isArray(stored.events) && stored.events.join(',') === 'slots',
    'and the stale identifier is removed from the stored selection',
    JSON.stringify(stored.events)
  );

  check(mutable.sync().ok === true, 'sync() answers');

  active = manifestOf([]);
  const empty = mutable.status();
  check(empty.selectedCount === 0 && empty.events.length === 0, 'a manifest with no events leaves nothing selected');

  const unknown = mutable.selectEvents(['book']);
  check(unknown.ok === false, 'a removed event cannot be selected again');
  const delivery = mutable.noteEvent(emission({ type: 'book' }), {});
  check(delivery.skipped === 'undeclared', 'and cannot trigger an alert');

  // A payload that is momentarily unavailable must NOT be read as "these events are gone".
  active = manifestOf([SLOTS, BOOK]);
  configured(mutable);
  mutable.selectEvents(['slots']);
  const offline = createTelegramController({
    payloads: { active: () => ({ ok: false, error: 'payload_unavailable', message: 'not ready' }) },
    file: keyFile,
    bot: fakeBot(),
    sleep: async () => {}
  });
  const offlineStatus = offline.status();
  check(offlineStatus.eventsAvailable === false, 'an unavailable payload is reported as such');
  check(offlineStatus.selectedCount === 1, 'and its selection is preserved, not wiped', String(offlineStatus.selectedCount));
  const storedAfter = JSON.parse(db.get().prepare("SELECT value FROM settings WHERE key = 'telegram'").get().value);
  check(storedAfter.events.join(',') === 'slots', 'the stored selection is untouched', JSON.stringify(storedAfter.events));
}


// ------------------------------------------------------------- [8] the connection test
section(8, 'the connection test reports what Telegram actually said');

{
  const bot = fakeBot();
  const { telegram } = controllerOf(manifestOf([SLOTS]), { bot });

  const unconfigured = await telegram.test();
  check(unconfigured.ok === false && unconfigured.error === 'telegram_configuration', 'testing before configuring is a configuration error');

  configured(telegram);
  const passed = await telegram.test();
  check(passed.ok === true && passed.code === 'telegram_delivered', 'a delivered test message is a success');
  check(bot.calls.at(-1)?.method === 'sendMessage' && bot.calls.at(-1)?.chatId === CHAT, 'it is sent to the configured chat');
  check(bot.calls.at(-1)?.text.includes('test message'), 'and it is a test message');
  check(!bot.calls.at(-1)?.text.includes(TOKEN), 'the test message carries no token');
  check(telegram.status().lastTest?.ok === true, 'the result is recorded for the next page load');

  // AN ANSWER WITHOUT A MESSAGE ID IS NOT A CONFIRMED DELIVERY.
  const noId = fakeBot([{ ok: true, result: {} }]);
  const second = controllerOf(manifestOf([SLOTS]), { bot: noId });
  configured(second.telegram);
  const unconfirmed = await second.telegram.test();
  check(unconfirmed.ok === false && unconfirmed.error === 'telegram_delivery', 'no message id means no confirmed delivery');

  // A REFUSED TOKEN IS AN AUTHENTICATION ERROR, not a delivery failure.
  const authFail = fakeBot([
    { ok: false, error: 'telegram_authentication', retryable: false, status: 401, message: 'Unauthorized' }
  ]);
  const third = controllerOf(manifestOf([SLOTS]), { bot: authFail });
  configured(third.telegram);
  const auth = await third.telegram.test();
  check(auth.ok === false && auth.error === 'telegram_authentication', 'a refused token is reported as authentication');
  check(third.telegram.status().lastTest?.ok === false, 'and the failure is recorded');
}


// ------------------------------------------------------------------- [9] the HTTP routes
section(9, 'the local API exposes the configuration and the ledger, never the token');

{
  const { createLocalServer } = await import('../../src/server.js');
  const quiet = { info() {}, warn() {}, problem() {}, error() {} };

  const bot = fakeBot();
  const { telegram } = controllerOf(manifestOf([SLOTS, BOOK]), { bot });
  configured(telegram);
  telegram.selectEvents(['slots']);
  telegram.setEnabled(true);

  const port = 4652;
  const server = createLocalServer({ app: { telegram }, port, log: quiet });
  const listener = server.listen(port, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  const base = `http://127.0.0.1:${port}`;
  const jsonHeaders = { 'Content-Type': 'application/json' };

  try {
    const statusResponse = await fetch(`${base}/api/telegram`);
    const statusBody = await statusResponse.json();
    check(statusResponse.status === 200 && statusBody.ok === true, 'GET /api/telegram answers');
    check(
      statusBody.telegram?.configured === true && statusBody.telegram?.enabled === true,
      'with the configuration and the enabled state'
    );
    check(statusBody.telegram?.tokenMasked?.endsWith(TOKEN.slice(-4)) === true, 'and a masked token');
    check(!JSON.stringify(statusBody).includes(TOKEN), 'the answer never contains the token');

    const saveBody = await fetch(`${base}/api/telegram`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ chatId: '@ify_channel' })
    }).then((response) => response.json());
    check(saveBody.ok === true && saveBody.telegram?.chatId === '@ify_channel', 'POST /api/telegram updates the chat id');
    check(!JSON.stringify(saveBody).includes(TOKEN), 'and still never returns the token');

    const invalidBody = await fetch(`${base}/api/telegram`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ chatId: 'not a chat id' })
    }).then((response) => response.json());
    check(invalidBody.ok === false && invalidBody.error === 'chat_id_invalid', 'an invalid chat id is a reported result');

    const eventsBody = await fetch(`${base}/api/telegram/events`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ events: ['book'] })
    }).then((response) => response.json());
    check(eventsBody.ok === true && eventsBody.telegram?.selectedCount === 1, 'PUT /api/telegram/events saves a selection');

    const badEvent = await fetch(`${base}/api/telegram/events`, {
      method: 'PUT',
      headers: jsonHeaders,
      body: JSON.stringify({ events: ['from-another-instance'] })
    }).then((response) => response.json());
    check(badEvent.ok === false && badEvent.error === 'unknown_event', 'an unknown event is refused by name');

    const testBody = await fetch(`${base}/api/telegram/test`, {
      method: 'POST',
      headers: jsonHeaders,
      body: '{}'
    }).then((response) => response.json());
    check(testBody.ok === true && testBody.code === 'telegram_delivered', 'POST /api/telegram/test reports the real result');

    const offBody = await fetch(`${base}/api/telegram`, {
      method: 'PATCH',
      headers: jsonHeaders,
      body: JSON.stringify({ enabled: false })
    }).then((response) => response.json());
    check(offBody.ok === true && offBody.telegram?.enabled === false, 'PATCH /api/telegram disables delivery');

    const ledger = await fetch(`${base}/api/telegram/deliveries`).then((response) => response.json());
    check(ledger.ok === true && Array.isArray(ledger.deliveries), 'GET /api/telegram/deliveries lists the ledger');
    check(!JSON.stringify(ledger).includes(TOKEN), 'the ledger never contains the token');
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
}


// ------------------------------------------------------ [10] the inbox stays independent
section(10, 'the existing in-app notification inbox is untouched by the Telegram channel');

{
  db.get().prepare('DELETE FROM telegram_deliveries').run();
  const { telegram } = controllerOf(manifestOf([SLOTS]));
  configured(telegram);
  telegram.selectEvents(['slots']);
  telegram.setEnabled(true);

  const observer = createNotificationObserver();
  const inbox = createInbox({ observer });
  const saved = inbox.receive({
    id: 'NTF-TELEGRAM-INDEPENDENCE',
    event: 'payload.updated',
    title: 'Appointment found',
    message: 'A matching appointment was found.',
    at: new Date().toISOString()
  });

  check(saved.ok === true && saved.saved === true, 'an in-app notification is still stored');
  check(telegram.deliveryCount() === 0, 'and it creates no Telegram delivery');
  observer.close();
}

// ------------------------------------------- [11] the bridge feeds the channel from real events
section(11, 'an event accepted through the content bridge is offered to Telegram once');

{
  const { createSessionBridge } = await import('../../src/browser/bridge.js');
  const notes = [];
  const quiet = { info() {}, warn() {}, problem() {} };
  const manifest = manifestOf([SLOTS]);

  const buildBridge = (dispatch) =>
    createSessionBridge({
      sessionId: SESSION,
      token: 'bridge-token',
      frame: () => ({ tabId: 1, frameId: 0 }),
      page: () => ({ id: 'IFY-PAGE' }),
      dataScope: { forSession: () => ({ ok: true, controller: { get: async () => ({ ok: true, value: null }) } }) },
      events: { dispatch },
      telegram: {
        noteEvent: (event, context) => {
          notes.push({ event, context });
          return { ok: true, queued: true };
        }
      },
      sessions: { pageNavigation: async () => ({ ok: true }) },
      payloads: { active: () => ({ ok: true, id: 'blsify', version: '1.0.0', record: { manifest } }) },
      authorized: () => ({ ok: true }),
      ops: {},
      log: quiet
    });

  const accepted = buildBridge(async () => ({ ok: true, type: 'slots', delivery: 'server', event: { id: 'EVT-1' } }));
  const answer = await accepted.request(
    {},
    {
      token: 'bridge-token',
      use: 'event.send',
      payload: { type: 'slots', name: 'EVNT-AB12-CD34', data: { applicantId: 'APP-7' } },
      url: 'https://morocco.blsinternational.com/appointment'
    }
  );

  check(answer.ok === true && answer.data?.ok === true, 'the dispatch answer is returned unchanged', JSON.stringify(answer));
  check(notes.length === 1, 'the accepted event was offered to Telegram once', String(notes.length));
  check(notes[0]?.event?.type === 'slots' && notes[0]?.event?.name === 'EVNT-AB12-CD34', 'with the event the payload emitted');
  check(notes[0]?.event?.sessionId === SESSION, 'and the session this local server owns');
  check(notes[0]?.event?.data?.applicantId === 'APP-7', 'and its data (for the reference allowlist, not for the message body)');

  // A REFUSED EVENT IS NOT AN ALERT. The dispatch refuses it, so nothing is offered.
  const refusedBridge = buildBridge(async () => ({ ok: false, error: 'undeclared_event_type', message: 'not declared' }));
  const refusedAnswer = await refusedBridge.request(
    {},
    {
      token: 'bridge-token',
      use: 'event.send',
      payload: { type: 'from-another-instance', name: 'EVNT-FO11-RE12', data: {} },
      url: 'https://morocco.blsinternational.com/appointment'
    }
  );
  check(refusedAnswer.ok === false, 'the refusal is returned unchanged');
  check(notes.length === 1, 'and no alert was offered for it');
}

// ---------------------------------- [12] an unresolvable chat is a configuration error
section(12, 'a chat Telegram cannot resolve is reported as a configuration error, with the remedy');

{
  const { classifyTelegramFailure, createTelegramBot } = await import('../../src/telegram/bot.js');

  const missingChat = classifyTelegramFailure({ status: 400, description: 'Bad Request: chat not found' });
  check(missingChat.error === 'telegram_configuration', 'a chat Telegram cannot resolve is a configuration error', JSON.stringify(missingChat));
  check(missingChat.retryable === false, 'and it is never retried');

  check(
    classifyTelegramFailure({ status: 403, description: 'Forbidden: bot was blocked by the user' }).error === 'telegram_delivery',
    'a bot blocked by the user is a delivery refusal'
  );
  check(
    classifyTelegramFailure({ status: 401, description: 'Unauthorized' }).error === 'telegram_authentication',
    'a refused token is authentication'
  );
  const transient = classifyTelegramFailure({ status: 503 });
  check(transient.error === 'telegram_network' && transient.retryable === true, 'a server fault is a transient network failure');

  // THE SENTENCE AN OPERATOR READS. It must say what a PERSONAL chat needs (a numeric id, after
  // Start) and what a CHANNEL needs (the bot added as a member/administrator).
  const bot = createTelegramBot({
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), {
        status: 400,
        headers: { 'content-type': 'application/json' }
      })
  });
  const answer = await bot.sendMessage('123456789:TOKEN-NEVER-SHOWN', '@someone', 'hello');
  check(answer.ok === false && answer.error === 'telegram_configuration', 'the client classifies it without retrying');
  check(/numeric id/i.test(answer.message), 'the message says a personal chat uses its numeric id', answer.message);
  check(/Start/i.test(answer.message), 'and that the bot must be started first');
  check(/administrator/i.test(answer.message), 'and what a channel needs');
  check(!answer.message.includes('123456789:TOKEN-NEVER-SHOWN'), 'the message never contains the token');
}

// ------------------------- [13] the chat is found automatically (no id is ever typed)
section(13, 'after the user presses Start, the server discovers and stores the private chat id');

{
  // A TOKEN WITHOUT A CHAT IS SAVED, and reported as waiting for a chat — never as "invalid".
  const bot = fakeBot(null, { updates: [] });
  const { telegram } = controllerOf(manifestOf([SLOTS]), { bot });
  const saved = telegram.save({ botToken: TOKEN });
  check(saved.ok === true && saved.telegram.chatLinked === false, 'a token can be saved before any chat exists');
  check(saved.telegram.problem === 'chat_not_linked', 'and the configuration says the chat is not linked yet');
  check(telegram.setEnabled(true).ok === false, 'enabling waits for a chat');

  const none = await telegram.discoverChat({});
  check(none.ok === false && none.error === 'telegram_no_chat', 'a lookup before Start is reported as "no chat yet"');
  check(none.message.includes('@ify_bot'), 'the message names the bot to open', none.message);
  check(/Start/.test(none.message), 'and says to press Start');
  check(telegram.status().botUsername === 'ify_bot', 'the bot username is remembered for those instructions');

  // THE USER PRESSES START: one private chat appears, and it is linked by itself.
  const linked = controllerOf(manifestOf([SLOTS]), {
    bot: fakeBot(null, {
      updates: [updateOf({ id: 7347973675, type: 'private', first_name: 'Nightmare', username: 'ntmr_eclps' }, 10)]
    })
  });
  linked.telegram.save({ botToken: TOKEN });
  const found = await linked.telegram.discoverChat({});
  check(found.ok === true && found.linked === true, 'one chat is linked automatically');

  const status = linked.telegram.status();
  check(status.chatLinked === true && status.chatId === '7347973675', 'the numeric id is stored by the server, not typed', String(status.chatId));
  check(status.chatLabel === 'Nightmare' && status.chatType === 'private', 'with the name the user sees in Telegram');
  check(status.configured === true && status.problem === null, 'and the configuration is usable');
  check(linked.telegram.setEnabled(true).ok === true, 'enabling now works');

  const tested = await linked.telegram.test();
  check(tested.ok === true, 'the discovered chat receives the test message');

  // SEVERAL CHATS: the most recently active is linked; the others are offered BY NAME.
  const multiple = fakeBot(null, {
    updates: [
      updateOf({ id: 7347973675, type: 'private', first_name: 'Nightmare', username: 'ntmr_eclps' }, 30),
      updateOf({ id: -1001234567890, type: 'channel', title: 'IFY Alerts', username: 'ify_alerts' }, 20)
    ]
  });
  const many = controllerOf(manifestOf([SLOTS]), { bot: multiple });
  many.telegram.save({ botToken: TOKEN });
  const auto = await many.telegram.discoverChat({});
  check(auto.ok === true && auto.chat.id === '7347973675', 'the most recently active chat is linked');
  check(
    auto.candidates.length === 2 && auto.candidates[1].title === 'IFY Alerts',
    'and the others are offered by name',
    JSON.stringify(auto.candidates)
  );

  const switched = await many.telegram.discoverChat({ chatId: '-1001234567890' });
  check(
    switched.ok === true && switched.telegram.chatId === '-1001234567890',
    'a named candidate can be chosen without typing an id'
  );

  // A REFUSED TOKEN LINKS NOTHING.
  const refused = controllerOf(manifestOf([SLOTS]), {
    bot: fakeBot(null, {
      me: { ok: false, error: 'telegram_authentication', message: 'Telegram refused the bot token.' }
    })
  });
  refused.telegram.save({ botToken: TOKEN });
  const notLinked = await refused.telegram.discoverChat({});
  check(
    notLinked.ok === false && notLinked.error === 'telegram_authentication',
    'an invalid bot token is refused before anything is linked'
  );
  check(refused.telegram.status().chatLinked === false, 'and no chat was stored');

  // ONLY CHAT METADATA LEAVES AN UPDATE.
  const chats = chatsOf([updateOf({ id: 77, type: 'private', first_name: 'A', last_name: 'B', username: 'ab' }, 5)]);
  check(chats.length === 1 && chats[0].id === '77' && chats[0].title === 'A B', 'a chat is described by its own name');
  check(!JSON.stringify(chats).includes('message_id'), 'no message content is carried into a candidate');
  check(chatsOf([{ update_id: 1, message: { chat: { id: -5, type: 'group', title: 'Team' } } }])[0]?.title === 'Team', 'a group keeps its title');

  // A DIFFERENT BOT CANNOT KEEP THE OLD CHAT.
  const clearing = controllerOf(manifestOf([SLOTS]), { bot: fakeBot() });
  clearing.telegram.save({ botToken: TOKEN, chatId: CHAT });
  check(clearing.telegram.status().chatLinked === true, 'a manual destination is linked');
  const replaced = clearing.telegram.save({ botToken: '987654321:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB' });
  check(replaced.ok === true && replaced.telegram.chatLinked === false, 'a new token forgets the old chat');
}

db.close();
rmSync(scratch, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

