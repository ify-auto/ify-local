/**
 * Unit test: THE STORE TELLS THE TRUTH ABOUT WHAT CHANGED — and says nothing when nothing did.
 *
 * This is the rule that makes the panel stop blinking. A six-second poll that finds the same bytes must
 * cost nothing: no new objects (so a page can compare by reference), no write, and no notification at all.
 *
 * WHAT IS REAL: `core/state.js` exactly as the browser loads it. WHAT IS STUBBED: `fetch`, so a document
 * can be held still, changed by one key, failed, or recovered.
 *
 * Run with: node test/unit/live-update.test.js
 */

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

/** The documents the shell reads, keyed by the tail of the route. */
const documents = {
  status: { service: 'ify-local', version: '1.0.0', time: '2026-01-01T00:00:00.000Z', account: { state: 'signed_in' } },
  auth: { account: { state: 'signed_in', profileId: null } },
  sessions: { sessions: [], counts: { total: 0 } },
  payloads: { status: { payloadId: null }, payloads: [] },
  proxies: { proxies: [], selected: null },
  'gmail/status': { gmail: { connected: false } }
};

/** Routes that must FAIL, by document key. */
const broken = new Set();

/** How many requests have been made, so a test can prove one read happened. */
let calls = 0;

globalThis.fetch = async (path) => {
  calls += 1;
  const key = String(path).replace(/^\/api\//, '');
  if (broken.has(key)) {
    return new Response(JSON.stringify({ ok: false, error: 'boom', message: 'the route failed' }), {
      status: 500,
      headers: { 'content-type': 'application/json' }
    });
  }
  return new Response(JSON.stringify(documents[key] ?? {}), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
};

const { store } = await import('../../public/js/core/state.js');

/** Collects every notification, so "did anything repaint?" is a count. */
const seen = [];
store.subscribe((_, meta) => seen.push(meta?.changed ?? []));
const reset = () => {
  seen.length = 0;
};

// ------------------------------------------------------------------ [1] same bytes, no work
section(1, 'a poll that finds the same documents notifies nobody');

{
  reset();
  const first = await store.refresh();
  check(first.changed.length === 6, 'the first read reports every document', JSON.stringify(first.changed));
  check(seen.length === 1, 'and notifies exactly once', String(seen.length));

  const statusRef = store.data.status;
  const proxiesRef = store.data.proxies;

  reset();
  const second = await store.refresh();
  check(second.changed.length === 0, 'a second read of the same bytes reports NOTHING', JSON.stringify(second.changed));
  check(seen.length === 0, 'and does not notify at all — no listener can repaint', String(seen.length));
  check(store.data.status === statusRef, 'the unchanged document keeps its OBJECT IDENTITY');
  check(store.data.proxies === proxiesRef, 'and so does every other one');
}

// ------------------------------------------------------------------ [2] one key moved
section(2, 'exactly the document that moved is reported, and only its objects change');

{
  reset();
  documents.proxies = { proxies: [{ id: 'PRX-1', host: '10.0.0.1', port: 8080, enabled: true }], selected: null };
  const statusRef = store.data.status;

  const result = await store.refresh();
  check(result.changed.join(',') === 'proxies', 'only `proxies` is reported', result.changed.join(','));
  check(seen.length === 1, 'and one notification was sent', String(seen.length));
  check(seen[0].join(',') === 'proxies', 'carrying that key', seen[0].join(','));
  check(store.data.status === statusRef, 'the untouched document keeps its identity');
  check(store.data.proxies.proxies.length === 1, 'the moved one holds the new value');
}

// ------------------------------------------------------------------ [3] loading is not a change
section(3, 'an in-flight read does not notify, so nothing repaints twice per poll');

{
  reset();
  const pending = store.refresh();
  // The read has started; NOTHING has been announced for that fact.
  check(seen.length === 0, 'no notification while the read is in flight', String(seen.length));
  await pending;
  check(seen.length <= 1, 'and the completion notifies at most once', String(seen.length));
}

// ------------------------------------------------------------------ [4] one at a time
section(4, 'a second read while one is in flight is refused, and cannot double the work');

{
  reset();
  const first = store.refresh();
  const before = calls;
  const second = await store.refresh();
  check(second.changed.length === 0, 'the overlapping read returns immediately with nothing', JSON.stringify(second));
  check(calls === before, 'and made NO request', `${calls - before} request(s)`);
  await first;
  check(seen.length <= 1, 'so at most one notification came out of the pair', String(seen.length));
}

// ------------------------------------------------------------------ [5] failure and recovery
section(5, 'a failed read is recorded, keeps the last good data, and clears when it recovers');

{
  reset();
  const proxiesRef = store.data.proxies;
  broken.add('proxies');

  const failed = await store.refresh();
  check(failed.changed.includes('proxies'), 'the failure is reported as a change', JSON.stringify(failed.changed));
  check(store.errors.proxies === 'the route failed', 'the reason is recorded', String(store.errors.proxies));
  check(store.data.proxies === proxiesRef, 'and the previous document is KEPT (a page keeps its data)');

  reset();
  const stillFailing = await store.refresh();
  check(stillFailing.changed.length === 0, 'the same failure again is not a new change', JSON.stringify(stillFailing.changed));
  check(seen.length === 0, 'so it does not repaint again', String(seen.length));

  broken.delete('proxies');
  reset();
  const recovered = await store.refresh();
  check(recovered.changed.includes('proxies'), 'the recovery is a change', JSON.stringify(recovered.changed));
  check(!('proxies' in store.errors), 'the error is cleared');
  check(seen.length === 1, 'and the surfaces are told once', String(seen.length));
}

// ------------------------------------------------------------------ [6] the contract pages rely on
section(6, 'the gallery can reuse a card, and every page that rebuilds a list opts in');

{
  const { readFileSync } = await import('node:fs');
  const read = (path) => readFileSync(new URL(`../../public/js/${path}`, import.meta.url), 'utf8');

  const gallery = read('components/gallery.js');
  check(/signature = null/.test(gallery), 'the gallery takes a `signature` option');
  check(/function signatureOf\(/.test(gallery), 'and compares it before building a card');
  check(/signatures\.get\(key\) === mark/.test(gallery), 'keeping the node when it has not moved');
  check(/if \(mark === pagerMark\) return;/.test(gallery), 'the pager is rebuilt only when its numbers move');

  for (const page of ['pages/profiles.js', 'pages/proxies.js', 'pages/sessions.js']) {
    check(/signature: \(/.test(read(page)), `${page} passes a signature`);
  }

  const state = read('core/state.js');
  check(/function sameDocument/.test(state), 'the store compares documents structurally');
  check(/if \(changed\.length === 0\) return \{ changed \};/.test(state), 'and stops before notifying when nothing moved');
  check(/notify\(changed\)/.test(state), 'naming the keys that did');

  const sessions = read('core/session-state.js');
  check(/function sameSnapshot/.test(sessions), 'a session write that changed nothing is skipped');
  check(/if \(added > 0 \|\| removed > 0\) announce/.test(sessions), 'and a read that found the same rows announces nothing');

  const dashboard = read('pages/dashboard.js');
  check(/nextBodyMark === bodyMark/.test(dashboard), 'the dashboard guards its body');
  check(/nextStripMark !== stripMark/.test(dashboard), 'and its metric strip');
  check(/localTimeNode/.test(dashboard), 'with the clock as one live node, not a rebuild reason');
}

// ------------------------------------------------------------------ [7] the stream hears everything
section(7, 'the browser subscribes to EXACTLY the events the server publishes');

{
  /**
   * THE REGRESSION THAT MADE A PARENT'S START LOOK DEAD.
   *
   * `EventSource` listeners are opt-in: the server can publish `session.group.result` all day, and a browser that
   * never added a listener for that name simply drops the frame. That is what happened — the group events were
   * added to the observer and not to the stream's list, so a Start left its card on "Starting" until a safety
   * timeout, showed no summary and no error, and never opened a winner's Profile window. Two lists, one truth:
   * this asserts they are the same list.
   */
  const { SESSION_EVENTS } = await import('../../public/js/core/session-stream.js');
  const { OBSERVED } = await import('../../src/session/observer.js');

  const published = Object.values(OBSERVED).sort();
  const subscribed = [...SESSION_EVENTS].sort();

  check(
    subscribed.join('|') === published.join('|'),
    'the stream subscribes to every event the observer publishes',
    `subscribed=${subscribed.join(',')} published=${published.join(',')}`
  );
  for (const name of ['session.group', 'session.group.result', 'session.group.completed']) {
    check(SESSION_EVENTS.includes(name), `it hears \`${name}\``, SESSION_EVENTS.join(','));
  }
  check(
    new Set(SESSION_EVENTS).size === SESSION_EVENTS.length,
    'with no name listed twice',
    SESSION_EVENTS.join(',')
  );
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

