/**
 * Unit test: THE FIRST-TIME TELEGRAM SETUP.
 *
 * WHAT THIS PROVES:
 *   1. `ify_########_bot` always has exactly eight digits and keeps leading zeros; regeneration works;
 *   2. a token is proven by `getMe` BEFORE it is stored, and a refusal stores nothing;
 *   3. the token must belong to the bot Telegram reports;
 *   4. branding runs one operation at a time, remembers successes, and a retry re-sends only failures;
 *   5. the chat is captured only from a PRIVATE `/start`; group commands are ignored; a repeat does not
 *      duplicate the configuration;
 *   6. the final message must be confirmed by Telegram; failure leaves setup at the test step;
 *   7. a configured bot bypasses the wizard, and disconnect removes the token and chat but keeps events;
 *   8. no token reaches the onboarding document, the settings row in clear text, or the page.
 *
 * The database is a temporary SQLite file, the key file is temporary, and the Bot API is a fake.
 *
 * Run with: node test/unit/telegram-onboarding.test.js
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as db from '../../src/sqlite/index.js';
import * as settings from '../../src/config/settings.js';
import { createTelegramController } from '../../src/telegram/controller.js';
import {
  ONBOARDING_SCREENS,
  ONBOARDING_STATES,
  createTelegramOnboarding,
  isPrivateStart,
  telegramUsernameOf
} from '../../src/telegram/onboarding.js';
import { createTelegramBot } from '../../src/telegram/bot.js';
import { createUpdateGate } from '../../src/telegram/update-gate.js';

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

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(here, '..', '..');
const scratch = mkdtempSync(join(tmpdir(), 'ify-onboarding-'));
const databaseFile = join(scratch, 'local.db');
const keyFile = join(scratch, 'telegram.key');

db.open(databaseFile);

const TOKEN = '123456789:AAH7h2Qk9Lm3Np5Rr8Tt1Vv4Wx6Yz0';
const BOT_ID = 123456789;
const CHAT_ID = 7347973675;

const MANIFEST = {
  id: 'blsify',
  version: '1.0.0',
  schema: { events: [{ type: 'slots', delivery: 'server', description: 'An appointment appeared.' }] },
  pages: []
};

/** A pipeline whose active payload is MANIFEST. */
const pipeline = {
  active: () => ({ ok: true, id: MANIFEST.id, version: MANIFEST.version, record: { manifest: MANIFEST } })
};

/** A private `/start` update. */
const startUpdate = (chat = CHAT_ID, updateId = 10) => ({
  update_id: updateId,
  message: {
    message_id: updateId,
    date: updateId,
    text: '/start',
    from: { id: chat, is_bot: false, first_name: 'Ada', username: 'ada' },
    chat: { id: chat, type: 'private', first_name: 'Ada', username: 'ada' }
  }
});


/**
 * A Bot API fake. Every scripted failure is consumed from its own queue, so one suite can make the
 * photo fail once and then succeed without affecting the name.
 */
function fakeBot({ me = null, updates = [], photo = [], send = [] } = {}) {
  const calls = [];
  const queues = { photo: [...photo], send: [...send] };
  const meAnswer = me ?? {
    ok: true,
    result: { id: BOT_ID, is_bot: true, first_name: 'IFY Notifications', username: 'ify_00000000_bot' }
  };

  const answer = (queue, fallback) => {
    if (!Array.isArray(queue) || queue.length === 0) return fallback;
    return queue.shift();
  };

  return {
    calls,
    updates,
    async getMe(token) {
      calls.push({ method: 'getMe', token });
      return typeof meAnswer === 'function' ? meAnswer(token) : meAnswer;
    },
    async getUpdates(token, options) {
      calls.push({ method: 'getUpdates', token, options });
      return { ok: true, result: Array.isArray(this.updates) ? this.updates.splice(0) : [] };
    },
    async setMyName(token, name) {
      calls.push({ method: 'setMyName', token, name });
      return { ok: true, result: true };
    },
    async setMyDescription(token, description) {
      calls.push({ method: 'setMyDescription', token, description });
      return { ok: true, result: true };
    },
    async setMyShortDescription(token, short) {
      calls.push({ method: 'setMyShortDescription', token, short });
      return { ok: true, result: true };
    },
    async setMyProfilePhoto(token, file) {
      calls.push({ method: 'setMyProfilePhoto', token, file });
      return answer(queues.photo, { ok: true, result: true });
    },
    async sendMessage(token, chatId, text) {
      calls.push({ method: 'sendMessage', token, chatId, text });
      return answer(queues.send, { ok: true, result: { message_id: 501 } });
    }
  };
}

/** A fresh database row, controller and onboarding service over one fake bot. */
function setup({ bot = fakeBot(), digits = () => '00000000', gate = createUpdateGate() } = {}) {
  settings.remove('telegram');
  db.get().prepare('DELETE FROM telegram_deliveries').run();
  const telegram = createTelegramController({
    payloads: pipeline,
    bot,
    file: keyFile,
    gate,
    sleep: async () => {},
    log: { info() {}, warn() {}, problem() {} }
  });
  const onboarding = createTelegramOnboarding({
    bot,
    file: keyFile,
    gate,
    digits,
    refreshBot: () => telegram.refreshBot(),
    disconnect: () => telegram.disconnect(),
    log: { info() {}, warn() {}, problem() {} }
  });
  return { telegram, onboarding, bot };
}

/** Connects and brands a bot completely, as the wizard does by the end of screen 4. */
async function connected({ bot = fakeBot(), digits = () => '00000000' } = {}) {
  const built = setup({ bot, digits });
  built.onboarding.start();
  const answer = await built.onboarding.connect(TOKEN);
  if (answer.ok === true) await built.onboarding.brand('all');
  return built;
}


// ------------------------------------------------------------------ [1] the username
section(1, 'the suggested username is ify_########_bot, with leading zeros preserved');

{
  check(telegramUsernameOf('00000000') === 'ify_00000000_bot', 'all-zero digits stay eight digits');
  check(telegramUsernameOf('04281639') === 'ify_04281639_bot', 'leading zeros are preserved');
  check(telegramUsernameOf('99999999') === 'ify_99999999_bot', 'the largest eight digits are accepted');
  check(/^ify_\d{8}_bot$/.test(telegramUsernameOf('00518427')), 'the shape is exactly eight digits');

  const { onboarding } = setup({ digits: () => '00000000' });
  check(onboarding.status().state === ONBOARDING_STATES.NOT_CONFIGURED, 'nothing is configured at first');
  check(onboarding.status().required === true, 'so setup is required');

  const started = onboarding.start();
  check(started.ok === true && started.onboarding.state === ONBOARDING_STATES.CREATING, 'start enters the creating state');
  check(started.onboarding.screen === ONBOARDING_SCREENS.USERNAME, 'on the username screen');
  check(started.onboarding.suggestedUsername === 'ify_00000000_bot', 'with the generated suggestion');

  const resumed = onboarding.start();
  check(resumed.onboarding.suggestedUsername === 'ify_00000000_bot', 'resuming keeps the same suggestion');

  let counter = 0;
  const sequence = setup({ digits: () => ((counter += 1) === 1 ? '00000000' : '04281639') });
  sequence.onboarding.start();
  const next = sequence.onboarding.start({ regenerate: true });
  check(next.onboarding.suggestedUsername === 'ify_04281639_bot', 'regeneration consumes a new number', next.onboarding.suggestedUsername);

  // A REFRESH RESUMES WHERE THE USER LEFT OFF: a second service over the same row reads the screen.
  sequence.onboarding.advance(2);
  const reloaded = createTelegramOnboarding({
    bot: sequence.bot,
    file: keyFile,
    gate: createUpdateGate(),
    digits: () => '11111111'
  });
  check(reloaded.status().screen === ONBOARDING_SCREENS.CREATE, 'a fresh service resumes on the saved screen');
  check(reloaded.status().suggestedUsername === 'ify_04281639_bot', 'without consuming a new username');
}

// --------------------------------------------------------- [2] token proof and storage
section(2, 'a token is proven by getMe before it is stored; a refusal stores nothing');

{
  const bot = fakeBot({ me: { ok: false, error: 'telegram_authentication', message: 'Unauthorized' } });
  const { onboarding } = setup({ bot });
  onboarding.start();

  const refused = await onboarding.connect('123456789:NOT-THE-REAL-SECRET');
  check(refused.ok === false && refused.error === 'telegram_authentication', 'a refused token is reported');
  check(onboarding.status().tokenStored === false, 'and nothing is stored');
  check(onboarding.status().state === ONBOARDING_STATES.ERROR, 'the state says it needs attention');
  check(onboarding.status().suggestedUsername === 'ify_00000000_bot', 'the onboarding progress is preserved');
  check(!JSON.stringify(refused).includes('NOT-THE-REAL-SECRET'), 'the refusal never echoes the token');

  const shape = await onboarding.connect('not-a-token');
  check(shape.ok === false && shape.error === 'token_invalid', 'a malformed token is refused before any request');

  // THE VALIDATING STATE IS AUTHORITATIVE WHILE THE NETWORK CALL IS OPEN.
  let releaseMe = null;
  const slow = setup({ bot: fakeBot({ me: () => new Promise((resolve) => { releaseMe = resolve; }) }) });
  slow.onboarding.start();
  const pending = slow.onboarding.connect(TOKEN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  check(slow.onboarding.status().state === ONBOARDING_STATES.VALIDATING, 'the state is validating during getMe');
  releaseMe({ ok: true, result: { id: BOT_ID, is_bot: true, first_name: 'IFY Notifications', username: 'ify_00000000_bot' } });
  await pending;
  check(slow.onboarding.status().state === ONBOARDING_STATES.BRANDING, 'and becomes branding when it succeeds');

  const mismatchBot = fakeBot({
    me: { ok: true, result: { id: 999999999, is_bot: true, username: 'another_bot' } }
  });
  const mismatch = setup({ bot: mismatchBot });
  mismatch.onboarding.start();
  const cross = await mismatch.onboarding.connect(TOKEN);
  check(cross.ok === false && cross.error === 'telegram_bot_mismatch', 'a token naming another bot is refused');
  check(mismatch.onboarding.status().tokenStored === false, 'and that token is not stored');

  const notBot = setup({
    bot: fakeBot({ me: { ok: true, result: { id: BOT_ID, is_bot: false, username: 'a_person' } } })
  });
  notBot.onboarding.start();
  const person = await notBot.onboarding.connect(TOKEN);
  check(person.ok === false && person.error === 'telegram_not_a_bot', 'a token for a human account is refused');

  const good = setup();
  good.onboarding.start();
  const accepted = await good.onboarding.connect(TOKEN);
  check(accepted.ok === true && accepted.bot.username === 'ify_00000000_bot', 'a valid token identifies the bot');
  check(good.onboarding.status().tokenStored === true && good.onboarding.status().tokenReadable === true, 'and is sealed and readable');
  check(good.onboarding.status().state === ONBOARDING_STATES.BRANDING, 'the next state is branding');
  check(good.onboarding.status().screen === ONBOARDING_SCREENS.BRANDING, 'on the branding screen');
  check(!JSON.stringify(good.onboarding.status()).includes(TOKEN), 'the onboarding document never contains the token');
  check(!String(settings.read('telegram')?.tokenCipher ?? '').includes(TOKEN), 'the stored row does not contain the token in clear text');

  // A DELETED KEY FILE IS A TOKEN PROBLEM: resume on step 3, not at BotFather.
  const keyText = readFileSync(keyFile, 'utf8');
  rmSync(keyFile, { force: true });
  const lostKey = createTelegramOnboarding({ bot: fakeBot(), file: keyFile });
  const resumed = lostKey.start();
  check(resumed.ok === true && resumed.onboarding.screen === ONBOARDING_SCREENS.TOKEN, 'an unreadable token resumes at the token step');
  check(resumed.onboarding.error?.step === 'token', 'and names the token as the problem');
  writeFileSync(keyFile, keyText, 'utf8');
}


// ------------------------------------------------------------ [3] branding, verified
section(3, 'branding runs every operation, remembers successes and retries only failures');

{
  const bot = fakeBot({
    photo: [{ ok: false, error: 'telegram_network', retryable: true, status: 500, message: 'Telegram is unavailable.' }]
  });
  const { onboarding } = setup({ bot });
  onboarding.start();
  await onboarding.connect(TOKEN);

  const applied = await onboarding.brand('all');
  check(applied.ok === false && applied.failed.includes('photo'), 'a failed photo is named', JSON.stringify(applied.failed));
  check(onboarding.status().steps.name?.ok === true, 'the name succeeded');
  check(onboarding.status().steps.photo?.ok === false, 'the photo did not');
  check(onboarding.status().state === ONBOARDING_STATES.ERROR, 'the state reports the failure');
  check(onboarding.status().branding.failed.includes('photo'), 'the document names the failed operation');
  check(onboarding.status().screen === ONBOARDING_SCREENS.BRANDING, 'and the wizard stays on branding');

  const callsBefore = bot.calls.filter((call) => call.method === 'setMyName').length;
  const retry = await onboarding.brand('photo');
  check(retry.ok === true, 'retrying the photo completes the profile');
  check(
    bot.calls.filter((call) => call.method === 'setMyName').length === callsBefore,
    'the successful name was NOT sent again'
  );
  check(onboarding.status().state === ONBOARDING_STATES.AWAITING_START, 'the profile is ready');
  check(onboarding.status().branding.complete === true, 'and the document says branding is complete');
  check(onboarding.status().branding.writes === 4, 'all four writes are recorded');

  const forced = await onboarding.brand('all', { force: true });
  check(forced.ok === true && forced.ran.length === 5, 'force re-applies every operation deliberately', String(forced.ran.length));

  const upload = bot.calls.find((call) => call.method === 'setMyProfilePhoto');
  check(upload?.file?.data?.length > 0, 'the profile photo was uploaded as bytes');
  check(upload?.file?.mime === 'image/jpeg', 'as a JPEG');
  check(upload?.file?.filename === 'ify-bot.jpg', 'with the shipped IFY filename');
}


// ------------------------------------------------------- [4] the private Start update
section(4, 'only a private /start captures the chat; repeats never duplicate the configuration');

{
  check(isPrivateStart(startUpdate()), 'a private /start is recognised');
  check(isPrivateStart({ message: { ...startUpdate().message, text: '/start@ify_bot' } }), 'a /start addressed to the bot is recognised');
  check(!isPrivateStart({ message: { ...startUpdate().message, text: '/stop' } }), 'another command is not a Start');
  check(!isPrivateStart({ message: { ...startUpdate(9).message, text: 'hello' } }), 'a plain message is not a Start');
  check(
    !isPrivateStart({ message: { ...startUpdate().message, chat: { id: -100, type: 'group', title: 'Team' } } }),
    'a group /start is not onboarding'
  );

  const groupStart = {
    update_id: 11,
    message: {
      message_id: 11,
      date: 11,
      text: '/start',
      chat: { id: -1001234567890, type: 'group', title: 'Team' }
    }
  };

  const bot = fakeBot({ updates: [groupStart, startUpdate()] });
  const { onboarding } = await connected({ bot });

  check(onboarding.status().state === ONBOARDING_STATES.AWAITING_START, 'the bot waits for Start after branding');
  const waiting = await onboarding.waitForStart({ timeout: 0 });
  check(waiting.ok === true && waiting.connected === true, 'the private Start is captured');
  check(onboarding.status().chat?.id === String(CHAT_ID), 'and the chat id is stored', String(onboarding.status().chat?.id));
  check(onboarding.status().chat?.title === 'Ada', 'with the name the user sees');
  check(onboarding.status().state === ONBOARDING_STATES.TESTING, 'the final test is now due');
  check(onboarding.status().screen === ONBOARDING_SCREENS.TEST, 'and the wizard moves to the test');

  const stored = settings.read('telegram');
  check(stored?.onboarding?.offset === 12, 'the update offset is acknowledged', String(stored?.onboarding?.offset));
  check(!JSON.stringify(stored?.onboarding ?? {}).includes('/start'), 'the message text is never stored');
  check(stored?.chatId === String(CHAT_ID), 'the chat id is stored on the server');

  const again = await onboarding.waitForStart({ timeout: 0 });
  check(again.ok === true && again.connected === true, 'a repeated Start is accepted as already connected');
  check(String(settings.read('telegram')?.chatId) === String(CHAT_ID), 'and does not change the chat');

  const empty = await connected({ bot: fakeBot({ updates: [] }) });
  const none = await empty.onboarding.waitForStart({ timeout: 0 });
  check(none.ok === true && none.waiting === true, 'no Start answers "still waiting"');
  check(empty.onboarding.status().state === ONBOARDING_STATES.AWAITING_START, 'and the state is unchanged');
}

// ---------------------------------------------------------------- [5] the final test
section(5, 'the final message is a success only when Telegram confirms it');

{
  const { onboarding } = await connected({ bot: fakeBot({ updates: [startUpdate()] }) });
  await onboarding.waitForStart({ timeout: 0 });

  const passed = await onboarding.completeTest();
  check(passed.ok === true && passed.code === 'telegram_delivered', 'a confirmed message completes setup');
  check(onboarding.status().state === ONBOARDING_STATES.COMPLETED, 'the state is completed');
  check(onboarding.status().completed === true, 'and the document says so');
  check(onboarding.status().required === false, 'the wizard is no longer required');
  check(settings.read('telegram')?.enabled === true, 'delivery is enabled on completion');
  check(onboarding.status().steps.test?.ok === true, 'the test step is recorded');

  const failedBot = fakeBot({
    updates: [startUpdate()],
    send: [{ ok: false, error: 'telegram_delivery', retryable: false, status: 403, message: 'Forbidden: bot was blocked by the user' }]
  });
  const failing = await connected({ bot: failedBot });
  await failing.onboarding.waitForStart({ timeout: 0 });
  const refused = await failing.onboarding.completeTest();
  check(refused.ok === false && refused.error === 'telegram_delivery', 'a refused final message is a failure');
  check(failing.onboarding.status().state === ONBOARDING_STATES.ERROR, 'the state needs attention');
  check(failing.onboarding.status().screen === ONBOARDING_SCREENS.TEST, 'and the page stays on the test');
  check(settings.read('telegram')?.enabled === false, 'delivery is NOT enabled by a failed test');
  check(failing.onboarding.status().steps.test?.ok === false, 'the failure is recorded against the step');
}


// ------------------------------------------- [6] a configured bot, disconnect, one poller
section(6, 'a configured bot bypasses the wizard; disconnect removes the token and keeps events');

{
  const legacy = setup();
  legacy.telegram.save({ botToken: TOKEN, chatId: '7347973675' });
  const before = legacy.onboarding.status();
  check(before.required === false && before.completed === true, 'a token + chat is already complete');
  check(before.screen === ONBOARDING_SCREENS.TEST, 'the wizard would open at its final screen');
  const restart = legacy.onboarding.start();
  check(restart.ok === true && restart.configured === true, 'start leaves a configured bot untouched');
  check(legacy.onboarding.status().state === ONBOARDING_STATES.COMPLETED, 'and it stays completed');

  const rebranded = await legacy.onboarding.brand('all', { force: true });
  check(rebranded.ok === true && rebranded.onboarding.branding.complete === true, 'a configured bot can be re-branded');

  const legacyNoName = setup();
  legacyNoName.telegram.save({ botToken: TOKEN });
  const partial = legacyNoName.onboarding.start();
  check(partial.ok === true, 'a stored token with no username still resumes');
  check(partial.onboarding.screen === ONBOARDING_SCREENS.START, 'at the Start screen');
  check(partial.onboarding.suggestedUsername === null, 'without inventing a username for an existing bot');
  const named = await legacyNoName.onboarding.refreshBot();
  check(named.ok === true && legacyNoName.onboarding.status().bot.username === 'ify_00000000_bot', 'refresh reads the real username');

  legacy.telegram.selectEvents(['slots']);
  const removed = legacy.onboarding.disconnect();
  check(removed.ok === true, 'disconnect answers');
  const after = legacy.onboarding.status();
  check(after.tokenStored === false && after.tokenReadable === false, 'the sealed token is gone');
  check(after.chat === null, 'the chat is gone');
  check(after.state === ONBOARDING_STATES.NOT_CONFIGURED, 'the state is not_configured');
  check(after.required === true, 'so setup is required again');
  check(settings.read('telegram')?.enabled === false, 'delivery is disabled');
  check(settings.read('telegram')?.events?.join(',') === 'slots', 'the event selection is kept');

  // ONE getUpdates CONSUMER AT A TIME.
  const gate = createUpdateGate();
  let release = null;
  const held = gate.run('test-holder', () => new Promise((resolve) => { release = resolve; }));
  const polling = setup({ gate });
  polling.telegram.save({ botToken: TOKEN });
  polling.onboarding.start();
  const busy = await polling.onboarding.waitForStart({ timeout: 0 });
  check(busy.ok === true && busy.waiting === true && busy.busy === true, 'a busy gate is reported as still waiting');
  const discovery = await polling.telegram.discoverChat({});
  check(discovery.ok === false && discovery.error === 'telegram_busy', 'chat discovery cannot poll at the same time');
  release({ ok: true });
  await held;
  check(gate.busy() === false, 'the gate is released');
}

// ------------------------------------------------------------------ [7] the HTTP routes
section(7, 'the local API exposes onboarding, and never the token');

{
  const { createLocalServer } = await import('../../src/server.js');
  const quiet = { info() {}, warn() {}, problem() {}, error() {} };
  const bot = fakeBot({ updates: [startUpdate()] });
  const { telegram, onboarding } = setup({ bot });
  onboarding.start();

  const port = 4663;
  const server = createLocalServer({ app: { telegram, telegramOnboarding: onboarding }, port, log: quiet });
  const listener = server.listen(port, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  const base = `http://127.0.0.1:${port}`;
  const json = { 'Content-Type': 'application/json' };
  const post = (path, body = {}) =>
    fetch(`${base}${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) }).then((response) => response.json());

  try {
    const initial = await fetch(`${base}/api/telegram/onboarding`).then((response) => response.json());
    check(initial.ok === true && initial.onboarding.required === true, 'GET /api/telegram/onboarding answers');
    check(!JSON.stringify(initial).includes(TOKEN), 'and never contains a token');

    const started = await post('/api/telegram/onboarding/start');
    check(started.ok === true && /^ify_\d{8}_bot$/.test(started.onboarding.suggestedUsername), 'POST start generates the username');

    const step = await post('/api/telegram/onboarding/step', { screen: 2 });
    check(step.ok === true && step.onboarding.screen === 2, 'POST step persists the screen');

    const connectedAnswer = await post('/api/telegram/onboarding/token', { token: TOKEN });
    check(connectedAnswer.ok === true && connectedAnswer.onboarding.tokenStored === true, 'POST token connects the bot');
    check(!JSON.stringify(connectedAnswer).includes(TOKEN), 'the token is not echoed');

    const named = await post('/api/telegram/onboarding/brand', { step: 'name' });
    check(named.ok === true && named.onboarding.steps.name.ok === true, 'POST brand applies one operation');

    await post('/api/telegram/onboarding/brand', { step: 'description' });
    await post('/api/telegram/onboarding/brand', { step: 'shortDescription' });
    await post('/api/telegram/onboarding/brand', { step: 'photo' });
    const verified = await post('/api/telegram/onboarding/brand', { step: 'verify' });
    check(verified.onboarding.branding.complete === true, 'the whole brand completes');

    const waited = await post('/api/telegram/onboarding/wait', { timeout: 0 });
    check(waited.ok === true && waited.connected === true, 'POST wait captures the private chat');

    const tested = await post('/api/telegram/onboarding/test');
    check(tested.ok === true && tested.onboarding.completed === true, 'POST test completes setup');

    const status = await fetch(`${base}/api/telegram`).then((response) => response.json());
    check(status.telegram.configured === true && status.telegram.enabled === true, 'the channel is configured and enabled');
    check(!JSON.stringify(status).includes(TOKEN), 'GET /api/telegram never contains the token');

    const removed = await post('/api/telegram/disconnect');
    check(removed.ok === true && removed.onboarding.tokenStored === false, 'POST disconnect removes the token');
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }
}


// ------------------------------------------------------------ [8] the multipart upload
section(8, 'the Bot API client sends the profile photo in the shape Telegram specifies');

{
  const captured = [];
  const profiles = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({
        url: req.url,
        type: String(req.headers['content-type'] ?? ''),
        body: Buffer.concat(chunks).toString('utf8')
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });

  await new Promise((resolve) => profiles.listen(0, '127.0.0.1', resolve));
  const { port } = profiles.address();
  const client = createTelegramBot({ root: `http://127.0.0.1:${port}` });

  try {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const photo = await client.setMyProfilePhoto(TOKEN, { data: jpeg, filename: 'ify-bot.jpg', mime: 'image/jpeg' });
    check(photo.ok === true, 'setMyProfilePhoto succeeds on Telegram true');

    const upload = captured.find((entry) => entry.url.endsWith('/setMyProfilePhoto'));
    check(upload?.type.startsWith('multipart/form-data; boundary='), 'the upload is multipart/form-data with a boundary');
    check(upload?.body.includes('name="photo"'), 'the photo parameter is present');
    check(
      upload?.body.includes(JSON.stringify({ type: 'static', photo: 'attach://ify_profile_photo' })),
      'it is the InputProfilePhotoStatic object naming the attachment'
    );
    check(upload?.body.includes('name="ify_profile_photo"; filename="ify-bot.jpg"'), 'the JPEG travels under the attach name');
    check(upload?.body.includes('Content-Type: image/jpeg'), 'with its own JPEG type');

    await client.setMyName(TOKEN, 'IFY Notifications');
    const named = captured.find((entry) => entry.url.endsWith('/setMyName'));
    check(named?.type.startsWith('application/json'), 'ordinary methods stay JSON');
    check(named?.body === JSON.stringify({ name: 'IFY Notifications' }), 'and carry the documented field');

    await client.getUpdates(TOKEN, { offset: 12, timeout: 0, allowedUpdates: ['message'] });
    const polled = captured.find((entry) => entry.url.endsWith('/getUpdates'));
    check(polled?.body.includes('"offset":12'), 'getUpdates sends the offset the onboarding wait requires');
    check(polled?.body.includes('"allowed_updates":["message"]'), 'and asks only for messages');
  } finally {
    await new Promise((resolve) => profiles.close(resolve));
  }
}

// ------------------------------------------------------- [9] the page's source contract
section(9, 'the wizard and the management panel follow the UI and security contract');

{
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const panel = readFileSync(join(projectRoot, 'public/js/pages/telegram-panel.js'), 'utf8');
  const wizard = readFileSync(join(projectRoot, 'public/js/pages/telegram-onboarding.js'), 'utf8');
  const pageServer = readFileSync(join(projectRoot, 'src/server.js'), 'utf8');

  for (const title of ['Bot Profile', 'Chat Configuration', 'Notification Settings', 'Bot Management', 'Delivery Activity']) {
    check(panel.includes(`title: '${title}'`), `the ${title} section exists`);
  }
  check(panel.includes("from './telegram-onboarding.js'"), 'the panel uses the ONE wizard');
  check(panel.includes("onboarding?.required === true"), 'the wizard opens only while setup is required');
  check(panel.includes('opened automatically only once per mount'), 'and it opens once per mount');
  check(panel.includes('Disconnect bot') && panel.includes('/api/telegram/disconnect'), 'disconnect is a real action');
  check(panel.includes('/api/telegram/bot/refresh'), 'refresh information calls the local API');
  check(panel.includes('Chat ID'), 'the management view shows the connected chat id');

  check(wizard.includes('https://t.me/BotFather'), 'BotFather is linked directly');
  check(wizard.includes("type: 'password'"), 'the token is a password field');
  check(wizard.includes('tokenField.value = \'\''), 'the token field is cleared on submit');
  check(wizard.includes('navigator.clipboard.writeText'), 'the username can be copied');
  check(wizard.includes('/api/telegram/onboarding/token'), 'the wizard connects through the local API');
  check(wizard.includes('/api/telegram/onboarding/brand'), 'and applies branding one step at a time');
  check(wizard.includes('/api/telegram/onboarding/wait'), 'and waits through the server long poll');
  check(wizard.includes('/api/telegram/onboarding/test'), 'and runs the final test');
  check(!/localStorage|sessionStorage/.test(panel + wizard), 'nothing is stored in the browser');
  check(!/Math\.random/.test(wizard), 'the username is generated by the server, never the page');
  check(!/botToken/.test(panel), 'the management page never handles a token field');

  for (const route of [
    "'/api/telegram/onboarding'",
    "'/api/telegram/onboarding/start'",
    "'/api/telegram/onboarding/step'",
    "'/api/telegram/onboarding/token'",
    "'/api/telegram/onboarding/brand'",
    "'/api/telegram/onboarding/wait'",
    "'/api/telegram/onboarding/test'",
    "'/api/telegram/bot/refresh'",
    "'/api/telegram/disconnect'"
  ]) {
    check(pageServer.includes(route), `src/server.js registers ${route}`);
  }
}

db.close();
rmSync(scratch, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
