/**
 * INTEGRATION, IN A REAL BROWSER: the first-time Telegram onboarding wizard.
 *
 * WHAT IS REAL: Chrome, the Notifications page, the shared modal and tab components, the wizard's DOM,
 * its copy/reveal/retry controls and the management panel behind it. WHAT IS STUBBED: `fetch` (a mutable
 * onboarding document and Bot API outcomes), `EventSource` and `Audio`.
 *
 * IT PROVES THE WHOLE JOURNEY: opening Telegram without a bot opens the wizard; the generated username
 * is shown and copied; BotFather is linked; an invalid token is refused without advancing; a valid token
 * advances to branding; a failed photo is retried alone; the deep link opens the actual bot; pressing
 * Start captures the chat; the final test completes setup; and no token is left in the page.
 *
 * Run with: node test/integration/telegram-onboarding.test.js
 */

import { spawn } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const sleep = (ms) => new Promise((resolveIt) => setTimeout(resolveIt, ms));

const here = dirname(fileURLToPath(import.meta.url));
const localRoot = resolve(here, '..', '..');
const PORT = 4645;
const DEBUG_PORT = 9365;
const LOCAL_URL = `http://127.0.0.1:${PORT}`;

function findChrome() {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean);
  return candidates.find((path) => existsSync(path)) ?? null;
}

const chromePath = findChrome();
if (!chromePath) {
  console.log('  FAIL  Chrome was not found: set CHROME_EXECUTABLE_PATH to its executable');
  process.exit(1);
}

const scratch = mkdtempSync(join(tmpdir(), 'ify-telegram-wizard-'));

const panel = createHttpServer((req, res) => {
  const path = decodeURIComponent(String(req.url ?? '/').split('?')[0]);
  const file = path === '/' ? join(localRoot, 'public', 'index.html') : join(localRoot, 'public', path);
  if (!file.startsWith(join(localRoot, 'public')) || !existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  const type = file.endsWith('.js')
    ? 'text/javascript'
    : file.endsWith('.css')
      ? 'text/css'
      : file.endsWith('.jpg')
        ? 'image/jpeg'
        : 'text/html';
  res.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
  res.end(readFileSync(file));
});
await new Promise((resolveIt) => panel.listen(PORT, '127.0.0.1', resolveIt));

const chrome = spawn(
  chromePath,
  [
    `--user-data-dir=${join(scratch, 'profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'ignore'] }
);


const FIXTURES = `
  window.__tg = { tokenBodies: [], brandCalls: [], testCalls: 0, waitCalls: 0, statusReads: 0, started: false, failPhotoOnce: true };

  const freshOnboarding = () => ({
    required: true,
    configured: false,
    state: 'creating',
    screen: 1,
    completed: false,
    suggestedUsername: null,
    bot: { id: null, username: null, name: null, link: null },
    profile: {
      name: 'IFY Notifications',
      description: 'IFY Notifications sends alerts from your IFY Local Server.',
      shortDescription: 'Alerts from your IFY Local Server.',
      photo: '/assets/brand/ify-bot.jpg'
    },
    chat: null,
    steps: {
      validate: null,
      name: null,
      description: null,
      shortDescription: null,
      photo: null,
      verify: null,
      chat: null,
      test: null
    },
    branding: { complete: false, writes: 0, total: 4, failed: [], next: 'name' },
    error: null,
    tokenStored: false,
    tokenReadable: false,
    tokenMasked: null,
    startedAt: '2026-12-16T09:00:00.000Z',
    updatedAt: '2026-12-16T09:00:00.000Z',
    completedAt: null
  });

  window.__ob = freshOnboarding();
  window.__tgStatus = () => ({
    configured: window.__ob.completed === true,
    enabled: window.__ob.completed === true,
    chatId: window.__ob.chat?.id ?? null,
    chatLinked: Boolean(window.__ob.chat?.id),
    chatLabel: window.__ob.chat?.title ?? null,
    chatType: window.__ob.chat?.type ?? null,
    chatLinkedAt: window.__ob.chat?.linkedAt ?? null,
    botUsername: window.__ob.bot.username,
    botName: window.__ob.bot.name,
    tokenStored: window.__ob.tokenStored,
    tokenReadable: window.__ob.tokenReadable,
    tokenMasked: window.__ob.tokenMasked,
    problem: window.__ob.tokenStored ? (window.__ob.chat ? null : 'chat_not_linked') : 'not_configured',
    updatedAt: null,
    syncedAt: null,
    lastTest: window.__ob.completed ? { ok: true, code: 'telegram_delivered', message: 'Telegram confirmed the connection test.', at: '2026-12-16T09:05:00.000Z' } : null,
    events: [
      { type: 'progress', description: 'A progress report.', selected: false },
      { type: 'slots', description: 'An appointment appeared.', selected: false },
      { type: 'book', description: null, selected: false }
    ],
    availableCount: 3,
    selectedCount: 0,
    eventsAvailable: true,
    eventsReason: null
  });

  window.Audio = class { constructor() {} play() { return Promise.resolve(); } pause() {} };
  window.EventSource = class { constructor() {} addEventListener() {} close() {} };

  window.__inbox = [{
    id: 'NTF-1',
    event: 'payload.updated',
    title: 'Notification 1',
    message: 'Message 1.',
    at: '2026-12-16T09:00:00.000Z',
    receivedAt: '2026-12-16T09:00:01.000Z',
    expiresAt: '2026-12-17T09:00:01.000Z',
    readAt: null
  }];
  window.__unread = 1;
`;


const FIXTURES_FETCH = `
  const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  }));
  const later = (ms, body) => new Promise((resolve) => setTimeout(() => resolve(json(body)), ms));
  const bodyOf = (init) => { try { return JSON.parse(String(init.body ?? '{}')); } catch (error) { return {}; } };
  const now = () => new Date().toISOString();

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);

    if (url.includes('/api/notifications/unread')) return json({ ok: true, unread: window.__unread });
    if (url.includes('/api/notifications/read')) { window.__unread = 0; return json({ ok: true, read: 1, unread: 0 }); }
    if (url.includes('/api/notifications')) return json({ ok: true, ttlMs: 86400000, unread: window.__unread, notifications: window.__inbox });

    if (url.includes('/api/telegram/onboarding/start')) {
      window.__ob.suggestedUsername = bodyOf(init).regenerate === true ? 'ify_04281639_bot' : (window.__ob.suggestedUsername ?? 'ify_00000000_bot');
      window.__ob.state = 'creating';
      window.__ob.screen = 1;
      return json({ ok: true, onboarding: window.__ob });
    }

    if (url.includes('/api/telegram/onboarding/step')) {
      const step = Number(bodyOf(init).screen);
      window.__ob.screen = step;
      window.__ob.state = step <= 2 ? 'creating' : step === 3 ? 'awaiting_token' : step === 4 ? 'branding' : step === 7 ? 'testing' : 'awaiting_start';
      return json({ ok: true, onboarding: window.__ob });
    }

    if (url.includes('/api/telegram/onboarding/token')) {
      const token = String(bodyOf(init).token ?? '');
      window.__tg.tokenBodies.push(token);
      if (token !== '123456789:VALID-TOKEN-FOR-IFY') {
        const message = 'Telegram refused the bot token: Unauthorized';
        window.__ob.state = 'error';
        window.__ob.screen = 3;
        window.__ob.error = { step: 'token', code: 'telegram_authentication', message, at: now() };
        window.__ob.steps.validate = { ok: false, code: 'telegram_authentication', message, at: now() };
        return json({ ok: false, error: 'telegram_authentication', message, onboarding: window.__ob });
      }
      window.__ob.tokenStored = true;
      window.__ob.tokenReadable = true;
      window.__ob.tokenMasked = '\\u2022'.repeat(8) + 'IFY1';
      window.__ob.bot = { id: '123456789', username: 'ify_00000000_bot', name: 'IFY Notifications', link: 'https://t.me/ify_00000000_bot' };
      window.__ob.steps.validate = { ok: true, code: 'telegram_verified', message: 'Telegram confirmed @ify_00000000_bot.', at: now() };
      window.__ob.state = 'branding';
      window.__ob.screen = 4;
      window.__ob.error = null;
      return json({ ok: true, bot: window.__ob.bot, onboarding: window.__ob });
    }

    if (url.includes('/api/telegram/onboarding/brand')) {
      const step = String(bodyOf(init).step ?? '');
      window.__tg.brandCalls.push(step);
      if (step === 'photo' && window.__tg.failPhotoOnce === true) {
        window.__tg.failPhotoOnce = false;
        const message = 'Telegram is unavailable.';
        window.__ob.steps.photo = { ok: false, code: 'telegram_network', message, at: now() };
        window.__ob.state = 'error';
        window.__ob.screen = 4;
        window.__ob.error = { step: 'photo', code: 'telegram_network', message, at: now() };
        window.__ob.branding = { complete: false, writes: 3, total: 4, failed: ['photo'], next: 'photo' };
        return json({ ok: false, failed: ['photo'], results: { photo: window.__ob.steps.photo }, onboarding: window.__ob });
      }
      window.__ob.steps[step] = { ok: true, code: 'telegram_brand_applied', message: 'Telegram accepted the change.', at: now() };
      const order = ['name', 'description', 'shortDescription', 'photo', 'verify'];
      const writes = order.slice(0, 4).filter((id) => window.__ob.steps[id]?.ok === true).length;
      const failed = order.filter((id) => window.__ob.steps[id]?.ok === false);
      const complete = writes === 4 && window.__ob.steps.verify?.ok === true;
      window.__ob.branding = {
        complete,
        writes,
        total: 4,
        failed,
        next: order.find((id) => window.__ob.steps[id]?.ok !== true) ?? null
      };
      if (complete) {
        window.__ob.state = 'awaiting_start';
        window.__ob.screen = 5;
        window.__ob.error = null;
      }
      return json({ ok: true, complete, failed: [], results: { [step]: window.__ob.steps[step] }, onboarding: window.__ob });
    }

    if (url.includes('/api/telegram/onboarding/wait')) {
      window.__tg.waitCalls += 1;
      if (window.__tg.started !== true) return later(250, { ok: true, waiting: true, onboarding: window.__ob });
      window.__ob.chat = { id: '7347973675', title: 'Nightmare', type: 'private', linkedAt: now() };
      window.__ob.steps.chat = { ok: true, code: 'telegram_chat_linked', message: 'Connected to Nightmare.', at: now() };
      window.__ob.state = 'testing';
      window.__ob.screen = 7;
      return json({ ok: true, connected: true, chat: window.__ob.chat, onboarding: window.__ob });
    }

    if (url.includes('/api/telegram/onboarding/test')) {
      window.__tg.testCalls += 1;
      window.__ob.state = 'completed';
      window.__ob.completed = true;
      window.__ob.required = false;
      window.__ob.configured = true;
      window.__ob.steps.test = { ok: true, code: 'telegram_delivered', message: 'Telegram confirmed delivery of the connection test.', at: now() };
      window.__ob.completedAt = now();
      return json({ ok: true, code: 'telegram_delivered', message: 'Telegram confirmed delivery of the connection test.', onboarding: window.__ob });
    }

    if (url.includes('/api/telegram/onboarding')) return json({ ok: true, onboarding: window.__ob, telegram: window.__tgStatus() });
    if (url.includes('/api/telegram/deliveries')) return json({ ok: true, deliveries: [] });

    if (url.includes('/api/telegram')) {
      window.__tg.statusReads += 1;
      return json({ ok: true, telegram: window.__tgStatus() });
    }

    return json({ ok: true });
  };
`;


let socket = null;

try {
  let version = null;
  for (let attempt = 0; attempt < 60 && version === null; attempt += 1) {
    try {
      version = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then((r) => r.json());
    } catch {
      await sleep(300);
    }
  }
  if (!version) throw new Error('Chrome did not expose its DevTools endpoint');

  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(`${LOCAL_URL}/index.html`)}`, {
    method: 'PUT'
  }).catch(() => null);
  await sleep(1500);

  const targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((r) => r.json());
  const page = targets.find((entry) => entry.type === 'page' && String(entry.url).startsWith(LOCAL_URL));
  if (!page) throw new Error('the panel page did not open');

  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    socket.addEventListener('open', res, { once: true });
    socket.addEventListener('error', rej, { once: true });
  });

  let nextId = 900;
  const command = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = (nextId += 1);
      socket.addEventListener('message', function onMessage(event) {
        const data = JSON.parse(event.data);
        if (data.id !== id) return;
        socket.removeEventListener('message', onMessage);
        if (data.error) rej(new Error(data.error.message));
        else res(data.result);
      });
      socket.send(JSON.stringify({ id, method, params }));
      setTimeout(() => rej(new Error(`${method} timed out`)), 20000);
    });

  const evaluate = (expression, awaitPromise = false) =>
    new Promise((res, rej) => {
      const id = (nextId += 1);
      socket.addEventListener('message', function onMessage(event) {
        const data = JSON.parse(event.data);
        if (data.id !== id) return;
        socket.removeEventListener('message', onMessage);
        if (data.error) rej(new Error(data.error.message));
        else if (data.result?.exceptionDetails) {
          rej(new Error(data.result.exceptionDetails.exception?.description ?? data.result.exceptionDetails.text));
        } else res(data.result?.result?.value);
      });
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise, returnByValue: true } }));
      setTimeout(() => rej(new Error('evaluate timed out')), 20000);
    });

  await command('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  });
  await evaluate(FIXTURES);
  await evaluate(FIXTURES_FETCH);

  await evaluate(
    `(async () => {
      document.getElementById('wizard-test-root')?.remove();
      const root = document.createElement('div');
      root.id = 'wizard-test-root';
      document.body.append(root);
      const module = await import('/js/pages/notifications.js');
      await module.default.render(root);
      window.__root = root;
      return true;
    })()`,
    true
  );
  await sleep(300);

  /** Clicks one button by its visible text inside `host` (a DOM expression). */
  const clickIn = async (host, text) => {
    const clicked = await evaluate(`(() => {
      const host = ${host};
      const button = [...host.querySelectorAll('button')].find((node) => node.textContent.trim() === ${JSON.stringify(text)});
      button?.click();
      return Boolean(button);
    })()`);
    await sleep(250);
    return clicked;
  };

  const modal = "document.querySelector('.modal')";
  const wizardText = `(${modal}?.textContent ?? '')`;


  section(1, 'opening Telegram without a bot opens the setup wizard');

  await evaluate(`(() => {
    window.__root.querySelector('.tab[data-tab="telegram"]')?.click();
    return true;
  })()`);
  await sleep(900);

  const opened = await evaluate(`(() => ({
    modal: Boolean(${modal}),
    title: document.querySelector('.modal .modal-title')?.textContent ?? '',
    steps: document.querySelectorAll('.wizard-step').length,
    username: document.querySelector('.wizard-username-value')?.textContent ?? '',
    text: ${wizardText}
  }))()`);

  check(opened.modal === true, 'the wizard opened by itself');
  check(opened.title === 'Set up Telegram', 'with the setup title', opened.title);
  check(opened.steps === 7, 'and seven progress steps', String(opened.steps));
  check(opened.username === '@ify_00000000_bot', 'the generated username is prominent', opened.username);
  check(/exactly eight digits/.test(opened.text), 'and the eight-digit rule is explained');

  section(2, 'the BotFather screen links directly and distinguishes name from username');

  await clickIn(modal, 'Continue');
  const instructions = await evaluate(`(() => ({
    screen: ${wizardText},
    href: document.querySelector('.modal a.wizard-link')?.getAttribute('href') ?? '',
    copy: [...document.querySelectorAll('.modal button')].some((node) => node.textContent.trim() === 'Copy')
  }))()`);

  check(instructions.href === 'https://t.me/BotFather', 'the BotFather link is direct', instructions.href);
  check(instructions.screen.includes('/newbot'), 'the /newbot command is stated');
  check(instructions.screen.includes('Display name') && instructions.screen.includes('Username'), 'the two names are distinguished');
  check(instructions.copy === true, 'the username has a copy button');

  section(3, 'an invalid token is refused and nothing advances');

  await clickIn(modal, 'I created the bot');
  const tokenScreen = await evaluate(`(() => ({
    type: document.querySelector('#telegram-onboarding-token')?.type ?? '',
    show: [...document.querySelectorAll('.modal button')].some((node) => node.textContent.trim() === 'Show'),
    text: ${wizardText}
  }))()`);
  check(tokenScreen.type === 'password', 'the token is masked');
  check(tokenScreen.show === true, 'and can be revealed');

  await clickIn(modal, 'Show');
  const revealed = await evaluate(`document.querySelector('#telegram-onboarding-token')?.type ?? ''`);
  check(revealed === 'text', 'the reveal control works', revealed);

  await evaluate(`(() => {
    const field = document.querySelector('#telegram-onboarding-token');
    field.value = '123456789:WRONG-TOKEN';
    return true;
  })()`);
  await clickIn(modal, 'Connect bot');
  await sleep(450);

  const refused = await evaluate(`(() => ({
    text: ${wizardText},
    value: document.querySelector('#telegram-onboarding-token')?.value ?? '',
    tokenBodies: window.__tg.tokenBodies,
    step: [...document.querySelectorAll('.wizard-step')].findIndex((node) => node.classList.contains('is-current')) + 1
  }))()`);

  check(refused.text.includes('Telegram refused the bot token'), 'the failure is explained', refused.text.slice(0, 300));
  check(refused.value === '', 'the field is cleared immediately');
  check(refused.step === 3, 'the wizard stays on the token step', String(refused.step));
  check(refused.tokenBodies[0] === '123456789:WRONG-TOKEN', 'the token was sent exactly once to the local server');

  section(4, 'a valid token advances to branding, and a failed step is retried alone');

  await evaluate(`(() => {
    const field = document.querySelector('#telegram-onboarding-token');
    field.value = '123456789:VALID-TOKEN-FOR-IFY';
    return true;
  })()`);
  await clickIn(modal, 'Connect bot');
  await sleep(900);

  const branding = await evaluate(`(() => ({
    text: ${wizardText},
    calls: window.__tg.brandCalls,
    step: [...document.querySelectorAll('.wizard-step')].findIndex((node) => node.classList.contains('is-current')) + 1,
    retry: [...document.querySelectorAll('.modal button')].some((node) => node.textContent.trim() === 'Retry failed steps'),
    body: document.body.textContent
  }))()`);

  check(branding.step === 4, 'branding is shown on its own step', String(branding.step));
  check(branding.calls.slice(0, 5).join(',') === 'name,description,shortDescription,photo,verify', 'the operations run in order', branding.calls.join(','));
  check(branding.text.includes('Setting bot name') && branding.text.includes('Uploading profile photo'), 'every operation is itemised');
  check(branding.retry === true, 'the failed photo offers a retry');
  check(!branding.body.includes('123456789:VALID-TOKEN-FOR-IFY'), 'the complete token never appears in the page');


  section(5, 'retrying the photo completes branding and opens the real bot');

  await clickIn(modal, 'Retry failed steps');
  await sleep(700);

  const ready = await evaluate(`(() => ({
    text: ${wizardText},
    calls: window.__tg.brandCalls,
    step: [...document.querySelectorAll('.wizard-step')].findIndex((node) => node.classList.contains('is-current')) + 1,
    href: document.querySelector('.modal a.wizard-link')?.getAttribute('href') ?? '',
    photo: document.querySelector('.wizard-bot-photo')?.getAttribute('src') ?? '',
    username: document.querySelector('.wizard-bot-username')?.textContent ?? ''
  }))()`);

  check(ready.step === 5, 'the wizard moves to the Start step', String(ready.step));
  check(ready.href === 'https://t.me/ify_00000000_bot', 'the deep link uses the actual bot username', ready.href);
  check(ready.photo.includes('ify-bot.jpg'), 'the IFY profile photo is shown');
  check(ready.username === '@ify_00000000_bot', 'the actual username is shown', ready.username);
  check(
    ready.calls.filter((id) => id === 'name').length === 1,
    'the successful name was NOT sent again on retry',
    JSON.stringify(ready.calls)
  );
  check(ready.calls.filter((id) => id === 'photo').length === 2, 'only the failed photo was retried');

  section(6, 'pressing Start captures the chat, and the final test completes setup');

  await evaluate('window.__tg.started = true; true');
  await clickIn(modal, 'I pressed Start');
  await sleep(900);

  const waiting = await evaluate(`(() => ({
    text: ${wizardText},
    step: [...document.querySelectorAll('.wizard-step')].findIndex((node) => node.classList.contains('is-current')) + 1,
    testCalls: window.__tg.testCalls,
    waitCalls: window.__tg.waitCalls
  }))()`);

  check(waiting.step === 7 || waiting.text.includes('Your bot is connected'), 'the Start is detected', String(waiting.step));
  check(waiting.waitCalls > 0, 'the server long poll was used', String(waiting.waitCalls));
  check(waiting.testCalls === 1, 'the final test ran once', String(waiting.testCalls));
  check(waiting.text.includes('Your Telegram bot is successfully connected to IFY.'), 'the connection sentence is shown');
  check(waiting.text.includes('Connected'), 'with the Connected badge');

  section(7, 'Finish closes the wizard and shows the management interface');

  await clickIn(modal, 'Finish');
  await sleep(700);

  const finished = await evaluate(`(() => {
    const panel = window.__root.querySelector('.tab-panel:not([hidden])');
    return {
      modal: Boolean(document.querySelector('.modal')),
      text: panel?.textContent ?? '',
      buttons: [...panel.querySelectorAll('button')].map((node) => node.textContent.trim()),
      storage: localStorage.length + sessionStorage.length
    };
  })()`);

  check(finished.modal === false, 'the wizard is closed');
  check(finished.text.includes('Bot Profile') && finished.text.includes('Chat Configuration'), 'the management sections are shown');
  check(finished.text.includes('@ify_00000000_bot'), 'with the connected bot');
  check(finished.text.includes('7347973675'), 'and the captured chat id');
  check(finished.buttons.includes('Disconnect bot'), 'and the management actions');
  check(finished.storage === 0, 'nothing was written to browser storage');

} finally {
  try {
    socket?.close();
  } catch {
    // Already closed.
  }
  try {
    await new Promise((resolveIt) => panel.close(resolveIt));
  } catch {
    // Already closed.
  }
  chrome.kill();
  await new Promise((resolveIt) => {
    chrome.once('exit', resolveIt);
    setTimeout(resolveIt, 2000);
  });
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // Chrome may still hold a profile file on Windows; the temporary directory is harmless.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
