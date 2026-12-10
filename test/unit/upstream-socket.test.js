/**
 * Unit test: the LOCAL update-socket client, with a fake WebSocket and no server.
 *
 * WHY THIS EXISTS: this module stopped reading an SSE byte stream and became a connection manager when the
 * upstream channel moved to WebSocket. Its rules — the envelope, duplicate suppression, retry-on-failure,
 * bounded jittered backoff, one connection at a time, clean stop — are decided here and cannot be observed
 * from the server's side. The real protocol is proven separately by `integration/upstream-socket.test.js`,
 * which speaks to the actual main server over a real socket.
 *
 * Run with: node test/unit/upstream-socket.test.js
 */

import {
  BASE_RETRY_MS,
  MAX_RETRY_MS,
  changeKey,
  createUpdateSocket,
  nextDelay,
  validateFrame
} from '../../src/payload/updates.js';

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

/** A WebSocket stand-in: records the handshake and lets the test drive the events. */
function fakeSocket({ failOnConstruct = false } = {}) {
  const created = [];

  class FakeWebSocket {
    constructor(url, options) {
      if (failOnConstruct) throw new Error('the socket could not be opened');
      this.url = url;
      this.options = options;
      this.closed = null;
      this.sent = [];
      created.push(this);
    }

    close(code, reason) {
      this.closed = { code, reason };
      // A clean close reports 1000, exactly like a real peer.
      this.onclose?.({ code: code ?? 1000 });
    }

    /** Real `ws` sockets are event emitters; the unexpected-response path uses `.on`. */
    on(event, listener) {
      this.handlers = this.handlers ?? {};
      (this.handlers[event] ??= []).push(listener);
      return this;
    }

    emit(event, ...args) {
      for (const listener of this.handlers?.[event] ?? []) listener(...args);
    }

    terminate() {
      this.close(1006, 'terminated');
    }

    send(value) {
      this.sent.push(value);
    }

    /** Test helper: the server accepted the upgrade. */
    open() {
      this.onopen?.();
    }

    /** Test helper: one frame arrived. */
    push(frame) {
      this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) });
    }
  }

  return { FakeWebSocket, created };
}

const api = {
  socket: async (path) => ({ ok: true, url: `ws://127.0.0.1:9${path}`, headers: { 'X-BLS-PROF': 'PROF-1' } })
};

// ------------------------------------------------------------------ [1] the envelope
section(1, 'validateFrame: the agreed envelope, nothing guessed');

check(validateFrame('{"type":"ready","data":{}}').ok === true, 'a JSON string frame is accepted');
check(validateFrame({ type: 'ready', data: {} }).ok === true, 'an object frame is accepted');
check(validateFrame(JSON.stringify({ type: 'payload.update', data: { kind: 'activate', payloadId: 'p', version: '1.0.0' } })).ok === true, 'a complete update is accepted');

const notJson = validateFrame('event: ready');
check(notJson.ok === false && notJson.error === 'invalid_json', 'a non-JSON frame is refused as invalid_json');
check(validateFrame({ data: {} }).ok === false, 'a frame with no type is refused');
check(validateFrame([]).ok === false, 'an array is not a frame');
check(
  (() => {
    const r = validateFrame({ type: 'payload.update', data: { kind: 'activate', version: '1.0.0' } });
    return r.ok === false && r.error === 'invalid_payload';
  })(),
  'an update with no payload id is refused'
);
check(
  (() => {
    const r = validateFrame({ type: 'payload.update', data: { kind: 'activate', payloadId: 'p' } });
    return r.ok === false && r.error === 'invalid_payload';
  })(),
  'an update with no version is refused'
);
check(
  (() => {
    const r = validateFrame({ type: 'payload.update', data: { kind: 'replace', payloadId: 'p', version: '1.0.0' } });
    return r.ok === false && r.error === 'invalid_kind';
  })(),
  'an unknown kind is refused rather than acted on'
);

section(2, 'changeKey: the identity of a change');

check(changeKey({ kind: 'activate', payloadId: 'p', version: '1.0.0', previous: null }) === 'activate|p|1.0.0|', 'a change has a stable key');
check(
  changeKey({ kind: 'activate', payloadId: 'p', version: '1.0.0', previous: null }) ===
    changeKey({ kind: 'activate', payloadId: 'p', version: '1.0.0', previous: null }),
  'the same change keys the same twice'
);
check(changeKey({ kind: 'rollback', payloadId: 'p', version: '1.0.0' }) !== changeKey({ kind: 'activate', payloadId: 'p', version: '1.0.0' }), 'a rollback is not an activation');
check(changeKey(null) === null, 'nothing has no key');

section(3, 'nextDelay: exponential, capped, jittered');

const half = { baseMs: 1000, maxMs: 60000, random: () => 0.5 };
check(nextDelay(1, half) === 750, 'the first retry is inside the first window', String(nextDelay(1, half)));
check(nextDelay(2, half) > nextDelay(1, half), 'the second wait is longer');
check(nextDelay(9, half) <= MAX_RETRY_MS, 'the ceiling is respected');
check(nextDelay(50, half) <= MAX_RETRY_MS, 'and never exceeded, however many attempts');
check(nextDelay(1, { ...half, random: () => 0 }) === 500, 'jitter never goes below half the window');
check(nextDelay(1, { ...half, random: () => 0.999 }) <= 1000, 'and never above the window');
check(nextDelay(1) >= 500 && nextDelay(1) <= BASE_RETRY_MS, 'the real random source stays inside the window');
check(
  nextDelay(1, half) !== nextDelay(1, { ...half, random: () => 0.9 }),
  'two clients do not return in lockstep'
);

// ------------------------------------------------------------------ [4] the connection
section(4, 'the connection: ready, notifications, duplicates, failures');

{
  const { FakeWebSocket, created } = fakeSocket();
  const applied = [];
  const states = [];
  let ready = null;

  const client = createUpdateSocket({
    api,
    socketFactory: FakeWebSocket,
    onUpdate: (change) => {
      applied.push(change);
      return { ok: true };
    },
    onReady: (data) => {
      ready = data;
    },
    onState: (state) => states.push(state.state),
    retryMs: 10,
    maxRetryMs: 20,
    random: () => 0.5
  });

  check(client.state().state === 'idle', 'a client starts idle');
  check(client.start() === true, 'start() opens a connection');
  check(client.start() === false, 'a second start() is refused, so there is one loop');

  await sleep(20);
  check(created.length === 1, 'exactly one socket was created');
  check(created[0].url === 'ws://127.0.0.1:9/api/payload/updates', 'the documented address is used', created[0].url);
  check(created[0].options.headers['X-BLS-PROF'] === 'PROF-1', 'the handshake carries the credentials');

  created[0].open();
  check(client.state().state === 'open', 'an accepted socket is open');

  created[0].push({ type: 'ready', data: { at: '2026-01-01T00:00:00.000Z', profile: 'PROF-1' } });
  await sleep(5);
  check(ready?.profile === 'PROF-1', 'the ready frame reaches the caller');
  check(states.includes('open'), 'the state changes were reported');

  const change = { kind: 'activate', payloadId: 'blsify', version: '1.4.0', previous: null };
  created[0].push({ type: 'payload.update', data: change });
  await sleep(5);
  check(applied.length === 1 && applied[0].version === '1.4.0', 'a notification reaches the caller');
  check(client.state().received === 1 && client.state().applied === 1, 'it is counted as received and applied');

  // THE SAME CHANGE AGAIN, as a reconnect's reconciliation would send it.
  created[0].push({ type: 'payload.update', data: change });
  await sleep(5);
  check(applied.length === 1, 'a repeat of an applied change is suppressed');
  check(client.state().received === 2, 'but it is still counted as received');

  created[0].push({ type: 'pong', data: { at: '2026-01-01T00:00:00.000Z' } });
  created[0].push('not json');
  await sleep(5);
  check(client.state().error === 'the server sent a frame that is not JSON', 'a bad frame is reported');
  check(client.state().state === 'open', 'and it does not kill the connection');

  client.stop();
  check(client.state().state === 'stopped', 'stop() closes the client');
  check(created[0].closed?.code === 1000, 'with a clean close code');
  check(client.start() === true, 'it can be started again afterwards');

section(5, 'a change that could not be applied is retried, not remembered as done');

{
  const { FakeWebSocket, created } = fakeSocket();
  const attempts = [];
  let allow = false;

  const client = createUpdateSocket({
    api,
    socketFactory: FakeWebSocket,
    onUpdate: () => {
      attempts.push(allow ? 'ok' : 'refused');
      return { ok: allow };
    },
    retryMs: 10,
    maxRetryMs: 20,
    random: () => 0.5
  });

  client.start();
  await sleep(20);
  created[0].open();

  const change = { kind: 'activate', payloadId: 'blsify', version: '1.4.0', previous: null };
  created[0].push({ type: 'payload.update', data: change });
  await sleep(10);
  check(attempts.length === 1 && attempts[0] === 'refused', 'a refused application is attempted');

  created[0].push({ type: 'payload.update', data: change });
  await sleep(10);
  check(attempts.length === 2, 'the repeat is attempted again, because nothing was applied');

  allow = true;
  created[0].push({ type: 'payload.update', data: change });
  await sleep(10);
  check(attempts.length === 3 && attempts[2] === 'ok', 'the retry succeeds');

  created[0].push({ type: 'payload.update', data: change });
  await sleep(10);
  check(attempts.length === 3, 'and only now is the repeat suppressed');

  client.stop();
}

section(6, 'a dropped socket is retried, and stop() ends the loop');

{
  const { FakeWebSocket, created } = fakeSocket();
  const client = createUpdateSocket({
    api,
    socketFactory: FakeWebSocket,
    retryMs: 5,
    maxRetryMs: 10,
    random: () => 0.5
  });

  client.start();
  await sleep(20);
  created[0].open();
  created[0].close(1006, 'network gone');
  await sleep(120);

  check(created.length > 1, 'a dropped connection is retried', String(created.length));
  check(client.state().reconnects > 0, 'the reconnect is counted');
  check(['connecting', 'retrying', 'open'].includes(client.state().state), 'the state reflects the attempt', client.state().state);

  created[created.length - 1].open();
  check(client.state().state === 'open', 'a reopened socket is open again');

  client.stop();
  const countAfterStop = created.length;
  await sleep(80);
  check(created.length === countAfterStop, 'no reconnect happens after stop()');
  check(client.state().state === 'stopped', 'the client stays stopped');
}

section(7, 'failures are reported, never swallowed into a success');

{
  const { FakeWebSocket } = fakeSocket({ failOnConstruct: true });
  const states = [];
  const client = createUpdateSocket({
    api,
    socketFactory: FakeWebSocket,
    onState: (state) => states.push(state),
    retryMs: 5,
    maxRetryMs: 10,
    random: () => 0.5,
    maxAttempts: 2
  });

  client.start();
  await sleep(80);
  check(
    states.some((state) => state.error === 'the socket could not be opened'),
    'a construction failure is reported'
  );
  check(client.state().state === 'stopped', 'and the bounded client gives up', client.state().state);
}

{
  const states = [];
  const client = createUpdateSocket({
    api: { socket: async () => ({ ok: false, message: 'the client is not authenticated' }) },
    socketFactory: fakeSocket().FakeWebSocket,
    onState: (state) => states.push(state),
    retryMs: 5,
    maxRetryMs: 10,
    random: () => 0.5,
    maxAttempts: 2
  });

  client.start();
  await sleep(60);
  check(
    states.some((state) => state.error === 'the client is not authenticated'),
    'a refused address is reported verbatim'
  );
}

section(8, 'an authorization refusal on the update handshake is a revocation signal');

{
  const { FakeWebSocket, created } = fakeSocket();
  const refusals = [];
  const client = createUpdateSocket({
    api: {
      socket: async () => ({
        ok: true,
        url: 'ws://127.0.0.1:9/api/payload/updates',
        headers: { 'X-BLS-KEY': 'KEY-UNDER-TEST' }
      })
    },
    socketFactory: FakeWebSocket,
    onAuthorizationRefused: (detail) => refusals.push(detail),
    retryMs: 5,
    maxRetryMs: 10,
    random: () => 0.5,
    maxAttempts: 2
  });

  client.start();
  await sleep(20);
  check(created.length === 1, 'the socket attempt exists');

  let destroyed = false;
  created[0].emit(
    'unexpected-response',
    { destroy: () => { destroyed = true; } },
    { statusCode: 401, resume() {} }
  );
  await sleep(5);

  check(refusals.length === 1, 'one authorization refusal is reported');
  check(refusals[0]?.status === 401, 'with the handshake status', JSON.stringify(refusals[0]));
  check(refusals[0]?.key === 'KEY-UNDER-TEST', 'and the credential identity for the stale-refusal check');
  check(destroyed === true, 'the refused handshake is torn down');

  client.stop();
}
section(9, 'a refused payload update is not marked applied, so the next reconcile can retry it');

{
  const { FakeWebSocket, created } = fakeSocket();
  let outcome = { ok: false, error: 'unauthorized' };
  let calls = 0;

  const client = createUpdateSocket({
    api,
    socketFactory: FakeWebSocket,
    onUpdate: () => {
      calls += 1;
      return outcome;
    },
    retryMs: 5,
    maxRetryMs: 10,
    random: () => 0.5
  });

  client.start();
  await sleep(20);
  created[0].open();

  const change = { kind: 'activate', payloadId: 'blsify', version: '1.0.0', previous: null };
  created[0].push({ type: 'payload.update', data: change });
  await sleep(10);
  check(calls === 1, 'the update was attempted');
  check(client.state().applied === 0, 'a refused update is NOT recorded as applied', String(client.state().applied));

  outcome = { ok: true };
  created[0].push({ type: 'payload.update', data: change });
  await sleep(10);
  check(calls === 2, 'the same change is retried after the refusal');
  check(client.state().applied === 1, 'and only the accepted retry is applied', String(client.state().applied));

  client.stop();
}


section(10, 'forgetApplied lets a purged session reapply the same version after login');

{
  const { FakeWebSocket, created } = fakeSocket();
  let calls = 0;

  const client = createUpdateSocket({
    api,
    socketFactory: FakeWebSocket,
    onUpdate: () => {
      calls += 1;
      return { ok: true };
    },
    retryMs: 5,
    maxRetryMs: 10,
    random: () => 0.5
  });

  const change = { kind: 'activate', payloadId: 'blsify', version: '1.0.0', previous: null };

  client.start();
  await sleep(20);
  created[0].open();
  created[0].push({ type: 'payload.update', data: change });
  await sleep(10);
  check(calls === 1 && client.state().applied === 1, 'the first session applies the version');

  // Logout purges the payload and calls forgetApplied(); a normal reconnect must still suppress
  // duplicates, so this reset is explicit and scoped to the purge path.
  client.forgetApplied();
  client.stop();
  client.start();
  await sleep(20);
  const second = created[created.length - 1];
  second.open();
  second.push({ type: 'payload.update', data: change });
  await sleep(10);
  check(calls === 2, 'the same version is re-applied after the purge reset');
  check(client.state().applied === 2, 'and the second session records its own application', String(client.state().applied));

  client.stop();
}



console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;

  client.stop();
}

