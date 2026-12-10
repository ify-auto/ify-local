/**
 * Unit test: the LOCAL notification inbox and the socket's notification lane.
 *
 * WHAT THIS PROVES
 *
 *   1. the standard envelope is validated before anything is stored
 *   2. an entry is kept for 24 hours from RECEIPT, then removed
 *   3. entries survive a database restart; expired ones do not
 *   4. a duplicate id never creates a second inbox entry
 *   5. `notification` frames reach the inbox handler and NEVER the payload update handler
 *   6. a malformed notification is reported and dropped without closing the socket
 *   7. notification data is optional, stored and listed unchanged, and data that cannot be
 *      rendered never prevents the notification from being accepted
 *
 * The database is a real temporary SQLite file (so a restart is a real close/reopen), and the
 * socket is the real `createUpdateSocket` with a fake transport — no network, no Chrome.
 *
 * Run with: node test/unit/notifications.test.js
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as db from '../../src/sqlite/index.js';
import * as inboxStore from '../../src/notifications/store.js';
import { createInbox } from '../../src/notifications/inbox.js';
import { createNotificationObserver } from '../../src/notifications/observer.js';
import { createUpdateSocket, validateFrame } from '../../src/payload/updates.js';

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-notifications-'));
const databaseFile = join(scratch, 'local.db');

db.open(databaseFile);

const HOUR = 60 * 60 * 1000;
// The suite's reference instant is RELATIVE to the real clock: the inbox expires entries 24
// hours after receipt, so a hardcoded past date would make a later run's "unread" and
// "duplicate" assertions depend on the calendar rather than on the behaviour under test. The
// notification's own `at` stays a fixed timestamp (it is display data, not an expiry).
const T = Date.now();

/** A complete notification payload (the frame's `data`). */
const notification = (overrides = {}) => ({
  id: 'NTF-RB23-F3C0-0AZOP',
  event: 'payload.updated',
  title: 'Appointment found',
  message: 'A matching appointment was found.',
  at: '2026-11-21T00:00:00.000Z',
  ...overrides
});

// ------------------------------------------------------------------ [1] validation
section(1, 'the standard envelope is validated before it is stored');

{
  const valid = inboxStore.validate(notification());
  check(valid.ok === true, 'a complete notification is accepted');
  check(
    JSON.stringify(Object.keys(valid.notification ?? {}).sort()) === JSON.stringify(['at', 'event', 'id', 'message', 'title']),
    'only the five standard fields are kept',
    JSON.stringify(valid.notification)
  );
  check(valid.notification?.at === '2026-11-21T00:00:00.000Z', 'the timestamp is normalized', valid.notification?.at);

  const extra = inboxStore.validate(notification({ severity: 'high', action: { url: 'x' } }));
  check(extra.ok === true && !('severity' in extra.notification) && !('action' in extra.notification), 'arbitrary fields are not stored');

  // THE EVENT DATA IS OPTIONAL AND KEPT AS RECEIVED.
  const eventData = { step: 2, nested: { tags: ['alpha', 'beta'], ready: true }, note: '\u00e9\u00e0\u00fc' };
  const withData = inboxStore.validate(notification({ data: eventData }));
  check(withData.ok === true, 'a notification that carries event data is accepted');
  check(
    JSON.stringify(withData.notification?.data) === JSON.stringify(eventData),
    'the event data is kept unchanged',
    JSON.stringify(withData.notification?.data)
  );
  check(
    JSON.stringify(Object.keys(withData.notification ?? {}).sort()) ===
      JSON.stringify(['at', 'data', 'event', 'id', 'message', 'title']),
    'the data member is added only when one is present',
    JSON.stringify(withData.notification)
  );

  const circular = { name: 'unrenderable' };
  circular.self = circular;
  const unrenderable = inboxStore.validate(notification({ data: circular }));
  check(
    unrenderable.ok === true && !('data' in unrenderable.notification),
    'data that cannot be rendered never prevents the notification from being accepted'
  );

  const emptyData = inboxStore.validate(notification({ data: {} }));
  check(emptyData.ok === true && emptyData.notification?.data !== undefined, 'an empty data object is still data');

  for (const field of ['id', 'event', 'title', 'message']) {
    const refused = inboxStore.validate(notification({ [field]: '' }));
    check(refused.ok === false && refused.error === 'invalid_notification', `a notification with no ${field} is refused`);
  }

  const badTime = inboxStore.validate(notification({ at: 'yesterday' }));
  check(badTime.ok === false && badTime.error === 'invalid_notification', 'a notification with no timestamp is refused');

  check(inboxStore.validate(null).ok === false, 'a non-object is refused');
  check(inboxStore.validate([]).ok === false, 'an array is refused');
}

// --------------------------------------------------------------- [2] storing/dedupe
section(2, 'one entry per id, newest first');

{
  const first = inboxStore.record(notification(), { receivedAt: new Date(T) });
  check(first.ok === true && first.saved === true, 'a notification is stored', JSON.stringify(first));

  const repeat = inboxStore.record(notification(), { receivedAt: new Date(T + 1000) });
  check(repeat.ok === true && repeat.saved === false && repeat.duplicate === true, 'a duplicate id is not stored again');
  check(inboxStore.count({ now: new Date(T + 1000) }) === 1, 'the duplicate did not create a second entry');

  const second = inboxStore.record(notification({ id: 'NTF-SECOND-0001', at: '2026-11-21T01:00:00.000Z' }), {
    receivedAt: new Date(T + 2000)
  });
  check(second.saved === true, 'a second notification is stored');

  const listed = inboxStore.list({ now: new Date(T + 3000) });
  check(listed.length === 2, 'both entries are listed', String(listed.length));
  check(listed[0].id === 'NTF-SECOND-0001', 'the newest is first', listed.map((entry) => entry.id).join(','));
  check(listed[0].title === 'Appointment found' && listed[0].message === 'A matching appointment was found.', 'title and message are kept');

  // EVENT DATA IS PERSISTED VERBATIM AND READ BACK AS THE SAME STRUCTURE.
  const storedData = { step: 7, nested: { list: ['one', { deep: true }], count: 2 }, note: 'as received' };
  const withData = inboxStore.record(
    notification({ id: 'NTF-DATA-0001', at: '2026-11-21T02:00:00.000Z', data: storedData }),
    { receivedAt: new Date(T + 4000) }
  );
  check(withData.saved === true && JSON.stringify(withData.notification?.data) === JSON.stringify(storedData), 'the received data is returned with the saved notification');

  const withDataListed = inboxStore.list({ now: new Date(T + 5000) }).find((entry) => entry.id === 'NTF-DATA-0001');
  check(
    JSON.stringify(withDataListed?.data) === JSON.stringify(storedData),
    'the event data survives the store and comes back unchanged',
    JSON.stringify(withDataListed?.data)
  );
  check(
    !Object.prototype.hasOwnProperty.call(inboxStore.list({ now: new Date(T + 5000) }).find((entry) => entry.id === 'NTF-SECOND-0001') ?? {}, 'data'),
    'a notification without data has no data member'
  );
}

// ------------------------------------------------------------------- [3] 24h expiry
section(3, 'entries expire 24 hours after receipt');

{
  // Start from an empty inbox so the window is unambiguous.
  db.get().prepare('DELETE FROM notifications').run();

  const received = new Date(T);
  const stored = inboxStore.record(notification({ id: 'NTF-EXPIRY-0001' }), { receivedAt: received });
  check(stored.saved === true, 'the entry is stored');

  check(inboxStore.count({ now: new Date(T + 23 * HOUR) }) === 1, 'it is present after 23 hours');
  check(inboxStore.list({ now: new Date(T + 23 * HOUR) }).length === 1, 'it is listed after 23 hours');

  check(inboxStore.count({ now: new Date(T + 24 * HOUR + 1000) }) === 0, 'it is gone after 24 hours');
  check(inboxStore.list({ now: new Date(T + 24 * HOUR + 1000) }).length === 0, 'and it is not listed');

  const row = db.get().prepare('SELECT COUNT(*) AS n FROM notifications').get().n;
  check(row === 0, 'the expired row was removed from the database, not just filtered', String(row));

  const pruned = inboxStore.prune(new Date(T + 24 * HOUR + 2000));
  check(pruned.ok === true && pruned.removed === 0, 'a second sweep has nothing to remove');
}

// -------------------------------------------------------- [4] persistence
section(4, 'entries survive a restart; expired entries do not');

{
  db.get().prepare('DELETE FROM notifications').run();

  inboxStore.record(notification({ id: 'NTF-RESTART-001' }), { receivedAt: new Date(T) });

  // A real restart of the local store: close the connection and open the same file again.
  db.close();
  db.open(databaseFile);

  check(inboxStore.count({ now: new Date(T + 1 * HOUR) }) === 1, 'the entry survived the restart');
  check(inboxStore.list({ now: new Date(T + 1 * HOUR) })[0]?.id === 'NTF-RESTART-001', 'and it is the same notification');

  const swept = inboxStore.prune(new Date(T + 24 * HOUR + 1000));
  check(swept.removed === 1, 'the first sweep after the restart removes it once its 24 hours are over', String(swept.removed));

  db.close();
  db.open(databaseFile);
  check(inboxStore.count({ now: new Date(T + 25 * HOUR) }) === 0, 'the expired entry does not come back after another restart');
}


// -------------------------------------------------------- [5] the frame lane
section(5, 'a notification frame reaches the inbox handler and never the payload handler');

/** A WebSocket stand-in: records the handshake and lets the test drive the events. */
function fakeSocket() {
  const created = [];

  class FakeWebSocket {
    constructor(url, options) {
      this.url = url;
      this.options = options;
      this.closed = null;
      created.push(this);
    }

    close(code, reason) {
      this.closed = { code, reason };
      this.onclose?.({ code: code ?? 1000 });
    }

    send() {}

    open() {
      this.onopen?.();
    }

    push(frame) {
      this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
    }
  }

  return { FakeWebSocket, created };
}

const api = {
  socket: async (path) => ({ ok: true, url: `ws://127.0.0.1:9${path}`, headers: { 'X-BLS-PROF': 'PROF-1' } })
};

{
  const validFrame = { type: 'notification', data: notification({ id: 'NTF-FRAME-0001' }) };

  const parsed = validateFrame(validFrame);
  check(parsed.ok === true && parsed.type === 'notification', 'validateFrame accepts a complete notification');

  // A notification WITH event data is equally valid, and the data is passed through untouched.
  const frameData = { step: 1, nested: { tags: ['alpha', 'beta'] } };
  const withData = validateFrame({ type: 'notification', data: notification({ id: 'NTF-FRAME-DATA', data: frameData }) });
  check(withData.ok === true, 'validateFrame accepts a notification that carries event data');
  check(
    JSON.stringify(withData.data?.data) === JSON.stringify(frameData),
    'validateFrame does not transform the event data',
    JSON.stringify(withData.data?.data)
  );

  const noTitle = validateFrame({ type: 'notification', data: notification({ title: '' }) });
  check(noTitle.ok === false && noTitle.error === 'invalid_notification', 'validateFrame refuses a notification with no title');

  const badTime = validateFrame({ type: 'notification', data: notification({ at: 'not-a-time' }) });
  check(badTime.ok === false && badTime.error === 'invalid_notification', 'validateFrame refuses a bad timestamp');

  const { FakeWebSocket, created } = fakeSocket();
  const updates = [];
  const received = [];

  const client = createUpdateSocket({
    api,
    socketFactory: FakeWebSocket,
    onUpdate: (change) => {
      updates.push(change);
      return { ok: true };
    },
    onNotification: (entry) => {
      received.push(entry);
      return inboxStore.record(entry, { receivedAt: new Date(T + 6 * HOUR) });
    },
    retryMs: 10,
    maxRetryMs: 20,
    random: () => 0.5
  });

  client.start();
  await sleep(20);
  created[0].open();
  created[0].push({ type: 'ready', data: { at: '2026-11-21T00:00:00.000Z', profile: 'PROF-1' } });
  await sleep(5);

  created[0].push(validFrame);
  await sleep(10);

  check(received.length === 1 && received[0].id === 'NTF-FRAME-0001', 'the notification reached the inbox handler');
  check(updates.length === 0, 'it did not reach the payload handler');
  check(client.state().notifications === 1, 'it is counted as a notification');
  check(client.state().received === 0, 'it is not counted as a payload update');
  check(inboxStore.count({ now: new Date(T + 7 * HOUR) }) === 1, 'the handler stored it');

  // A payload update still takes its own lane, unchanged.
  created[0].push({ type: 'payload.update', data: { kind: 'activate', payloadId: 'blsify', version: '9.9.9' } });
  await sleep(10);
  check(updates.length === 1 && updates[0].version === '9.9.9', 'a payload update still reaches the payload handler');
  check(received.length === 1, 'and it does not reach the notification handler');

  // A malformed notification is reported and dropped; the connection survives.
  created[0].push({ type: 'notification', data: { id: 'NTF-BAD', event: 'payload.updated' } });
  await sleep(10);
  check(received.length === 1, 'a malformed notification is not accepted');
  check(client.state().error === 'the notification names no title', 'the refusal is reported', client.state().error);
  check(client.state().state === 'open', 'the socket stays connected');

  // A notification that CARRIES data reaches the handler with the same object and is stored.
  const liveData = { nested: { list: [1, 2, { deep: true }] }, label: 'live' };
  created[0].push({
    type: 'notification',
    data: notification({ id: 'NTF-FRAME-LIVE', at: '2026-11-21T00:30:00.000Z', data: liveData })
  });
  await sleep(10);

  check(received.length === 2 && received[1].id === 'NTF-FRAME-LIVE', 'a notification with data reaches the inbox handler');
  check(
    JSON.stringify(received[1]?.data) === JSON.stringify(liveData),
    'the handler receives the event data unchanged',
    JSON.stringify(received[1]?.data)
  );
  check(
    JSON.stringify(inboxStore.list({ now: new Date(T + 8 * HOUR) }).find((entry) => entry.id === 'NTF-FRAME-LIVE')?.data) ===
      JSON.stringify(liveData),
    'the event data is stored and listed unchanged'
  );

  client.stop();
}

// --------------------------------------------------------------- [6] the local API
section(6, 'the local API exposes the inbox to the cPanel');

{
  const { createApplication } = await import('../../src/app.js');
  const { createLocalServer } = await import('../../src/server.js');
  const quiet = { info() {}, warn() {}, problem() {}, error() {} };

  db.get().prepare('DELETE FROM notifications').run();

  const app = createApplication({ databaseFile, log: quiet });
  const port = 4641;
  const server = createLocalServer({ app, port, log: quiet });
  const listener = server.listen(port, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));

  try {
    const now = new Date();
    const httpData = { source: 'http', nested: { steps: [1, 2, 3], ok: true } };
    inboxStore.record(
      notification({ id: 'NTF-HTTP-0001', title: 'From the local API', at: now.toISOString(), data: httpData }),
      { receivedAt: now }
    );

    const response = await fetch(`http://127.0.0.1:${port}/api/notifications`);
    const body = await response.json();

    check(response.status === 200 && body.ok === true, 'GET /api/notifications answers', `${response.status}`);
    check(body.ttlMs === 24 * HOUR, 'it states the 24-hour window', String(body.ttlMs));
    check(body.unread === 1, 'it reports the unread count', String(body.unread));
    check(body.notifications?.length === 1 && body.notifications[0].title === 'From the local API', 'it lists the stored inbox');
    check(
      JSON.stringify(body.notifications?.[0]?.data) === JSON.stringify(httpData),
      'it returns the received event data unchanged',
      JSON.stringify(body.notifications?.[0]?.data)
    );
    check(
      body.notifications?.[0]?.expiresAt === new Date(now.getTime() + 24 * HOUR).toISOString(),
      'with the expiry derived from receipt',
      body.notifications?.[0]?.expiresAt
    );

    const unreadOnly = await fetch(`http://127.0.0.1:${port}/api/notifications/unread`).then((r) => r.json());
    check(unreadOnly.ok === true && unreadOnly.unread === 1, 'GET /api/notifications/unread answers', JSON.stringify(unreadOnly));

    const read = await fetch(`http://127.0.0.1:${port}/api/notifications/read`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    }).then((r) => r.json());
    check(read.ok === true && read.unread === 0, 'POST /api/notifications/read clears the count', JSON.stringify(read));

    const afterRead = await fetch(`http://127.0.0.1:${port}/api/notifications`).then((r) => r.json());
    check(
      afterRead.unread === 0 && afterRead.notifications?.[0]?.readAt,
      'the displayed entry is marked read',
      JSON.stringify(afterRead.notifications?.[0])
    );

    const removed = await fetch(`http://127.0.0.1:${port}/api/notifications/NTF-HTTP-0001`, {
      method: 'DELETE'
    }).then((r) => r.json());
    check(
      removed.ok === true && removed.removed === true && removed.unread === 0,
      'DELETE /api/notifications/:id removes one entry',
      JSON.stringify(removed)
    );

    const missing = await fetch(`http://127.0.0.1:${port}/api/notifications/NTF-MISSING`, { method: 'DELETE' });
    check(missing.status === 404, 'a missing notification is reported, not silently accepted', String(missing.status));

    const afterRemove = await fetch(`http://127.0.0.1:${port}/api/notifications`).then((r) => r.json());
    check(afterRemove.notifications.length === 0, 'the removed entry does not come back', String(afterRemove.notifications.length));

    // THE PANEL'S STREAM: a first save is announced with the stored record. The GET above
    // is the SILENT persisted read; this is the live lane that updates one card and plays
    // the sound.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    let streamText = '';

    try {
      const stream = await fetch(`http://127.0.0.1:${port}/api/notifications/stream`, {
        signal: controller.signal
      });
      check(stream.status === 200, 'GET /api/notifications/stream opens', `${stream.status}`);

      const reader = stream.body.getReader();
      const decoder = new TextDecoder();

      while (!streamText.includes('event: ready')) {
        const { value, done } = await reader.read();
        if (done) break;
        streamText += decoder.decode(value, { stream: true });
      }
      check(streamText.includes('event: ready'), 'the stream opens with a ready event');

      const live = notification({
        id: 'NTF-STREAM-0001',
        event: 'telegram',
        title: 'Live notification',
        message: 'A live notification.',
        at: new Date().toISOString()
      });
      await app.updates.handleFrame({ type: 'notification', data: live });

      while (!streamText.includes('notification.received')) {
        const { value, done } = await reader.read();
        if (done) break;
        streamText += decoder.decode(value, { stream: true });
      }

      check(
        streamText.includes('event: notification.received') && streamText.includes('NTF-STREAM-0001'),
        'a first save is announced on the stream'
      );
      check(streamText.includes('expiresAt'), 'the announcement carries the stored record');
      check(
        app.notifications.list({ now: new Date() }).some((entry) => entry.id === 'NTF-STREAM-0001'),
        'the live notification is stored'
      );

      await reader.cancel();
      // Let the server observe the closed stream before the listener and database close.
      await new Promise((resolve) => setTimeout(resolve, 50));

      const cleared = await fetch(`http://127.0.0.1:${port}/api/notifications`, {
        method: 'DELETE'
      }).then((r) => r.json());
      check(
        cleared.ok === true && cleared.removed === 1 && cleared.unread === 0,
        'DELETE /api/notifications clears the inbox',
        JSON.stringify(cleared)
      );

      const afterClear = await fetch(`http://127.0.0.1:${port}/api/notifications`).then((r) => r.json());
      check(afterClear.notifications.length === 0 && afterClear.unread === 0, 'the cleared inbox stays empty', JSON.stringify(afterClear));
    } catch (error) {
      check(false, 'the notification stream behaved', error?.message ?? String(error));
    } finally {
      // The reader was cancelled on success; the timer is cleared so it cannot abort twice.
      clearTimeout(timer);
    }
  } finally {
    await new Promise((resolve) => listener.close(resolve));
    await app.shutdown();
  }
}

// ------------------------------------------- [7] the first-save announcement
section(7, 'the inbox announces a notification once, and only on a first save');

{
  // `app.shutdown()` above closed the shared handle; reopen the same file for this section.
  db.open(databaseFile);
  db.get().prepare('DELETE FROM notifications').run();

  const observer = createNotificationObserver();
  const seen = [];
  const unsubscribe = observer.subscribe((event) => seen.push(event));
  const inbox = createInbox({ observer, store: inboxStore });

  const announcementData = { live: true, nested: { step: 1 } };
  const first = inbox.receive(
    notification({ id: 'NTF-ANNOUNCE-1', data: announcementData }),
    { receivedAt: new Date(T) }
  );
  check(first.saved === true && seen.length === 1, 'a first save is announced once');
  check(
    seen[0].type === 'notification.received' && seen[0].notification.id === 'NTF-ANNOUNCE-1',
    'the announcement names the stored notification'
  );
  check(
    JSON.stringify(seen[0].notification.data) === JSON.stringify(announcementData),
    'the live announcement carries the event data unchanged',
    JSON.stringify(seen[0].notification.data)
  );
  check(
    seen[0].notification.receivedAt === new Date(T).toISOString() &&
      seen[0].notification.expiresAt === new Date(T + 24 * HOUR).toISOString(),
    'with its receipt and expiry'
  );
  check(seen[0].unread === 1, 'and the count after the first save', String(seen[0].unread));
  check(inbox.ttlMs === 24 * HOUR, 'the inbox states the 24-hour window');

  const duplicate = inbox.receive(notification({ id: 'NTF-ANNOUNCE-1' }), { receivedAt: new Date(T + 1000) });
  check(duplicate.saved === false && seen.length === 1, 'a duplicate id is not announced again');

  const invalid = inbox.receive({ id: 'NTF-ANNOUNCE-1' }, { receivedAt: new Date(T + 2000) });
  check(invalid.ok === false && seen.length === 1, 'an invalid notification is not announced');

  unsubscribe();
  inbox.receive(notification({ id: 'NTF-ANNOUNCE-2' }), { receivedAt: new Date(T + 3000) });
  check(seen.length === 1, 'an unsubscribed listener hears nothing');

  observer.close();
  check(observer.size === 0, 'closing the observer releases every listener');
}

// ------------------------------------------- [8] unread, removal and clearing
section(8, 'unread state, removal and clearing are persisted');

{
  db.get().prepare('DELETE FROM notifications').run();

  inboxStore.record(notification({ id: 'NTF-UNREAD-1' }), { receivedAt: new Date(T) });
  inboxStore.record(notification({ id: 'NTF-UNREAD-2' }), { receivedAt: new Date(T + 1000) });

  check(inboxStore.unread({ now: new Date(T + 2000) }) === 2, 'two new notifications are unread');
  check(
    inboxStore.list({ now: new Date(T + 2000) }).every((entry) => entry.unread === true && entry.readAt === null),
    'every listed entry starts unread'
  );

  const read = inboxStore.markAllRead({ now: new Date(T + 3000), at: new Date(T + 3000) });
  check(read.read === 2 && read.unread === 0, 'marking the inbox read clears the count', JSON.stringify(read));
  check(inboxStore.unread({ now: new Date(T + 3000) }) === 0, 'the unread count is zero after reading');
  check(
    inboxStore.list({ now: new Date(T + 3000) }).every((entry) => entry.unread === false && entry.readAt),
    'every entry now carries its read timestamp'
  );

  inboxStore.record(notification({ id: 'NTF-UNREAD-3' }), { receivedAt: new Date(T + 4000) });
  check(inboxStore.unread({ now: new Date(T + 4000) }) === 1, 'a new arrival is unread again');

  const removed = inboxStore.remove('NTF-UNREAD-3', { now: new Date(T + 5000) });
  check(removed.removed === true && removed.unread === 0, 'removing the unread entry fixes the count', JSON.stringify(removed));

  const missing = inboxStore.remove('NTF-MISSING', { now: new Date(T + 5000) });
  check(missing.removed === false, 'removing an unknown id reports that nothing was removed');

  inboxStore.record(notification({ id: 'NTF-UNREAD-4' }), { receivedAt: new Date(T + 6000) });
  const cleared = inboxStore.clear({ now: new Date(T + 7000) });
  check(cleared.removed === 3 && cleared.unread === 0, 'clearing removes every remaining entry', JSON.stringify(cleared));
  check(inboxStore.list({ now: new Date(T + 7000) }).length === 0, 'the cleared inbox is empty');

  db.close();
  db.open(databaseFile);
  check(inboxStore.list({ now: new Date(T + 8000) }).length === 0, 'removal and clearing survive a restart');
}

// ------------------------------------------------------------------- [9] summary
// ------------------------------------------------------------------- [7] summary
db.close();
rmSync(scratch, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

