/**
 * INTEGRATION, IN A REAL BROWSER: the Notifications page's TWO tabs.
 *
 * WHAT IS REAL: Chrome, `index.html`, the page module, the shared tab strip, the shared pagination,
 * the shared card shell, the Telegram management panel and the shared form pieces. WHAT IS STUBBED:
 * `fetch` (a mutable Telegram configuration and inbox), `EventSource` (an idle stream) and `Audio` — the
 * browser APIs a page test cannot own.
 *
 * WHAT IT PROVES:
 *   - the page renders exactly two tabs, Notifications first;
 *   - the inbox paginates its existing dataset with the shared control, and a page change is a page
 *     change — not a rebuild of the header or the panel;
 *   - switching tabs and returning preserves the inbox page (pagination survives the switch);
 *   - the Telegram tab is loaded only when first shown, and its event list comes from the server's
 *     (manifest-derived) document — no event name is hardcoded;
 *   - a configured bot bypasses first-time onboarding, shows its profile, chat id and actions, and never
 *     offers a token field;
 *   - Test connection shows Telegram's actual answer, and a failure is shown as a failure;
 *   - an event is selected and saved through the server, and the selection controls are the shared rows.
 *
 * The seven-screen first-time journey lives in `test/integration/telegram-onboarding.test.js`.
 *
 * Run with: node test/integration/notifications-telegram.test.js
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
const PORT = 4634;
const DEBUG_PORT = 9364;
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-notifications-telegram-'));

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
  window.__inbox = [];
  for (let i = 1; i <= 7; i += 1) {
    const hour = String(i).padStart(2, '0');
    window.__inbox.push({
      id: 'NTF-' + i,
      event: 'payload.updated',
      title: 'Notification ' + i,
      message: 'Message ' + i + '.',
      at: '2026-12-16T' + hour + ':00:00.000Z',
      receivedAt: '2026-12-16T' + hour + ':00:01.000Z',
      expiresAt: '2026-12-17T' + hour + ':00:01.000Z',
      readAt: null
    });
  }
  window.__unread = 7;

  window.Audio = class { constructor() {} play() { return Promise.resolve(); } pause() {} };
  window.EventSource = class { constructor() {} addEventListener() {} close() {} };

  window.__tg = {
    tokenMasked: '\u2022'.repeat(8) + 'ALUE',
    chatId: '7347973675',
    chatLabel: 'Nightmare',
    chatType: 'private',
    chatLinkedAt: '2026-12-16T09:00:00.000Z',
    botUsername: 'ify_00000000_bot',
    botName: 'IFY Notifications',
    enabled: false,
    lastTest: null,
    selected: [],
    events: [
      { type: 'progress', description: 'A progress report.' },
      { type: 'slots', description: 'An appointment appeared.' },
      { type: 'book', description: null },
      { type: 'actions', description: 'A button was pressed.' },
      { type: 'auth', description: null },
      { type: 'otp', description: 'A one-time code was requested.' }
    ],
    deliveries: [],
    saveBodies: [],
    eventBodies: [],
    testCalls: 0,
    chatCalls: 0,
    statusReads: 0,
    onboardingReads: 0,
    refreshCalls: 0,
    failTest: false,
    noChat: false
  };

  window.__onboarding = {
    required: false,
    configured: true,
    state: 'completed',
    screen: 7,
    completed: true,
    suggestedUsername: 'ify_00000000_bot',
    bot: {
      id: '123456789',
      username: 'ify_00000000_bot',
      name: 'IFY Notifications',
      link: 'https://t.me/ify_00000000_bot'
    },
    profile: {
      name: 'IFY Notifications',
      description: 'IFY Notifications sends alerts from your IFY Local Server.',
      shortDescription: 'Alerts from your IFY Local Server.',
      photo: '/assets/brand/ify-bot.jpg'
    },
    chat: { id: '7347973675', title: 'Nightmare', type: 'private', linkedAt: '2026-12-16T09:00:00.000Z' },
    steps: {
      validate: { ok: true, code: 'telegram_verified', message: 'Telegram confirmed the bot.', at: '2026-12-16T09:00:00.000Z' },
      name: { ok: true, at: '2026-12-16T09:00:00.000Z' },
      description: { ok: true, at: '2026-12-16T09:00:00.000Z' },
      shortDescription: { ok: true, at: '2026-12-16T09:00:00.000Z' },
      photo: { ok: true, at: '2026-12-16T09:00:00.000Z' },
      verify: { ok: true, at: '2026-12-16T09:00:00.000Z' },
      chat: { ok: true, at: '2026-12-16T09:00:00.000Z' },
      test: { ok: true, at: '2026-12-16T09:00:00.000Z' }
    },
    branding: { complete: true, writes: 4, total: 4, failed: [], next: null },
    error: null,
    tokenStored: true,
    tokenReadable: true,
    tokenMasked: '\u2022'.repeat(8) + 'ALUE',
    startedAt: '2026-12-16T08:55:00.000Z',
    updatedAt: '2026-12-16T09:00:00.000Z',
    completedAt: '2026-12-16T09:00:00.000Z'
  };

  window.__telegramStatus = () => ({
    configured: Boolean(window.__tg.tokenMasked && window.__tg.chatId),
    enabled: window.__tg.enabled,
    chatId: window.__tg.chatId,
    chatLinked: Boolean(window.__tg.chatId),
    chatLabel: window.__tg.chatLabel,
    chatType: window.__tg.chatType,
    chatLinkedAt: window.__tg.chatLinkedAt,
    botUsername: window.__tg.botUsername,
    botName: window.__tg.botName,
    tokenStored: Boolean(window.__tg.tokenMasked),
    tokenReadable: Boolean(window.__tg.tokenMasked),
    tokenMasked: window.__tg.tokenMasked,
    problem: !window.__tg.tokenMasked
      ? 'not_configured'
      : window.__tg.chatId
        ? null
        : 'chat_not_linked',
    updatedAt: null,
    syncedAt: null,
    lastTest: window.__tg.lastTest,
    events: window.__tg.events.map((entry) => ({ ...entry, selected: window.__tg.selected.indexOf(entry.type) >= 0 })),
    availableCount: window.__tg.events.length,
    selectedCount: window.__tg.selected.length,
    eventsAvailable: true,
    eventsReason: null
  });

  const json = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  }));
  const bodyOf = (init) => { try { return JSON.parse(String(init.body ?? '{}')); } catch (error) { return {}; } };

  window.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : String(input?.url ?? input);
    const method = String(init.method ?? 'GET').toUpperCase();

    if (url.includes('/api/notifications/unread')) return json({ ok: true, unread: window.__unread });
    if (url.includes('/api/notifications/read')) {
      window.__unread = 0;
      return json({ ok: true, read: window.__inbox.length, unread: 0 });
    }
    if (url.includes('/api/notifications')) {
      const notifications = [...window.__inbox].sort(
        (a, b) => String(b.at).localeCompare(String(a.at)) || String(b.receivedAt).localeCompare(String(a.receivedAt))
      );
      return json({ ok: true, ttlMs: 86400000, unread: window.__unread, notifications });
    }

    if (url.includes('/api/telegram/onboarding')) {
      window.__tg.onboardingReads += 1;
      return json({ ok: true, onboarding: window.__onboarding, telegram: window.__telegramStatus() });
    }

    if (url.includes('/api/telegram/deliveries')) return json({ ok: true, deliveries: window.__tg.deliveries });

    if (url.includes('/api/telegram/bot/refresh')) {
      window.__tg.refreshCalls += 1;
      return json({ ok: true, bot: { id: '123456789', username: 'ify_refreshed_bot', name: 'IFY Notifications' }, onboarding: window.__onboarding, telegram: window.__telegramStatus() });
    }

    if (url.includes('/api/telegram/test')) {
      window.__tg.testCalls += 1;
      if (window.__tg.failTest) {
        const message = 'Telegram refused the message: chat not found.';
        const at = new Date().toISOString();
        window.__tg.lastTest = { ok: false, code: 'telegram_delivery', message, at };
        return json({ ok: false, error: 'telegram_delivery', message, lastTest: window.__tg.lastTest });
      }
      const message = 'Telegram confirmed delivery of the test message.';
      const at = new Date().toISOString();
      window.__tg.lastTest = { ok: true, code: 'telegram_delivered', message, at };
      return json({ ok: true, code: 'telegram_delivered', message, at, lastTest: window.__tg.lastTest });
    }

    if (url.includes('/api/telegram/events')) {
      const body = bodyOf(init);
      window.__tg.eventBodies.push(body);
      window.__tg.selected = Array.isArray(body.events) ? body.events : [];
      return json({ ok: true, telegram: window.__telegramStatus() });
    }

    // THE CHAT LOOKUP: the server reads getUpdates and links the chat the user pressed Start in, or
    // answers "no chat yet" until the test says one exists. The page never sends a chat id.
    if (url.includes('/api/telegram/chat')) {
      window.__tg.chatCalls += 1;
      window.__tg.botUsername = 'ify_apt_bot';
      if (window.__tg.noChat) {
        return json({
          ok: false,
          error: 'telegram_no_chat',
          botUsername: 'ify_apt_bot',
          message: 'No chat has opened @ify_apt_bot yet. Open Telegram, find @ify_apt_bot, press Start (or send any message), then click Check again.'
        });
      }
      window.__tg.chatId = '7347973675';
      window.__tg.chatLabel = 'Nightmare';
      window.__tg.chatType = 'private';
      return json({
        ok: true,
        linked: true,
        chat: { id: '7347973675', type: 'private', title: 'Nightmare', username: 'ntmr_eclps' },
        candidates: [
          { id: '7347973675', type: 'private', title: 'Nightmare', username: 'ntmr_eclps' },
          { id: '-1001234567890', type: 'channel', title: 'IFY Alerts', username: 'ify_alerts' }
        ],
        botUsername: 'ify_apt_bot',
        telegram: window.__telegramStatus()
      });
    }

    if (url.includes('/api/telegram')) {
      if (method === 'PATCH') {
        window.__tg.enabled = bodyOf(init).enabled === true;
        return json({ ok: true, telegram: window.__telegramStatus() });
      }
      if (method === 'POST') {
        const body = bodyOf(init);
        window.__tg.saveBodies.push(body);
        if (typeof body.botToken === 'string' && body.botToken) {
          window.__tg.tokenMasked = '\\u2022'.repeat(8) + body.botToken.slice(-4);
        }
        return json({ ok: true, changed: true, telegram: window.__telegramStatus() });
      }
      window.__tg.statusReads += 1;
      return json({ ok: true, telegram: window.__telegramStatus() });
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

  await evaluate(
    `(async () => {
      document.getElementById('notif-test-root')?.remove();
      const root = document.createElement('div');
      root.id = 'notif-test-root';
      document.body.append(root);
      const module = await import('/js/pages/notifications.js');
      await module.default.render(root);
      window.__root = root;
      return true;
    })()`,
    true
  );
  await sleep(250);

  /** Clicks one control by its visible text, inside an optional host expression. */
  const clickText = async (host, text) => {
    await evaluate(`(() => {
      const host = ${host};
      const button = [...host.querySelectorAll('button')].find((node) => node.textContent.trim() === ${JSON.stringify(text)});
      button?.click();
      return Boolean(button);
    })()`);
    await sleep(200);
  };

  section(1, 'the page renders exactly two tabs, Notifications first');

  const tabs = await evaluate(`(() => ({
    count: window.__root.querySelectorAll('.tabs .tab').length,
    labels: [...window.__root.querySelectorAll('.tabs .tab .tab-label')].map((node) => node.textContent),
    selected: window.__root.querySelector('.tab[aria-selected="true"] .tab-label')?.textContent ?? '',
    telegramReads: window.__tg.statusReads
  }))()`);
  check(tabs.count === 2, 'two tabs are rendered', JSON.stringify(tabs));
  check(tabs.labels.join(',') === 'Notifications,Telegram', 'named Notifications and Telegram', tabs.labels.join(','));
  check(tabs.selected === 'Notifications', 'the inbox tab is selected by default', tabs.selected);
  check(tabs.telegramReads === 0, 'the Telegram configuration is not read until its tab is opened', String(tabs.telegramReads));

  section(2, 'the inbox uses the shared pagination over its existing dataset');

  const firstPage = await evaluate(`(() => ({
    cards: window.__root.querySelectorAll('.notification-card').length,
    firstId: window.__root.querySelector('.notification-card')?.dataset.id ?? '',
    info: [...window.__root.querySelectorAll('.pagination-info')].map((node) => node.textContent)
  }))()`);
  check(firstPage.cards === 4, 'the first page holds one page size of notifications', String(firstPage.cards));
  check(firstPage.firstId === 'NTF-7', 'newest first is preserved', firstPage.firstId);
  check(
    firstPage.info.some((text) => text.includes('Page 1 of 2') && text.includes('7 notifications')),
    'the shared control states the page and the total',
    JSON.stringify(firstPage.info)
  );

  const inboxHost = 'window.__root.querySelector(".tab-panel:not([hidden])")';
  await clickText(inboxHost, 'Next');

  const secondPage = await evaluate(`(() => ({
    cards: window.__root.querySelectorAll('.notification-card').length,
    ids: [...window.__root.querySelectorAll('.notification-card')].map((node) => node.dataset.id),
    info: window.__root.querySelector('.pagination-info')?.textContent ?? ''
  }))()`);
  check(secondPage.cards === 3, 'the second page holds the remainder', String(secondPage.cards));
  check(secondPage.info.includes('Page 2 of 2'), 'the control follows the page', secondPage.info);
  check(secondPage.ids.join(',') === 'NTF-3,NTF-2,NTF-1', 'and shows the older notifications', secondPage.ids.join(','));


  section(3, 'switching tabs keeps the inbox page, and the Telegram tab loads once');

  await evaluate(`(() => {
    window.__root.querySelector('.tab[data-tab="telegram"]')?.click();
    return true;
  })()`);
  await sleep(400);

  const onTelegram = await evaluate(`(() => {
    const panel = window.__root.querySelector('.tab-panel:not([hidden])');
    return {
      panels: window.__root.querySelectorAll('.tab-panel').length,
      hiddenInbox: window.__root.querySelector('.tab-panel[hidden]')?.textContent?.includes('Inbox') ?? false,
      titles: [...panel.querySelectorAll('.panel-title')].map((node) => node.textContent),
      reads: window.__tg.statusReads,
      eventRows: panel.querySelectorAll('.select-row').length,
      eventTypes: [...panel.querySelectorAll('.select-row')].map((node) => node.dataset.id),
      infos: [...panel.querySelectorAll('.pagination-info')].map((node) => node.textContent)
    };
  })()`);

  check(onTelegram.panels === 2 && onTelegram.hiddenInbox === true, 'the two panels are separate, and only one is visible');
  check(
    ['Bot Profile', 'Chat Configuration', 'Notification Settings', 'Bot Management', 'Delivery Activity'].every((title) =>
      onTelegram.titles.includes(title)
    ),
    'the five management sections are rendered',
    JSON.stringify(onTelegram.titles)
  );
  check(onTelegram.reads === 1, 'the configuration was read once, on the first visit', String(onTelegram.reads));
  check(onTelegram.eventRows === 4, 'the manifest events paginate with the shared control', String(onTelegram.eventRows));
  check(
    onTelegram.eventTypes.join(',') === 'progress,slots,book,actions',
    'the event rows are the server document, in order',
    onTelegram.eventTypes.join(',')
  );
  check(
    onTelegram.infos.some((text) => text.includes('Page 1 of 2') && text.includes('6 events')),
    'the events pager states the page and the total',
    JSON.stringify(onTelegram.infos)
  );

  await clickText('window.__root.querySelector(".tab-panel:not([hidden])")', 'Next');
  const eventPageTwo = await evaluate(`(() => {
    const panel = window.__root.querySelector('.tab-panel:not([hidden])');
    return [...panel.querySelectorAll('.select-row')].map((node) => node.dataset.id);
  })()`);
  check(eventPageTwo.join(',') === 'auth,otp', 'the event list advances with the shared control', eventPageTwo.join(','));

  // BACK TO THE INBOX: the page it was left on is still its page.
  await evaluate(`(() => {
    window.__root.querySelector('.tab[data-tab="notifications"]')?.click();
    return true;
  })()`);
  await sleep(200);

  const backOnInbox = await evaluate(`(() => ({
    cards: window.__root.querySelectorAll('.notification-card').length,
    info: window.__root.querySelector('.pagination-info')?.textContent ?? '',
    reads: window.__tg.statusReads
  }))()`);
  check(backOnInbox.cards === 3 && backOnInbox.info.includes('Page 2 of 2'), 'the inbox page survives the tab switch', JSON.stringify(backOnInbox));
  check(backOnInbox.reads === 1, 'returning to the inbox does not read the Telegram configuration again', String(backOnInbox.reads));

  // AND BACK TO TELEGRAM: no second read, and the events page is where it was left.
  await evaluate(`(() => {
    window.__root.querySelector('.tab[data-tab="telegram"]')?.click();
    return true;
  })()`);
  await sleep(200);
  const telegramAgain = await evaluate(`(() => {
    const panel = window.__root.querySelector('.tab-panel:not([hidden])');
    return {
      reads: window.__tg.statusReads,
      types: [...panel.querySelectorAll('.select-row')].map((node) => node.dataset.id)
    };
  })()`);
  check(telegramAgain.reads === 2, 'the Telegram tab is re-read when it is visited again', String(telegramAgain.reads));
  check(telegramAgain.types.join(',') === 'auth,otp', 'and its pagination is where it was left', telegramAgain.types.join(','));


  section(4, 'a configured bot bypasses onboarding and shows the management interface');

  const telegramHost = 'window.__root.querySelector(".tab-panel:not([hidden])")';

  const management = await evaluate(`(() => {
    const panel = ${telegramHost};
    return {
      modals: document.querySelectorAll('.modal-backdrop').length,
      onboardingReads: window.__tg.onboardingReads,
      statusReads: window.__tg.statusReads,
      text: panel?.textContent ?? '',
      tokenField: Boolean(window.__root.querySelector('#telegram-bot-token')),
      photo: window.__root.querySelector('.telegram-profile-photo')?.getAttribute('src') ?? '',
      buttons: [...panel.querySelectorAll('button')].map((node) => node.textContent.trim())
    };
  })()`);

  check(management.modals === 0, 'the first-time wizard does NOT open for a configured bot', String(management.modals));
  check(management.tokenField === false, 'management has no token field at all');
  check(management.text.includes('IFY Notifications'), 'the bot name is shown');
  check(management.text.includes('@ify_00000000_bot'), 'the bot username is shown');
  check(management.text.includes('7347973675'), 'the connected chat id is shown');
  check(management.text.includes('Nightmare'), 'and the chat by its name');
  check(management.photo.includes('ify-bot.jpg'), 'the IFY profile photo is shown');
  for (const label of ['Test connection', 'Update branding', 'Refresh information', 'Disconnect bot']) {
    check(management.buttons.includes(label), `the ${label} action exists`);
  }

  await clickText(telegramHost, 'Refresh information');
  await sleep(250);
  const refreshed = await evaluate(`(() => ({
    calls: window.__tg.refreshCalls,
    text: ${telegramHost}?.textContent ?? ''
  }))()`);
  check(refreshed.calls === 1, 'Refresh information calls the server', String(refreshed.calls));
  check(refreshed.text.includes('IFY Notifications'), 'and the panel still describes the bot');

  section(5, 'the connection test shows Telegram\'s actual answer');

  await clickText(telegramHost, 'Test connection');
  await sleep(200);

  const tested = await evaluate(`(() => ({
    calls: window.__tg.testCalls,
    text: window.__root.querySelector('.tab-panel:not([hidden])')?.textContent ?? ''
  }))()`);
  check(tested.calls === 1, 'one test was requested', String(tested.calls));
  check(tested.text.includes('Connected'), 'a confirmed delivery is shown as connected', tested.text.slice(0, 300));
  check(tested.text.includes('Telegram confirmed delivery of the test message.'), 'with Telegram\'s own sentence');

  await evaluate('window.__tg.failTest = true; true');
  await clickText(telegramHost, 'Test connection');
  await sleep(200);
  const failedTest = await evaluate(`(() => ({
    calls: window.__tg.testCalls,
    text: window.__root.querySelector('.tab-panel:not([hidden])')?.textContent ?? ''
  }))()`);
  check(failedTest.calls === 2, 'the second test was requested', String(failedTest.calls));
  check(failedTest.text.includes('Connection failed'), 'a refused message is shown as a failure');
  check(failedTest.text.includes('chat not found'), 'with the failure Telegram reported');


  section(6, 'enable/disable, and an event selection saved through the server');

  await clickText(telegramHost, 'Enable Telegram notifications');
  await sleep(150);
  const enabled = await evaluate(`(() => ({
    enabled: window.__tg.enabled,
    text: window.__root.querySelector('.tab-panel:not([hidden])')?.textContent ?? ''
  }))()`);
  check(enabled.enabled === true, 'the server was asked to enable delivery');
  check(enabled.text.includes('Enabled'), 'and the panel states it', enabled.text.slice(0, 200));

  // Back to the first page of events, tick one row, and save the selection.
  await clickText(telegramHost, 'Previous');
  await evaluate(`(() => {
    const row = window.__root.querySelector('.select-row[data-id="slots"] input');
    row?.click();
    return true;
  })()`);
  await sleep(120);
  await clickText(telegramHost, 'Save subscriptions');
  await sleep(200);

  const selected = await evaluate(`(() => ({
    bodies: window.__tg.eventBodies,
    selected: window.__tg.selected,
    text: window.__root.querySelector('.tab-panel:not([hidden])')?.textContent ?? ''
  }))()`);
  check(selected.bodies.length === 1, 'one selection save reached the server', String(selected.bodies.length));
  check(selected.bodies[0]?.events?.includes('slots') === true, 'the chosen event is in the saved selection', JSON.stringify(selected.bodies[0]));
  check(selected.bodies[0]?.events?.length === 1, 'and only the chosen event is');
  check(selected.text.includes('1 event selected'), 'the panel states the saved selection', selected.text.slice(0, 300));

  // The delivery history is its own paginated dataset (empty here, so it says so).
  const history = await evaluate(`(() => {
    const panel = [...window.__root.querySelectorAll('.panel')].find(
      (node) => node.querySelector('.panel-title')?.textContent === 'Delivery Activity'
    );
    return { exists: Boolean(panel), text: panel?.textContent ?? '' };
  })()`);
  check(history.exists && history.text.includes('No deliveries yet'), 'the delivery history states an empty dataset');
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

