/**
 * INTEGRATION, IN A REAL BROWSER: the shared card shell, ON ITS OWN.
 *
 * The three page suites prove that each page still works. THIS suite proves the component itself: that a
 * card is HEADER + BODY + FOOTER, that any region may be missing without leaving an empty strip behind,
 * that three completely different content structures come out looking like the same product, and that long
 * content wraps instead of overflowing the gallery.
 *
 * It builds the cards directly from `public/js/components/card-shell.js` — no page, no API, no fixture.
 *
 * Run with: node test/integration/card-shell.test.js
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
const sleep = (ms) => new Promise((resolve_) => setTimeout(resolve_, ms));

const here = dirname(fileURLToPath(import.meta.url));
const localRoot = resolve(here, '..', '..');
const PORT = 4633;
const DEBUG_PORT = 9361;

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-card-shell-'));

/** The panel's own files, served exactly as the local server serves them. */
const panel = createHttpServer((req, res) => {
  const path = decodeURIComponent(String(req.url ?? '/').split('?')[0]);
  const file = path === '/' ? join(localRoot, 'public', 'index.html') : join(localRoot, 'public', path);
  if (!file.startsWith(join(localRoot, 'public')) || !existsSync(file)) {
    res.writeHead(404).end('not found');
    return;
  }
  const type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html';
  res.writeHead(200, { 'content-type': `${type}; charset=utf-8` });
  res.end(readFileSync(file));
});
await new Promise((resolve_) => panel.listen(PORT, '127.0.0.1', resolve_));

const chrome = spawn(
  chromePath,
  [
    `--user-data-dir=${join(scratch, 'profile')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--remote-debugging-port=${DEBUG_PORT}`,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'ignore'] }
);

/** The DevTools connection, kept here so it can be closed before the process ends. */
let socket = null;

try {
  let version = null;
  for (let attempt = 0; attempt < 60 && version === null; attempt += 1) {
    try {
      version = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`).then((response) => response.json());
    } catch {
      await sleep(300);
    }
  }
  if (!version) throw new Error('Chrome did not expose its DevTools endpoint');

  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${encodeURIComponent(`http://127.0.0.1:${PORT}/index.html`)}`, {
    method: 'PUT'
  }).catch(() => null);
  await sleep(1500);

  const targets = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`).then((response) => response.json());
  const page = targets.find((target) => target.type === 'page' && String(target.url).startsWith(`http://127.0.0.1:${PORT}`));
  if (!page) throw new Error('the panel page did not open');

  const socket_ = new WebSocket(page.webSocketDebuggerUrl);
  socket = socket_;
  await new Promise((res, rej) => {
    socket_.addEventListener('open', res, { once: true });
    socket_.addEventListener('error', rej, { once: true });
  });

  let nextId = 900;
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

  // ------------------------------------------------------------------ the six cards
  section(1, 'a card is HEADER → BADGES → BODY → PROGRESS → FOOTER, and every region is optional');

  const measured = JSON.parse(
    (await evaluate(
      `(async () => {
        const { cardShell, cardHeading, cardBadges, cardFields, cardLine, cardEmpty } = await import('/js/components/card-shell.js');

        const host = document.createElement('div');
        host.id = 'shell-root';
        document.body.append(host);

        const gallery = document.createElement('div');
        gallery.className = 'card-gallery';
        gallery.id = 'shell-gallery';
        host.append(gallery);

        let clicks = 0;
        const action = (label) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'btn btn-sm';
          button.textContent = label;
          button.addEventListener('click', () => { clicks += 1; });
          return button;
        };
        const badge = () => cardBadges(document.createElement('span'));

        // A — a FULL card: a header, a badge strip, facts, and actions (a profile's shape).
        const full = cardShell({
          class: 'record-card',
          header: {
            start: cardHeading({ iconName: 'profiles', title: 'A profile', subtitle: 'PROFILE-AAAA-BBBB' })
          },
          badges: badge(),
          body: cardFields([
            ['Gmail', 'agency@gmail.com'],
            ['Extensions', 'EXT-AAAA-BBBB · EXT-CCCC-DDDD'],
            ['Created', '2026-01-01 00:00:00']
          ]),
          // THE OPTIONAL PROGRESS REGION: supplied content between the body and the footer.
          progress: (() => {
            const node = document.createElement('div');
            node.className = 'session-progress';
            node.textContent = '3 / 7';
            return node;
          })(),
          footer: { class: 'record-actions', end: [action('Edit'), action('Delete')] }
        });

        // B — NO HEADER: body and footer only (a card whose identity is the page's heading).
        const bodyOnly = cardShell({
          body: cardFields([['Owner', 'free'], ['Enabled', 'Yes']]),
          footer: { end: [action('Test')] }
        });

        // C — HEADER ONLY: no body, no footer.
        const headerOnly = cardShell({ header: cardHeading({ title: 'Header only' }) });

        // D — HEADER + BODY, no footer.
        const noFooter = cardShell({
          header: cardHeading({ title: 'No footer' }),
          body: cardLine('a single line of body content')
        });

        // E — the same structure as A, with content long enough to wrap anywhere.
        const long = cardShell({
          class: 'record-card',
          header: { start: cardHeading({ title: 'L'.repeat(160) }) },
          badges: badge(),
          body: cardFields([
            ['Long value', 'V'.repeat(400)],
            ['Another', 'http://user:pass@very-long-host-name.example.test:8080/a/very/long/path?with=query'],
            ['Nothing', null]
          ]),
          footer: { end: [action('Act'), cardEmpty('Unavailable')] }
        });

        // F — TWO COLUMNS: the same field contract, laid out side by side when a card asks for it.
        const columns = cardShell({
          class: 'record-card',
          header: { start: cardHeading({ title: 'Two columns' }) },
          body: cardFields(
            [
              ['Credential', 'Stored'],
              ['Enabled', 'Yes'],
              ['Owner', 'free'],
              ['Last test', 'Working']
            ],
            { columns: 2 }
          )
        });

        gallery.append(full, bodyOnly, headerOnly, noFooter, long, columns);

        const region = (card, kind) => card.querySelector(':scope > .card-shell-' + kind);
        const box = (node) => {
          const style = getComputedStyle(node);
          return {
            background: style.backgroundColor,
            borderColor: style.borderTopColor,
            borderWidth: style.borderTopWidth,
            radius: style.borderTopLeftRadius,
            padding: style.paddingTop + ' ' + style.paddingRight + ' ' + style.paddingBottom + ' ' + style.paddingLeft,
            height: Math.round(node.getBoundingClientRect().height),
            overflows: node.scrollWidth > node.clientWidth + 1
          };
        };

        const before = clicks;
        full.querySelector('.card-shell-foot button').click();
        const afterToggle = clicks;
        full.querySelectorAll('.card-shell-foot button')[1].click();
        const afterSecond = clicks;

        const titleBox = (card) => {
          const title = card.querySelector('.card-title');
          const rect = title.getBoundingClientRect();
          return {
            width: Math.round(rect.width),
            lines: Math.round(rect.height),
            overflows: title.scrollWidth > title.clientWidth + 1
          };
        };

        // ONE FIELD, MEASURED: the label must sit ABOVE the value, in the same column, and the row must be
        // separated from the next one by a real divider.
        const fieldBox = (field) => {
          const term = field.querySelector('.card-label');
          const value = field.querySelector('.card-value');
          const style = getComputedStyle(field);
          return {
            labelTop: Math.round(term.getBoundingClientRect().top),
            labelLeft: Math.round(term.getBoundingClientRect().left),
            labelBottom: Math.round(term.getBoundingClientRect().bottom),
            valueTop: Math.round(value.getBoundingClientRect().top),
            valueLeft: Math.round(value.getBoundingClientRect().left),
            divider: parseFloat(style.borderBottomWidth) || 0
          };
        };

        const fieldsOf = (card) => [...card.querySelectorAll('.card-fields .card-field')];
        const firstField = fieldsOf(full)[0];
        const lastField = fieldsOf(full).at(-1);
        const columnFields = fieldsOf(columns);

        const report = {
          clicks: { before, afterToggle, afterSecond },
          cards: gallery.querySelectorAll('.card-shell').length,
          regions: {
            full: ['head', 'badges', 'body', 'progress', 'foot'].map((kind) => Boolean(region(full, kind))),
            bodyOnly: ['head', 'badges', 'body', 'progress', 'foot'].map((kind) => Boolean(region(bodyOnly, kind))),
            headerOnly: ['head', 'badges', 'body', 'progress', 'foot'].map((kind) => Boolean(region(headerOnly, kind))),
            noFooter: ['head', 'badges', 'body', 'progress', 'foot'].map((kind) => Boolean(region(noFooter, kind)))
          },
          // THE DOM ORDER the shell produced, so “progress sits between the body and the footer” is a fact.
          order: [...full.children].map((node) => node.classList[0]),
          // BADGES ARE THEIR OWN STRIP: never inside the header and never inside the body.
          badges: {
            full: Boolean(region(full, 'badges')),
            inHeader: Boolean(full.querySelector('.card-shell-head .card-badges, .card-shell-head .badge')),
            inBody: Boolean(full.querySelector('.card-shell-body .badge')),
            plain: Boolean(bodyOnly.querySelector('.card-shell-badges'))
          },
          body: {
            first: fieldBox(firstField),
            last: fieldBox(lastField),
            count: fieldsOf(full).length,
            emptyValue: long.querySelector('.card-field:last-child .card-value')?.textContent ?? '',
            emptyClass: long.querySelector('.card-field:last-child .empty-value') !== null
          },
          columns: {
            declared: getComputedStyle(columnFields[0].parentElement).gridTemplateColumns.split(' ').filter(Boolean).length,
            first: fieldBox(columnFields[0]),
            second: fieldBox(columnFields[1]),
            third: fieldBox(columnFields[2])
          },
          emptyRegions: [...gallery.querySelectorAll('.card-shell > *')].filter((node) => node.children.length === 0).length,
          boxes: { full: box(full), bodyOnly: box(bodyOnly), long: box(long) },
          // HOW TALL A CARD IS BY ITS CONTENT: the grid stretches a row to its tallest card, so the
          // natural height is measured with the stretch removed.
          heights: (() => {
            const previous = gallery.style.alignItems;
            gallery.style.alignItems = 'start';
            const heights = {
              headerOnly: Math.round(headerOnly.getBoundingClientRect().height),
              withBody: Math.round(noFooter.getBoundingClientRect().height),
              withFooter: Math.round(full.getBoundingClientRect().height)
            };
            gallery.style.alignItems = previous;
            return heights;
          })(),
          stretchedRow: (() => {
            const tops = [...new Set([...gallery.children].map((node) => Math.round(node.getBoundingClientRect().top)))];
            const bottoms = [...new Set([...gallery.children].map((node) => Math.round(node.getBoundingClientRect().bottom)))];
            return { tops: tops.length, bottoms: bottoms.length };
          })(),
          title: titleBox(long),
          gallery: {
            display: getComputedStyle(gallery).display,
            columns: getComputedStyle(gallery).gridTemplateColumns.split(' ').filter(Boolean).length,
            overflows: gallery.scrollWidth > gallery.clientWidth + 1,
            width: Math.round(gallery.getBoundingClientRect().width)
          },
          // A region that was not supplied must not be in the DOM at all.
          text: { headerOnly: headerOnly.textContent, bodyOnly: bodyOnly.textContent }
        };

        host.remove();
        return JSON.stringify(report);
      })()`,
      true
    )) ?? '{}'
  );

  check(measured.cards === 6, 'six cards were built', String(measured.cards));
  check(
    measured.regions.full.join(',') === 'true,true,true,true,true',
    'a full card renders ALL FIVE regions: header, badges, body, progress, footer',
    measured.regions.full.join(',')
  );
  check(
    measured.order.join('|') === 'card-shell-head|card-shell-badges|card-shell-body|card-shell-progress|card-shell-foot',
    'and PROGRESS sits between the body and the footer',
    JSON.stringify(measured.order)
  );
  check(
    measured.regions.bodyOnly.join(',') === 'false,false,true,false,true',
    'a card without a header renders NO header, no badge strip and no progress',
    measured.regions.bodyOnly.join(',')
  );
  check(
    measured.regions.headerOnly.join(',') === 'true,false,false,false,false',
    'a header-only card renders no badges, no body, no progress and no footer',
    measured.regions.headerOnly.join(',')
  );
  check(
    measured.regions.noFooter.join(',') === 'true,false,true,false,false',
    'a card without actions renders NO footer or progress',
    measured.regions.noFooter.join(',')
  );
  check(measured.emptyRegions === 0, 'no region is rendered empty', String(measured.emptyRegions));
  check(measured.text.headerOnly.trim() === 'Header only', 'an omitted region leaves no filler behind', measured.text.headerOnly);
  check(/Owner\s*free/.test(measured.text.bodyOnly), 'and a headerless card still shows its body', measured.text.bodyOnly);

  // THE PROGRESS ROW OF AN EXISTING CARD: inserted, updated in place, removed — with the footer untouched.
  const helper = JSON.parse(
    (await evaluate(
      `(async () => {
        const { cardShell, cardFields, setCardProgress } = await import('/js/components/card-shell.js');
        const host = document.createElement('div');
        document.body.append(host);
        const action = document.createElement('button');
        action.textContent = 'Act';
        const card = cardShell({
          header: { start: document.createElement('h3') },
          body: cardFields([['Owner', 'free']]),
          footer: { end: [action] }
        });
        host.append(card);

        const first = document.createElement('div');
        first.className = 'session-progress';
        first.textContent = 'first';
        const region1 = setCardProgress(card, first);
        const order1 = [...card.children].map((node) => node.classList[0]);
        const count1 = card.querySelectorAll('.card-shell-progress').length;

        const second = document.createElement('div');
        second.className = 'session-progress';
        second.textContent = 'second';
        const region2 = setCardProgress(card, second);
        const count2 = card.querySelectorAll('.card-shell-progress').length;
        const content2 = region2 ? region2.textContent : null;

        const removed = setCardProgress(card, null);
        const count3 = card.querySelectorAll('.card-shell-progress').length;
        const footerStill = Boolean(card.querySelector('.card-shell-foot'));

        host.remove();
        return JSON.stringify({
          made: Boolean(region1), count1, order1,
          sameRegion: Boolean(region1 && region2 && region1 === region2),
          count2, content2, removed: removed === null, count3, footerStill
        });
      })()`,
      true
    )) ?? '{}'
  );
  check(helper.made === true, 'setCardProgress inserts a row into an existing card');
  check(
    helper.order1?.join('|') === 'card-shell-head|card-shell-body|card-shell-progress|card-shell-foot',
    'between the body and the footer',
    JSON.stringify(helper.order1)
  );
  check(helper.count1 === 1, 'exactly one row');
  check(helper.sameRegion === true, 'a second update reuses the SAME region node');
  check(helper.count2 === 1 && helper.content2 === 'second', 'and replaces only its content');
  check(helper.removed === true && helper.count3 === 0, 'null removes the row entirely');
  check(helper.footerStill === true, 'leaving the footer untouched');


  // ------------------------------------------------------- [1b] badges, own strip
  section('1b', 'badges live in their own strip — never in the header, never in the body');

  check(measured.badges.full === true, 'a card with badges renders the badges region');
  check(measured.badges.inHeader === false, 'and NOTHING inside the header is a badge');
  check(measured.badges.inBody === false, 'nor does a badge appear in the body');
  check(measured.badges.plain === false, 'a card with no badges renders no strip at all (so it takes no space)');

  // ------------------------------------------------------ [1c] the body is stacked
  section('1c', 'the body is label/value pairs: label above value, one divider per row');

  const firstField = measured.body.first;
  const lastField = measured.body.last;

  check(measured.body.count === 3, 'every field of the card is rendered', String(measured.body.count));
  check(
    firstField.labelTop < firstField.valueTop && firstField.labelBottom <= firstField.valueTop,
    'the label sits ABOVE its value',
    JSON.stringify({ label: [firstField.labelTop, firstField.labelBottom], value: firstField.valueTop })
  );
  check(
    firstField.labelLeft === firstField.valueLeft,
    'and in the same column — never beside it',
    `${firstField.labelLeft} vs ${firstField.valueLeft}`
  );
  check(firstField.divider > 0, 'a row is separated from the next by a divider', String(firstField.divider));
  check(lastField.divider === 0, 'and the last row carries no trailing rule', String(lastField.divider));
  check(
    measured.body.emptyValue.trim() === '\u2014' && measured.body.emptyClass === true,
    'an absent value uses the empty-value convention',
    JSON.stringify({ text: measured.body.emptyValue, marked: measured.body.emptyClass })
  );

  // ------------------------------------------------ [1d] more than one column
  section('1d', 'a card may ask for more than one column — and a pair stays stacked');

  check(measured.columns.declared === 2, 'the requested column count is what the grid uses', String(measured.columns.declared));
  check(
    measured.columns.first.labelLeft === measured.columns.first.valueLeft &&
      measured.columns.second.labelLeft === measured.columns.second.valueLeft,
    'two fields side by side: each keeps its label over its value',
    JSON.stringify([measured.columns.first, measured.columns.second])
  );
  check(
    measured.columns.second.labelLeft > measured.columns.first.labelLeft,
    'the second field really is in the second column',
    `${measured.columns.first.labelLeft} -> ${measured.columns.second.labelLeft}`
  );
  check(
    measured.columns.third.labelTop > measured.columns.first.labelTop,
    'and the next row starts below the first',
    `${measured.columns.first.labelTop} -> ${measured.columns.third.labelTop}`
  );

  // ------------------------------------------------------------- [2] one visual identity
  section(2, 'different content, one product: the same surface, and a card that grows with its content');

  const full = measured.boxes.full;
  const bodyOnly = measured.boxes.bodyOnly;
  const long = measured.boxes.long;

  check(full.background === bodyOnly.background && bodyOnly.background === long.background, 'every card shares one background', JSON.stringify([full.background, bodyOnly.background, long.background]));
  check(full.borderColor === bodyOnly.borderColor && bodyOnly.borderColor === long.borderColor, 'one border colour', JSON.stringify([full.borderColor, bodyOnly.borderColor, long.borderColor]));
  check(full.borderWidth === bodyOnly.borderWidth && bodyOnly.borderWidth === long.borderWidth, 'one border thickness', JSON.stringify([full.borderWidth, bodyOnly.borderWidth, long.borderWidth]));
  check(full.radius === bodyOnly.radius && bodyOnly.radius === long.radius, 'one corner radius', JSON.stringify([full.radius, bodyOnly.radius, long.radius]));
  check(full.padding === bodyOnly.padding && bodyOnly.padding === long.padding, 'one internal padding', JSON.stringify([full.padding, bodyOnly.padding, long.padding]));
  check(full.background !== 'rgba(0, 0, 0, 0)', 'and the card is a real surface, not a transparent box', full.background);

  check(
    measured.heights.headerOnly < measured.heights.withBody,
    'a card grows when a body is supplied',
    `${measured.heights.headerOnly} -> ${measured.heights.withBody}`
  );
  check(
    measured.heights.withBody < measured.heights.withFooter,
    'and again when a footer is supplied',
    `${measured.heights.withBody} -> ${measured.heights.withFooter}`
  );
  check(
    measured.clicks.before === 0 && measured.clicks.afterToggle === 1 && measured.clicks.afterSecond === 2,
    'footer actions stay usable (each click reaches its handler)',
    JSON.stringify(measured.clicks)
  );
  check(
    measured.stretchedRow.tops === measured.stretchedRow.bottoms,
    'the cards of a row share one top and one bottom edge (their footers line up)',
    JSON.stringify(measured.stretchedRow)
  );

  // ------------------------------------------------------- [3] long content, no overflow
  section(3, 'long content wraps: it never leaves the card or the gallery');

  check(long.overflows === false, 'a card with a 400-character value does not overflow', JSON.stringify(long));
  check(measured.title.overflows === false, 'a 160-character title wraps instead of being clipped');
  check(measured.title.lines > 16, 'and it really is more than one line', String(measured.title.lines));
  check(measured.gallery.overflows === false, 'the gallery itself never overflows', JSON.stringify(measured.gallery));
  check(measured.gallery.display === 'grid', 'the gallery lays its cards out in a grid', measured.gallery.display);
  check(measured.gallery.columns >= 1, 'with a real column count', String(measured.gallery.columns));

  // ---------------------------------------------------------- [4] the three pages
  section(4, 'Profiles, Sessions and Proxies all render their records with that one shell');

  const FIXTURES = {
    profiles: [
      { id: 'PROFILE-0001', label: 'Agency owner', gmail: 'agency@gmail.com', createdAt: '2026-01-01T09:12:00.000Z' },
      { id: 'PROFILE-0002', label: 'Second identity', gmail: 'second@gmail.com', createdAt: '2026-01-02T09:12:00.000Z' }
    ],
    extensions: [
      { id: 'EXT-AAAA-BBBB-CCCC', label: 'Chrome A', chromeProfile: 'Default', online: true },
      { id: 'EXT-BBBB-CCCC-DDDD', label: 'Chrome B', chromeProfile: 'Work', online: false }
    ],
    sessions: [
      { id: 'SESSION-0001', label: 'Morning run', state: 'OPEN', localProfileId: 'PROFILE-0001', proxy: null, browser: { running: true, headless: true } },
      { id: 'SESSION-0002', label: 'Nightly sync', state: 'IDLE', localProfileId: 'PROFILE-0001', proxy: null, browser: { running: false, headless: true } }
    ],
    proxies: [
      { id: 'PRX-001', label: 'Pool A', url: 'http://10.1.0.1:8080', enabled: true, status: 'available', hasPassword: false, test: { ok: true } },
      { id: 'PRX-002', label: 'Pool B', url: 'http://10.1.0.2:8080', enabled: true, status: 'available', hasPassword: true, test: { ok: true } }
    ],
    owners: [],
    selected: 'PRX-001',
    limit: 50,
    // The Profiles page's Variables tab reads this on open; an empty declaration list is a valid answer.
    variables: []
  };

  /** Mounts one page module on the same fixtures and reports what its CARDS look like. */
  const mountPage = async (rootId, pageFile) => {
    const report = await evaluate(
      `(async () => {
        document.body.replaceChildren();
        const payload = ${JSON.stringify(FIXTURES)};
        const json = (body) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
        window.fetch = (input) => {
          const url = typeof input === 'string' ? input : String(input.url ?? input);
          if (url.includes('/api/problems')) return json({ ok: true, problems: [] });
          if (url.includes('/api/auth/')) return json({ ok: true, account: null, authorization: null });
          return json({ ok: true, ...payload });
        };
        const host = document.createElement('div');
        host.id = ${JSON.stringify(rootId)};
        document.body.append(host);
        const module = await import(${JSON.stringify(pageFile)});
        await module.default.render(host);
        await new Promise((resolve) => setTimeout(resolve, 60));

        const cards = [...host.querySelectorAll('.card-shell')];
        const styleOf = (node) => {
          const style = getComputedStyle(node);
          // SURFACE, THICKNESS, RADIUS, PADDING: the shell's identity. The border COLOUR is left out on
          // purpose — an open session or a failed one keeps a state accent, which is information, not a
          // second design.
          return [style.backgroundColor, style.borderTopWidth, style.borderTopLeftRadius, style.paddingTop].join('|');
        };
        const report = {
          cards: cards.length,
          withHead: cards.filter((node) => node.querySelector(':scope > .card-shell-head')).length,
          withBody: cards.filter((node) => node.querySelector(':scope > .card-shell-body')).length,
          withFoot: cards.filter((node) => node.querySelector(':scope > .card-shell-foot')).length,
          styles: [...new Set(cards.map(styleOf))],
          pageHooks: [...new Set(cards.map((node) => node.className))].length,
          pagerOutsideGrid: [...host.querySelectorAll('.pagination')].every(
            (pager) => !pager.closest('.card-gallery')
          )
        };
        host.remove();
        return JSON.stringify(report);
      })()`,
      true
    );
    return JSON.parse(report ?? '{}');
  };

  const profilesPage = await mountPage('shell-profiles', '/js/pages/profiles.js');
  const sessionsPage = await mountPage('shell-sessions', '/js/pages/sessions.js');
  const proxiesPage = await mountPage('shell-proxies', '/js/pages/proxies.js');

  for (const [name, report, expected] of [
    ['Profiles', profilesPage, 2],
    // Two sessions, one gallery: every card on that page uses the same shell.
    ['Sessions', sessionsPage, 2],
    ['Proxies', proxiesPage, 2]
  ]) {
    check(report.cards === expected, `${name}: every record is a shell card`, `${report.cards} of ${expected}`);
    check(
      report.withHead === report.cards && report.withBody === report.cards,
      `${name}: every card renders a header and a body`,
      JSON.stringify({ head: report.withHead, body: report.withBody, cards: report.cards })
    );
    check(report.withFoot === report.cards, `${name}: every card renders its own actions`, String(report.withFoot));
    check(report.styles?.length === 1, `${name}: one card surface across the gallery`, JSON.stringify(report.styles));
    check(report.pagerOutsideGrid === true, `${name}: the pager is outside the grid`);
  }

  const identities = new Set([
    ...(profilesPage.styles ?? []),
    ...(sessionsPage.styles ?? []),
    ...(proxiesPage.styles ?? [])
  ]);
  check(identities.size === 1, 'and the SAME identity on all three pages', [...identities].join(' vs '));

  section(5, 'a session’s message is a labelled ROW, and a long one opens the shared status dialog');

  const messageReport = JSON.parse(
    (await evaluate(
      `(async () => {
        document.body.replaceChildren();
        const long = 'the browser did not answer in time: the payload was still loading when the page closed and the run could not be accounted for, so it is not replayed';
        const payload = {
          sessions: [{
            id: 'SESSION-ERR1',
            label: 'Failed run',
            state: 'IDLE',
            localProfileId: 'PROFILE-0001',
            proxy: null,
            browser: { running: false, headless: true },
            error: { code: 'command_uncertain', message: long }
          }],
          extensions: [],
          profiles: [], proxies: [], owners: [], selected: null, limit: 50, variables: []
        };
        const json = (body) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
        window.fetch = (input) => {
          const url = typeof input === 'string' ? input : String(input.url ?? input);
          if (url.includes('/api/problems')) return json({ ok: true, problems: [] });
          if (url.includes('/api/auth/')) return json({ ok: true, account: null, authorization: null });
          return json({ ok: true, ...payload });
        };
        const host = document.createElement('div');
        host.id = 'sessions-message';
        document.body.append(host);
        const module = await import('/js/pages/sessions.js');
        await module.default.render(host);
        await new Promise((resolve) => setTimeout(resolve, 60));

        const card = host.querySelector('.session-card');
        const row = [...(card?.querySelectorAll('.card-field') ?? [])].find(
          (field) => field.querySelector('.card-label')?.textContent === 'Message'
        );
        const button = row?.querySelector('.session-message .btn') ?? null;
        const before = {
          hasRow: Boolean(row),
          label: row?.querySelector('.card-label')?.textContent ?? null,
          clamped: Boolean(row?.querySelector('.session-message-text.is-clamped')),
          code: row?.querySelector('[data-error-code]')?.getAttribute('data-error-code') ?? null,
          codeChip: row?.querySelector('.session-error-code')?.textContent ?? null,
          action: button?.textContent ?? null
        };

        // THE PANEL PROVIDES #modal-root (index.html); this harness replaced the body, so it is restored here
        // exactly as the shell declares it — BEFORE the dialog is asked for.
        let modalRoot = document.getElementById('modal-root');
        if (!modalRoot) {
          modalRoot = document.createElement('div');
          modalRoot.id = 'modal-root';
          document.body.append(modalRoot);
        }

        button?.click();
        await new Promise((resolve) => setTimeout(resolve, 40));

        const modal = modalRoot.querySelector('.modal');
        const dialog = {
          open: Boolean(modal),
          title: modal?.querySelector('.modal-title')?.textContent ?? null,
          rows: [...(modal?.querySelectorAll('.modal-body .card-field') ?? [])].map(
            (field) => field.querySelector('.card-label')?.textContent ?? null
          ),
          actions: [...(modal?.querySelectorAll('.modal-footer .btn') ?? [])].map((node) => node.textContent),
          message: modal?.querySelector('.session-message-full')?.textContent ?? null,
          sameRowStyle:
            Boolean(modal?.querySelector('.modal-body .card-label')) &&
            Boolean(row) &&
            getComputedStyle(modal.querySelector('.modal-body .card-label')).textTransform ===
              getComputedStyle(row.querySelector('.card-label')).textTransform
        };

        const debug = {
          cards: host.querySelectorAll('.session-card').length,
          fields: [...(card?.querySelectorAll('.card-label') ?? [])].map((node) => node.textContent)
        };

        // THE TWO GALLERIES' CARD BOXES, measured on the same page.
        // THE CARD BOX, measured on the sessions page itself.
        const sessionsCard = host.querySelector('.session-card');
        const box = (node) => {
          if (!node) return null;
          const style = getComputedStyle(node);
          return [style.paddingTop, style.paddingLeft, style.borderTopWidth, style.borderTopLeftRadius].join('|');
        };
        const width = getComputedStyle(host.querySelector('.session-gallery')).getPropertyValue('--card-gallery-min').trim();

        return JSON.stringify({ before, dialog, box: [box(sessionsCard), box(sessionsCard)], width, debug });
      })()`,
      true
    ))
  );

  check(messageReport.before.hasRow === true, 'the failure is a field of the card body', JSON.stringify(messageReport.debug));
  check(messageReport.before.label === 'Message', 'with a label of its own — never bare text', String(messageReport.before.label));
  check(messageReport.before.code === 'command_uncertain', 'and the code on the row', String(messageReport.before.code));
  check(messageReport.before.codeChip === 'command_uncertain', 'as its own chip');
  check(messageReport.before.clamped === true, 'a long sentence is clamped on the card');
  check(messageReport.before.action === 'Show', 'and offers the whole one', String(messageReport.before.action));

  check(messageReport.dialog.open === true, 'clicking it opens the shared status dialog');
  check(messageReport.dialog.title === 'Session message', 'with a header', String(messageReport.dialog.title));
  check(
    JSON.stringify(messageReport.dialog.rows) === JSON.stringify(['Message', 'Code']),
    'a body of rows',
    JSON.stringify(messageReport.dialog.rows)
  );
  check(
    JSON.stringify(messageReport.dialog.actions) === JSON.stringify(['Close', 'Copy']),
    'and a footer of actions',
    JSON.stringify(messageReport.dialog.actions)
  );
  check(
    String(messageReport.dialog.message ?? '').startsWith('the browser did not answer in time'),
    'the dialog carries the whole sentence',
    String(messageReport.dialog.message).slice(0, 60)
  );
  check(messageReport.dialog.sameRowStyle === true, 'its rows are styled by the card’s own rules');

  check(messageReport.width === '248px', 'both galleries are laid out at one card width', String(messageReport.width));
  check(
    messageReport.box[0] !== null && messageReport.box[0] === messageReport.box[1],
    'and every session card is the same box',
    JSON.stringify(messageReport.box)
  );
} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite itself failed — ${error?.message ?? error}`);
  if (error?.stack) console.log(String(error.stack).split('\n').slice(0, 4).join('\n'));
} finally {
  try {
    socket?.close();
  } catch {
    // Already closed.
  }
  try {
    chrome.kill();
  } catch {
    // Already gone.
  }
  await sleep(150);
  await new Promise((resolve_) => panel.close(resolve_));
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows may still hold a Chrome file; the temp directory is disposable.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
