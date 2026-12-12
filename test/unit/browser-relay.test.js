/**
 * Unit tests: THE SESSION'S EGRESS RELAY — the one thing that makes a rotation not a restart.
 *
 * WHAT IS REAL HERE: sockets. A real HTTP target, real forwarding proxies (one of which demands credentials),
 * a real SOCKS5 server, and the relay itself, all on `127.0.0.1` on ports the operating system assigns. NO
 * CHROME, and no launch: the relay is the whole subject.
 *
 * WHAT IS PINNED, and why each one matters:
 *
 *   1. `listen()` reports the address the BROWSER is launched at, and `status()` carries no credential;
 *   2. a tunnel (`CONNECT`) and a plain absolute-form request both leave through the CURRENT upstream — that
 *      is what "the session runs through its proxy" means once the browser can no longer be told one;
 *   3. `set()` is THE ROTATION: the next connection leaves through the new upstream, AND the tunnels opened on
 *      the old one are DRAINED — a browser pools its connections, so leaving them open would have the page keep
 *      leaving through the egress it was just refused on (a rotation that changed nothing);
 *   4. the upstream's credentials are the RELAY's business — a proxy that answers 407 to a bare CONNECT is
 *      satisfied, and one that refuses the login is reported without quoting it;
 *   5. SOCKS5 (with authentication) and DIRECT are carried too, because those are the other egresses a stored
 *      proxy can name;
 *   6. `close()` releases the port, so a closed session leaves nothing bound behind.
 *
 * Run with: node test/unit/browser-relay.test.js
 */

import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect, createServer as createNetServer } from 'node:net';

import { createEgressRelay, relayUpstream } from '../../src/browser/relay.js';

let pass = 0;
let fail = 0;
const ok = (label) => {
  pass += 1;
  console.log(`  PASS  ${label}`);
};
const bad = (label, detail = '') => {
  fail += 1;
  console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
};
const check = (condition, label, detail = '') => (condition ? ok(label) : bad(label, detail));
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const quiet = { info() {}, warn() {}, problem() {} };

/** Listens on a port the operating system picks, and answers with the port. */
const listen = (server) =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });

/** Closes a server without waiting on sockets that are still open. */
const shut = (server) =>
  new Promise((resolve) => {
    if (!server) return resolve();
    try {
      server.closeAllConnections?.();
      server.close(() => resolve());
    } catch {
      resolve();
    }
    return undefined;
  });
/**
 * A REAL FORWARDING PROXY: `CONNECT` is tunneled, an absolute-form request is forwarded.
 *
 * `expect` (a `user:pass` pair) makes it answer `407` to a CONNECT or a request that does not carry that
 * `Proxy-Authorization` — the difference between "the relay talks to a proxy" and "the relay talks to a proxy
 * that has a password".
 */
function forwardingProxy({ expect = null } = {}) {
  const seen = { connects: 0, requests: 0, refused: 0 };

  const allowed = (req) => {
    if (!expect) return true;
    const header = String(req.headers['proxy-authorization'] ?? '');
    return header === `Basic ${Buffer.from(expect, 'utf8').toString('base64')}`;
  };

  const server = createHttpServer((incoming, outgoing) => {
    if (!allowed(incoming)) {
      seen.refused += 1;
      outgoing.writeHead(407, { 'proxy-authenticate': 'Basic realm="test"' }).end();
      return;
    }
    seen.requests += 1;
    let target = null;
    try {
      target = new URL(incoming.url);
    } catch {
      outgoing.writeHead(400).end();
      return;
    }
    const outbound = httpRequest(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: incoming.method,
        headers: incoming.headers
      },
      (answer) => {
        outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(outgoing);
      }
    );
    outbound.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(outbound);
  });

  server.on('connect', (req, socket, head) => {
    if (!allowed(req)) {
      seen.refused += 1;
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    seen.connects += 1;
    const [host, port] = String(req.url ?? '').split(':');
    const outbound = netConnect(Number(port) || 80, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) outbound.write(head);
      socket.pipe(outbound);
      outbound.pipe(socket);
    });
    outbound.on('error', () => socket.destroy());
    socket.on('error', () => outbound.destroy());
  });

  return { server, seen };
}

/** A minimal SOCKS5 server: no-auth, or username/password, and a plain TCP tunnel. */
function socks5Proxy({ expect = null } = {}) {
  const seen = { connects: 0, refused: 0 };

  const server = createNetServer((socket) => {
    let buffer = Buffer.alloc(0);
    let stage = 'greeting';

    const read = (count) => {
      const taken = buffer.subarray(0, count);
      buffer = buffer.subarray(count);
      return taken;
    };

    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        for (;;) {
          if (stage === 'greeting') {
            if (buffer.length < 2) return;
            const [, count] = read(2);
            if (buffer.length < count) return;
            const methods = [...read(count)];
            if (expect && !methods.includes(0x02)) {
              seen.refused += 1;
              socket.end(Buffer.from([0x05, 0xff]));
              return;
            }
            socket.write(Buffer.from([0x05, expect ? 0x02 : 0x00]));
            stage = expect ? 'auth' : 'request';
            continue;
          }
          if (stage === 'auth') {
            if (buffer.length < 2) return;
            const [, userLength] = read(2);
            if (buffer.length < userLength + 1) return;
            const user = read(userLength).toString('utf8');
            const passLength = read(1)[0];
            if (buffer.length < passLength) return;
            const password = read(passLength).toString('utf8');
            if (`${user}:${password}` !== expect) {
              seen.refused += 1;
              socket.end(Buffer.from([0x01, 0x01]));
              return;
            }
            socket.write(Buffer.from([0x01, 0x00]));
            stage = 'request';
            continue;
          }

          // request: VER CMD RSV ATYP … — ATYP is the FOURTH byte.
          if (buffer.length < 4) return;
          const [, , , atyp] = read(4);
          let host = null;
          if (atyp === 0x01) {
            if (buffer.length < 4) return;
            host = [...read(4)].join('.');
          } else if (atyp === 0x03) {
            if (buffer.length < 1) return;
            const length = read(1)[0];
            if (buffer.length < length) return;
            host = read(length).toString('utf8');
          } else {
            seen.refused += 1;
            socket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          if (buffer.length < 2) return;
          const port = read(2).readUInt16BE(0);

          socket.removeListener('data', onData);
          const outbound = netConnect(port, host, () => {
            seen.connects += 1;
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            if (buffer.length > 0) outbound.write(buffer);
            socket.pipe(outbound);
            outbound.pipe(socket);
          });
          outbound.on('error', () => socket.destroy());
          socket.on('error', () => outbound.destroy());
          return;
        }
      } catch {
        socket.destroy();
      }
    };

    socket.on('data', onData);
    socket.on('error', () => {});
  });

  return { server, seen };
}
/** `GET` THROUGH a proxy the way a browser does it for a tunnel: CONNECT, then the request inside it. */
function fetchThroughTunnel(relayPort, targetPort, { path = '/', host = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const socket = netConnect(relayPort, '127.0.0.1', () => {
      socket.write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\n\r\n`);
    });
    let head = '';
    const onData = (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(head)) {
        socket.destroy();
        resolve({ ok: false, status: Number((/^HTTP\/1\.[01] (\d{3})/.exec(head) ?? [])[1]) || null });
        return;
      }
      socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\nConnection: close\r\n\r\n`);
      let answer = '';
      socket.on('data', (part) => {
        answer += part.toString('utf8');
      });
      const done = () => resolve({ ok: true, answer });
      socket.on('close', done);
      socket.on('end', done);
    };
    socket.on('data', onData);
    socket.on('error', () => resolve({ ok: false, status: null }));
  });
}

/** A plain absolute-form request through a proxy — the other half of what a browser sends. */
function fetchAbsolute(relayPort, absoluteUrl) {
  return new Promise((resolve) => {
    const outbound = httpRequest(
      {
        host: '127.0.0.1',
        port: relayPort,
        method: 'GET',
        path: absoluteUrl,
        headers: { host: new URL(absoluteUrl).host }
      },
      (answer) => {
        let body = '';
        answer.on('data', (part) => {
          body += part.toString('utf8');
        });
        answer.on('end', () => resolve({ ok: true, status: answer.statusCode, body }));
      }
    );
    outbound.on('error', () => resolve({ ok: false, status: null, body: '' }));
    outbound.end();
  });
}

/** Waits for a predicate, so nothing is asserted against a timer. */
async function waitFor(predicate, { timeout = 5000, every = 25 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, every));
  }
  return false;
}

const origin = createHttpServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`origin:${req.url}`);
});
const originPort = await listen(origin);

const alpha = forwardingProxy();
const bravo = forwardingProxy();
const locked = forwardingProxy({ expect: 'dock:secret' });
const alphaPort = await listen(alpha.server);
const bravoPort = await listen(bravo.server);
const lockedPort = await listen(locked.server);

const socks = socks5Proxy({ expect: 'dock:secret' });
const socksPort = await listen(socks.server);

const record = (id, scheme, port, credentials = null) => ({
  id,
  server: `${scheme}://127.0.0.1:${port}`,
  ...(credentials ? { username: credentials.username, password: credentials.password } : {})
});

const relay = createEgressRelay({
  sessionId: 'SESSION-RELAYTEST',
  upstream: record('PRX-A', 'http', alphaPort),
  log: quiet
});
/** Opens a tunnel through the relay and answers with the socket, once the proxy said 200. */
function openTunnel(relayPort, targetPort, { host = '127.0.0.1' } = {}) {
  return new Promise((resolve) => {
    const socket = netConnect(relayPort, '127.0.0.1', () => {
      socket.write(`CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\n\r\n`);
    });
    let head = '';
    const onData = (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      socket.removeListener('data', onData);
      socket.removeAllListeners('error');
      socket.on('error', () => {});
      resolve(/^HTTP\/1\.[01] 200/.test(head) ? socket : null);
    };
    socket.on('data', onData);
    socket.on('error', () => resolve(null));
  });
}

/** ONE request inside an OPEN tunnel, read to its content-length — a tunnel that is already paid for. */
function sendOnTunnel(socket, { host = '127.0.0.1', port, path = '/' } = {}) {
  return new Promise((resolve) => {
    let buffer = '';
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      const split = buffer.indexOf('\r\n\r\n');
      if (split < 0) return;
      const head = buffer.slice(0, split);
      const length = Number((/content-length:\s*(\d+)/i.exec(head) ?? [])[1] ?? 0);
      const body = buffer.slice(split + 4);
      if (body.length < length) return;
      socket.removeListener('data', onData);
      resolve({ status: Number((/^HTTP\/1\.[01] (\d{3})/.exec(head) ?? [])[1]) || null, body });
    };
    socket.on('data', onData);
    socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: keep-alive\r\n\r\n`);
  });
}

/**
 * WAITS FOR A PREDICATE, so a drain is asserted as an OUTCOME instead of raced with a timer.
 *
 * A swap closes its tunnels after a grace; this is what lets the suite say "the tunnel is gone" rather than
 * "the tunnel was gone 400 ms later, probably".
 */
async function waitUntil(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

try {
  // ------------------------------------------------------------------ [1] the address the browser is given
  section(1, 'the relay listens on loopback and reports the address the browser is launched at');

  const bound = await relay.listen();
  check(bound.ok === true, 'it starts', JSON.stringify(bound).slice(0, 200));
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(String(bound.url ?? '')), 'on 127.0.0.1, on an assigned port', String(bound.url));
  equal(relay.port, bound.port, 'and it reports that port');
  equal(relay.url, bound.url, 'the address a launch would use is the same one');

  const before = relay.status();
  check(before.listening === true, 'status says it is listening');
  equal(before.upstreamId, 'PRX-A', 'and names the upstream in use — by id, never by credential');
  check(
    !JSON.stringify(before).includes(`:${alphaPort}`) && !JSON.stringify(before).includes('password'),
    'status carries neither the upstream address nor a credential',
    JSON.stringify(before)
  );

  // ------------------------------------------------------------------ [2] both lanes leave through the upstream
  section(2, 'a tunnel and a plain request both leave through the CURRENT upstream');

  const tunneled = await fetchThroughTunnel(bound.port, originPort, { path: '/via-tunnel' });
  check(tunneled.ok === true, 'a CONNECT tunnel is established', JSON.stringify(tunneled).slice(0, 160));
  check(String(tunneled.answer).includes('origin:/via-tunnel'), 'and the target answers inside it', String(tunneled.answer).slice(0, 160));
  equal(alpha.seen.connects, 1, 'the tunnel was carried by the upstream proxy');

  const absolute = await fetchAbsolute(bound.port, `http://127.0.0.1:${originPort}/via-absolute`);
  equal(absolute.status, 200, 'a plain absolute-form request is served');
  check(String(absolute.body).includes('origin:/via-absolute'), 'with the target’s own body', absolute.body);
  equal(alpha.seen.requests, 1, 'and it was carried by the same upstream');
  // ------------------------------------------------------------------ [3] the rotation
  section(3, '`set()` IS the rotation: new connections move, and the tunnels on the OLD egress are DRAINED');

  const held = await openTunnel(bound.port, originPort);
  check(held !== null, 'a tunnel is opened on the first upstream');
  const firstSay = await sendOnTunnel(held, { port: originPort, path: '/before' });
  check(String(firstSay.body).includes('origin:/before'), 'and it answers', String(firstSay.body));
  equal(alpha.seen.connects, 2, 'the upstream proxy carried it');

  const switched = relay.set(record('PRX-B', 'http', bravoPort));
  equal(switched.ok, true, 'the rotation is accepted');
  equal(switched.previousId, 'PRX-A', 'and it names the egress it came from');
  equal(switched.proxyId, 'PRX-B', 'and the one it moved to');
  equal(relay.status().upstreamId, 'PRX-B', 'the relay now reports the new upstream');
  equal(bravo.seen.connects, 0, 'and nothing has left through it yet');
  equal(switched.draining, 1, 'the swap says it is draining the tunnel that was open on the old egress');

  const afterSwitch = await fetchThroughTunnel(bound.port, originPort, { path: '/after' });
  check(String(afterSwitch.answer).includes('origin:/after'), 'the next tunnel works', String(afterSwitch.answer).slice(0, 160));
  equal(bravo.seen.connects, 1, 'and it left through the NEW egress');
  equal(alpha.seen.connects, 2, 'while the old egress took no new connection');

  /**
   * THE TUNNEL THAT WAS ALREADY OPEN IS CLOSED — and that IS the rotation for a browser.
   *
   * Chrome reuses the tunnel it has to an origin, so a swap that left this one open would have the page keep
   * leaving through the egress it was just refused on while the relay reported the new one: a rotation that
   * changed nothing on the wire, which is exactly the bug this drain exists to prevent.
   */
  const drained = await waitUntil(() => held.destroyed === true || held.readableEnded === true);
  check(drained, 'the tunnel opened BEFORE the rotation is closed, so the browser has to dial again');
  equal(alpha.seen.connects, 2, 'and the old egress never carried another request');
  equal(relay.status().draining, 0, 'the drain is finished, and the relay says so');

  // A TUNNEL OPENED AFTER THE ROTATION IS UNTOUCHED: the drain is about the OLD egress, never a new connection.
  const fresh = await openTunnel(bound.port, originPort);
  check(fresh !== null, 'a tunnel opened on the new upstream');
  const freshSay = await sendOnTunnel(fresh, { port: originPort, path: '/fresh' });
  check(String(freshSay.body).includes('origin:/fresh'), 'carries a request', String(freshSay.body));
  equal(bravo.seen.connects, 2, 'through the NEW egress');
  fresh.destroy();
  // ------------------------------------------------------------------ [4] credentials belong to the relay
  section(4, 'the upstream’s credentials are the RELAY’s business, and never a snapshot’s');

  const lockedRecord = record('PRX-LOCKED', 'http', lockedPort, { username: 'dock', password: 'secret' });
  equal(relay.set(lockedRecord).ok, true, 'a proxy with credentials is accepted as the upstream');

  const authenticated = await fetchThroughTunnel(bound.port, originPort, { path: '/authenticated' });
  check(
    String(authenticated.answer).includes('origin:/authenticated'),
    'a proxy that demands credentials is satisfied by the relay',
    String(authenticated.answer).slice(0, 160)
  );
  equal(locked.seen.refused, 0, 'so it never had to refuse one');

  // THE SAME PROXY, WITHOUT THE CREDENTIALS: the tunnel is refused, and the answer never quotes them.
  relay.set(record('PRX-LOCKED-NAKED', 'http', lockedPort));
  const naked = await openTunnel(bound.port, originPort);
  equal(naked, null, 'without them the proxy refuses the tunnel');
  check(locked.seen.refused > 0, 'and the refusal is the proxy’s', String(locked.seen.refused));
  if (naked) naked.destroy();

  // ------------------------------------------------------------------ [5] SOCKS5
  section(5, 'a SOCKS5 upstream is carried too, with its own authentication');

  const socksRecord = record('PRX-SOCKS', 'socks5', socksPort, { username: 'dock', password: 'secret' });
  equal(relay.set(socksRecord).ok, true, 'the SOCKS5 proxy is accepted as the upstream');
  const viaSocks = await fetchThroughTunnel(bound.port, originPort, { path: '/via-socks' });
  check(String(viaSocks.answer).includes('origin:/via-socks'), 'a tunnel leaves through it', String(viaSocks.answer).slice(0, 160));
  equal(socks.seen.connects, 1, 'the SOCKS5 server carried the connection');
  equal(socks.seen.refused, 0, 'and accepted the credentials the relay supplied');

  // ------------------------------------------------------------------ [6] DIRECT
  section(6, '`set(null)` runs DIRECT, which is the other decision a session can make');

  const direct = relay.set(null);
  equal(direct.ok, true, 'going direct is accepted');
  equal(direct.direct, true, 'and the relay says so');
  const bravoBeforeDirect = bravo.seen.connects;
  const directAnswer = await fetchThroughTunnel(bound.port, originPort, { path: '/direct' });
  check(String(directAnswer.answer).includes('origin:/direct'), 'a tunnel is made to the target itself', String(directAnswer.answer).slice(0, 160));
  equal(bravo.seen.connects, bravoBeforeDirect, 'with no proxy involved');
  // ------------------------------------------------------------------ [7] what a record must be
  section(7, 'a record that cannot name an egress is refused, and "direct" is a decision');

  equal(relayUpstream(null), null, 'nothing is nothing');
  equal(relayUpstream({ id: 'PRX-X' }), null, 'a record with no server is unusable');
  equal(relayUpstream({ id: 'PRX-X', server: 'ftp://127.0.0.1:9000' }), null, 'an unsupported scheme is unusable');
  equal(relayUpstream({ id: 'PRX-X', server: 'http://127.0.0.1' }), null, 'a missing port is unusable');
  equal(relayUpstream({ id: 'PRX-X', server: 'socks5://127.0.0.1:1080' })?.scheme, 'socks5', 'a stored scheme is read back');
  equal(relayUpstream({ id: 'PRX-X', server: 'socks5://127.0.0.1:1080' })?.port, 1080, 'with its port');

  const invalid = relay.set({ id: 'PRX-BROKEN', server: 'not-an-address' });
  equal(invalid.ok, false, 'a bad record is refused by `set`');
  equal(invalid.error, 'relay_upstream_invalid', 'by name');
  equal(relay.status().direct, true, 'and the egress that was in use is untouched');

  /**
   * AND IT IS REFUSED WITHOUT DOWNGRADING A REAL UPSTREAM TO DIRECT.
   *
   * This is the shape of the silent fallback: `null` means "run direct" to this relay, so a caller that turned a
   * failed resolution into `null` would move the session out of its proxy without a word. `set()` refuses the
   * record instead, and the upstream that was in force stays in force.
   */
  equal(relay.set(record('PRX-REAL', 'http', bravoPort)).ok, true, 'a real upstream is put in force');
  const stillBroken = relay.set({ id: 'PRX-BROKEN-2', server: 'http://127.0.0.1' });
  equal(stillBroken.ok, false, 'a record with no usable port is refused');
  equal(relay.status().direct, false, 'and the relay was NOT downgraded to direct');
  equal(relay.status().upstreamId, 'PRX-REAL', 'the upstream in force is still the real one');

  // A RECORD THAT CANNOT BE READ IS NOT A REASON TO GO DIRECT: the launch that would have used it must not
  // happen at all, or the session would quietly come out of a different address than the one it reports.
  const unseeded = createEgressRelay({ upstream: { id: 'PRX-BAD', server: 'nonsense' }, log: quiet });
  const refused = await unseeded.listen();
  equal(refused.ok, false, 'a relay seeded with an unreadable record refuses to start');
  equal(refused.error, 'relay_upstream_invalid', 'by name');
  equal(unseeded.status().listening, false, 'and nothing was bound');
  await unseeded.close();

  // ------------------------------------------------------------------ [8] the port goes back
  section(8, 'a closed relay leaves nothing bound behind');

  const closed = await relay.close();
  equal(closed.ok, true, 'close() answers');
  equal(relay.status().listening, false, 'and the relay is no longer listening');
  const gone = await fetchThroughTunnel(bound.port, originPort);
  equal(gone.ok, false, 'a request to the released port is refused rather than served');
  equal((await relay.listen()).ok, true, 'and it can be started again, as the next launch does');
} finally {
  await relay.close();
  await shut(origin);
  await shut(alpha.server);
  await shut(bravo.server);
  await shut(locked.server);
  await shut(socks.server);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
