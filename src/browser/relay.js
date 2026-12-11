/**
 * THE SESSION'S EGRESS — one loopback relay per browser, so a rotation never touches the browser.
 *
 * WHY THIS EXISTS. Chrome takes its proxy as a LAUNCH OPTION (`--proxy-server`), Playwright applies it at
 * `launchPersistentContext`, and neither can change it on a running context. That made every rotation a new
 * browser: the session was stopped and started again, which closes the window the operator may be looking
 * at and destroys the document the payload is in the middle of. Nothing about the target required that — it
 * was a limitation of how the egress was handed to Chrome.
 *
 * SO THE BROWSER IS GIVEN AN ADDRESS THAT NEVER CHANGES. Every launch is pointed at this relay, bound to
 * `127.0.0.1` on a port the operating system assigns, and the relay dials the REAL upstream — the proxy the
 * session selected. A rotation is then a swap of the relay's upstream: the next connection the browser makes
 * leaves through the new egress, in a headless session and in a session with a window, with no stop, no
 * restart and no document lost.
 *
 * AND A BROWSER DOES NOT ASK AGAIN — IT POOLS. Chrome keeps a tunnel to an origin alive and sends the next
 * request (and every HTTP/2 stream after it) through that same tunnel, so a swap that only changed what a NEW
 * connection uses would be invisible to the page that asked for it: the site would keep seeing the egress it
 * had just refused, which is exactly a rotation that bought nothing. So a swap DRAINS the tunnels opened on
 * the old egress — `RELAY_DRAIN_GRACE_MS` for a response already in flight to finish, and never past
 * `RELAY_DRAIN_CAP_MS` — which is what makes Chrome dial again through the new upstream.
 *
 * WHAT IT SPEAKS. It is an HTTP proxy to the browser (that is all Chrome needs to be told), and it carries
 * the four upstreams the proxy component stores:
 *
 *   `http://` / `https://`   an HTTP proxy: `CONNECT host:port` for a tunnel, absolute-form for plain HTTP
 *                            (an `https://` proxy is the same protocol over TLS);
 *   `socks4`                 SOCKS4, and SOCKS4a for a host name (which is what an un-resolved target is);
 *   `socks5`                 SOCKS5, with username/password authentication when the record carries one;
 *   no upstream at all       DIRECT: the relay connects to the target itself.
 *
 * THREE LIFETIMES, and they are the whole contract of this module:
 *
 *   `listen()`     once, before the browser is launched. The port is read back from the RUNNING server, never
 *                  probed beforehand, so no other process can take it in between;
 *   `set(record)`  any number of times, at any moment. It never throws, never refuses because a tunnel is
 *                  open, and never touches the browser: it swaps the upstream the NEXT connection will use and
 *                  drains the tunnels that were opened on the old one, so the page that asked cannot keep
 *                  leaving through the egress it was refused on;
 *   `close()`      once, when the browser is closed. It ends the listener and every tunnel it carried.
 *
 * WHAT IT NEVER DOES. It logs nothing about a credential (`status()` reports an upstream ID and a port), it
 * binds only to the loopback interface, and it makes no decision about which proxy comes next — the proxy
 * component chooses, the session manager announces, and this file only carries.
 */

import { createServer, request as httpRequest } from 'node:http';
import { connect as socketConnect, isIP } from 'node:net';
import { connect as secureConnect } from 'node:tls';

/** The interface this relay may be reached on. Never `0.0.0.0`, never a LAN address. */
export const RELAY_HOST = '127.0.0.1';

/** How long an upstream may take to accept a connection, or to answer a CONNECT/handshake. */
export const DEFAULT_RELAY_TIMEOUT_MS = 20000;

/**
 * HOW LONG A TUNNEL OPENED ON THE OLD EGRESS MAY LIVE AFTER A SWAP.
 *
 * A response already in flight is given this long to finish before its tunnel is closed. It is a grace, not a
 * promise: a rotation that left a refused egress open would be a rotation that changed nothing.
 */
export const RELAY_DRAIN_GRACE_MS = 400;

/** The longest a tunnel may survive a swap, whatever it is still moving. A rotation is not a suggestion. */
export const RELAY_DRAIN_CAP_MS = 3000;

/** How large a proxy's own answer (a CONNECT head) may be before it is refused as unusable. */
const MAX_HEAD_BYTES = 64 * 1024;

/** Structured refusals, in the shape every other module of this client uses. */
export const RELAY_ERRORS = Object.freeze({
  listen_failed: 'relay_listen_failed',
  upstream_invalid: 'relay_upstream_invalid'
});

const quiet = { info() {}, warn() {}, problem() {} };

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

const text = (value) => (typeof value === 'string' ? value.trim() : '');

/** The schemes this relay can carry. What a stored proxy record can name. */
export const RELAY_SCHEMES = Object.freeze(['http', 'https', 'socks4', 'socks5']);

/**
 * ONE stored proxy record as the relay needs it: where to connect, how, and with which credentials.
 *
 * The record arrives from `proxy/index.js#connection()` (`{ id, scheme, server, username, password }`), so
 * the ADDRESS is read from `server` — the one field that is authoritative — and never re-derived from the
 * host/port pair (which a rotated record need not carry at all). A record that cannot name a usable address
 * is `null`, and the caller refuses it by name instead of quietly going direct: a session that silently lost
 * its egress is exactly the outcome this client must never produce.
 *
 * @param {object|null} connection
 * @returns {{id: string|null, scheme: string, host: string, port: number, username: string, password: string}|null}
 */
export function relayUpstream(connection) {
  if (!connection || typeof connection !== 'object' || Array.isArray(connection)) return null;

  const raw = text(connection.server);
  if (!raw) return null;

  let url = null;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }

  const scheme = String(url.protocol ?? '').replace(':', '').toLowerCase();
  if (!RELAY_SCHEMES.includes(scheme)) return null;

  // `URL.hostname` keeps the brackets of an IPv6 literal; every connect call wants them off.
  const host = String(url.hostname ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return null;

  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  return {
    id: typeof connection.id === 'string' && connection.id ? connection.id : null,
    scheme,
    host,
    port,
    username: typeof connection.username === 'string' ? connection.username : '',
    password: typeof connection.password === 'string' ? connection.password : ''
  };
}

/** `host:port`, with an IPv6 literal bracketed — the authority a CONNECT line carries. */
function authority({ host, port }) {
  return `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

/** `Proxy-Authorization` for an upstream that asks for one. Never logged, never returned. */
function authorization(upstream) {
  if (!upstream || !upstream.username) return null;
  const pair = `${upstream.username}:${upstream.password ?? ''}`;
  return `Basic ${Buffer.from(pair, 'utf8').toString('base64')}`;
}

/**
 * A socket to ONE address, with a timeout that is a REFUSAL rather than a wait.
 *
 * `tls` is used for an `https://` upstream, which is the same HTTP proxy protocol over TLS; a target is never
 * TLS here, because the browser's own TLS is end-to-end inside the tunnel.
 */
function openSocket({ host, port, tls = false, timeoutMs = DEFAULT_RELAY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const socket = tls
      ? secureConnect({ host, port, servername: isIP(host) ? undefined : host })
      : socketConnect({ host, port });
    const fail = (error) => {
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.setTimeout(timeoutMs, () => fail(new Error(`no answer from ${authority({ host, port })}`)));
    socket.once(tls ? 'secureConnect' : 'connect', () => {
      socket.removeListener('error', fail);
      socket.setTimeout(0);
      socket.setNoDelay?.(true);
      resolve(socket);
    });
  });
}

/**
 * Waits until a PAUSED socket has something to read, or fails because it ended.
 *
 * The handshakes below never attach a `data` listener: a socket with none stays paused, so Chrome's (or the
 * proxy's) first bytes are buffered by the stream itself and read with `read()`. That is what makes the
 * leftover of one handshake step — and the first byte of the tunneled protocol — impossible to lose.
 */
function waitReadable(stream) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener('readable', onReadable);
      stream.removeListener('end', onEnd);
      stream.removeListener('close', onClose);
      stream.removeListener('error', onError);
    };
    const fail = (error) => {
      cleanup();
      reject(error);
    };
    function onReadable() {
      cleanup();
      resolve();
    }
    function onEnd() {
      fail(new Error('the proxy closed the connection before it answered'));
    }
    function onClose() {
      fail(new Error('the proxy closed the connection before it answered'));
    }
    function onError(error) {
      fail(error);
    }
    stream.once('readable', onReadable);
    stream.once('end', onEnd);
    stream.once('close', onClose);
    stream.once('error', onError);
  });
}

/** EXACTLY `count` bytes from a paused socket. The rest stays in the stream, untouched. */
async function readAtLeast(socket, count) {
  for (;;) {
    if (socket.destroyed || socket.readableEnded) {
      throw new Error('the proxy closed the connection before it answered');
    }
    const chunk = socket.read(count);
    if (chunk && chunk.length === count) return chunk;
    if (count === 0) return Buffer.alloc(0);
    await waitReadable(socket);
  }
}

/** A proxy's answer up to its blank line, with everything after it pushed back for the tunnel. */
async function readHead(socket) {
  let buffer = Buffer.alloc(0);
  for (;;) {
    const chunk = socket.read();
    if (chunk) buffer = Buffer.concat([buffer, chunk]);
    const end = buffer.indexOf('\r\n\r\n');
    if (end >= 0) {
      const rest = buffer.subarray(end + 4);
      if (rest.length > 0) socket.unshift(Buffer.from(rest));
      return buffer.subarray(0, end).toString('latin1');
    }
    if (buffer.length > MAX_HEAD_BYTES) throw new Error('the proxy answer is too large');
    if (socket.destroyed || socket.readableEnded) {
      throw new Error('the proxy closed the connection before it answered');
    }
    await waitReadable(socket);
  }
}

/** The status code of an HTTP answer head, or null. */
function statusOf(head) {
  const match = /^HTTP\/1\.[01] (\d{3})/i.exec(String(head ?? ''));
  return match ? Number(match[1]) : null;
}

/**
 * A TUNNEL to `target`, through ONE upstream — the one primitive every browser request needs.
 *
 * The protocol is chosen by the upstream's scheme and nothing else. A failure is a rejection whose message
 * names the protocol step and never the credential: a proxy that refuses a login is reported as "refused the
 * credentials", not with the values.
 */
async function tunnel(upstream, target, { timeoutMs = DEFAULT_RELAY_TIMEOUT_MS } = {}) {
  if (!upstream) return openSocket({ host: target.host, port: target.port, timeoutMs });
  if (upstream.scheme === 'socks5') return socks5Tunnel(upstream, target, timeoutMs);
  if (upstream.scheme === 'socks4') return socks4Tunnel(upstream, target, timeoutMs);
  return httpTunnel(upstream, target, timeoutMs);
}

/** `CONNECT host:port` to an HTTP proxy (over TLS when the record says `https://`). */
async function httpTunnel(upstream, target, timeoutMs) {
  const socket = await openSocket({
    host: upstream.host,
    port: upstream.port,
    tls: upstream.scheme === 'https',
    timeoutMs
  });

  try {
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('the proxy did not answer the tunnel in time')));
    const auth = authorization(upstream);
    const where = authority(target);
    socket.write(
      `CONNECT ${where} HTTP/1.1\r\nHost: ${where}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}` +
        'Proxy-Connection: keep-alive\r\n\r\n'
    );
    const head = await readHead(socket);
    const status = statusOf(head);
    if (status !== 200) {
      throw new Error(
        status === 407
          ? 'the proxy refused the credentials'
          : `the proxy refused the tunnel (${status ?? 'no status'})`
      );
    }
    socket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** SOCKS5, including username/password authentication when the record carries one. */
async function socks5Tunnel(upstream, target, timeoutMs) {
  const socket = await openSocket({ host: upstream.host, port: upstream.port, timeoutMs });

  try {
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('the proxy did not answer the handshake in time')));

    const methods = upstream.username ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
    const greeting = await readAtLeast(socket, 2);
    if (greeting[0] !== 0x05) throw new Error('the proxy is not a SOCKS5 proxy');

    if (greeting[1] === 0x02) {
      const user = Buffer.from(upstream.username, 'utf8');
      const pass = Buffer.from(upstream.password ?? '', 'utf8');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const answer = await readAtLeast(socket, 2);
      if (answer[1] !== 0x00) throw new Error('the proxy refused the credentials');
    } else if (greeting[1] !== 0x00) {
      throw new Error('the proxy offered no usable authentication method');
    }

    socket.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00]),
        addressOf(target.host),
        Buffer.from([(target.port >> 8) & 0xff, target.port & 0xff])
      ])
    );

    const head = await readAtLeast(socket, 4);
    if (head[1] !== 0x00) throw new Error(`the proxy refused the connection (SOCKS5 code ${head[1]})`);
    // The bound address the answer carries is not used; it is read so the stream is left at the tunnel.
    if (head[3] === 0x01) await readAtLeast(socket, 4 + 2);
    else if (head[3] === 0x04) await readAtLeast(socket, 16 + 2);
    else if (head[3] === 0x03) {
      const length = (await readAtLeast(socket, 1))[0];
      await readAtLeast(socket, length + 2);
    } else throw new Error('the proxy answered with an unknown address type');

    socket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** SOCKS4, and SOCKS4a when the target is a name (Chrome hands a proxy a host name, not an address). */
async function socks4Tunnel(upstream, target, timeoutMs) {
  const socket = await openSocket({ host: upstream.host, port: upstream.port, timeoutMs });

  try {
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('the proxy did not answer the handshake in time')));
    const port = Buffer.from([(target.port >> 8) & 0xff, target.port & 0xff]);
    const user = Buffer.from(upstream.username ?? '', 'utf8');

    let request = null;
    if (isIP(target.host) === 4) {
      const octets = Buffer.from(target.host.split('.').map((part) => Number(part) & 0xff));
      request = Buffer.concat([Buffer.from([0x04, 0x01]), port, octets, user, Buffer.from([0x00])]);
    } else if (isIP(target.host) === 6) {
      throw new Error('a SOCKS4 proxy cannot carry an IPv6 target');
    } else {
      // SOCKS4a: an unspecified address (`0.0.0.1`) followed by the name, which the proxy resolves.
      request = Buffer.concat([
        Buffer.from([0x04, 0x01]),
        port,
        Buffer.from([0x00, 0x00, 0x00, 0x01]),
        user,
        Buffer.from([0x00]),
        Buffer.from(target.host, 'utf8'),
        Buffer.from([0x00])
      ]);
    }

    socket.write(request);
    const answer = await readAtLeast(socket, 8);
    if (answer[1] !== 0x5a) throw new Error(`the proxy refused the connection (SOCKS4 code ${answer[1]})`);
    socket.setTimeout(0);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

/** The SOCKS5 address field for a target: an IPv4/IPv6 literal, or a length-prefixed name. */
function addressOf(host) {
  const version = isIP(host);
  if (version === 4) {
    return Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map((part) => Number(part) & 0xff))]);
  }
  if (version === 6) {
    return Buffer.concat([Buffer.from([0x04]), expandIpv6(host)]);
  }
  const name = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([0x03, name.length]), name]);
}

/** An IPv6 literal as its 16 bytes. Expanded here because a target arrives as text. */
function expandIpv6(host) {
  const halves = String(host).split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (head.length + tail.length);
  const groups = [...head, ...Array(Math.max(0, missing)).fill('0'), ...tail];
  const bytes = Buffer.alloc(16);
  groups.slice(0, 8).forEach((group, index) => {
    const value = parseInt(group || '0', 16);
    bytes[index * 2] = (value >> 8) & 0xff;
    bytes[index * 2 + 1] = value & 0xff;
  });
  return bytes;
}

/** The headers a relay must NOT forward: they describe the hop it is replacing. */
function stripHopByHop(headers = {}) {
  const kept = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (key === 'proxy-connection' || key === 'proxy-authorization') continue;
    if (key === 'connection' || key === 'keep-alive' || key === 'upgrade') continue;
    kept[key] = value;
  }
  return kept;
}

/**
 * HOW MANY BYTES A TUNNEL HAS MOVED IN TOTAL — the measurement a drain decides with.
 *
 * `bytesRead`/`bytesWritten` are cumulative node counters, so comparing two readings answers the only question
 * a swap needs answered: is this tunnel carrying something right now, or is the browser merely holding it open
 * to send its next request through the egress that was just replaced?
 */
function carriedBytes(client, upstreamSocket) {
  const count = (socket) => Number(socket?.bytesRead ?? 0) + Number(socket?.bytesWritten ?? 0);
  return count(client) + count(upstreamSocket);
}

/**
 * A connection record's upstream, normalized — or `null` for "direct".
 *
 * `set(null)` is a DECISION (run direct), not a mistake, so it is not refused; a record that IS given but
 * cannot be read is refused by the caller, because that one would silently change the egress.
 */
function normalize(connection) {
  if (connection === null || connection === undefined) return { ok: true, upstream: null };
  const upstream = relayUpstream(connection);
  if (!upstream) {
    return refusal(RELAY_ERRORS.upstream_invalid, 'that proxy record does not describe a usable egress');
  }
  return { ok: true, upstream };
}

/**
 * Builds ONE session's egress relay.
 *
 * @param {object} [options]
 * @param {string|null} [options.sessionId] - for the log only; it never travels anywhere.
 * @param {object|null} [options.upstream] - the connection record the relay starts on (`null` = direct).
 * @param {number} [options.connectTimeoutMs] - how long an upstream may take before the attempt is refused.
 * @param {() => Date} [options.now]
 * @param {object} [options.log]
 */
export function createEgressRelay({
  sessionId = null,
  upstream: initial = null,
  connectTimeoutMs = DEFAULT_RELAY_TIMEOUT_MS,
  now = () => new Date(),
  log = quiet
} = {}) {
  const timeoutMs =
    Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0 ? connectTimeoutMs : DEFAULT_RELAY_TIMEOUT_MS;

  let server = null;
  let port = null;
  let listeningSince = null;
  /** THE CURRENT UPSTREAM — the one fact a rotation changes, and the only one a connection reads. */
  let upstream = null;
  let switchedAt = null;
  /** The upstream sockets this relay carries, so `close()` can end them instead of leaking them. */
  const carried = new Set();
  /**
   * THE TUNNELS THAT ARE OPEN, each with the byte count it last showed.
   *
   * `carried` is what `close()` ends; this is what a SWAP drains. A byte counter is the only honest way to tell
   * a response in flight (it is moving bytes, so it earns one more grace) from a connection a browser is merely
   * holding open to reuse (it is not, so it goes now).
   */
  const tunnels = new Set();
  /** How many tunnels a swap is still closing — `0` when nothing is being drained. */
  let draining = 0;
  /** The pending drain step, so `close()` can end it instead of leaving a timer behind. */
  let drainTimer = null;

  /**
   * THE SEED, and it is not allowed to fail quietly: a record the caller passed that cannot be read would
   * otherwise launch the browser DIRECT, which is a silent egress change. The refusal is kept and returned by
   * `listen()`, so the launch that would have used it never happens.
   */
  const seeded = normalize(initial);
  const seedRefusal = seeded.ok === true ? null : seeded;
  if (seeded.ok === true) upstream = seeded.upstream;

  const iso = () => now().toISOString();

  /**
   * THE SWAP — what a rotation is, from this module's point of view.
   *
   * It is synchronous on purpose: the caller is answering a payload, and the answer must describe an egress
   * that is already in effect for everything the browser does next.
   *
   * AND IT DRAINS WHAT IS OPEN ON THE OLD EGRESS. A browser reuses its tunnels, so swapping `upstream` alone
   * would leave the asking document leaving through the very address it was refused on until Chrome felt like
   * closing that socket. The tunnels are closed instead — after a grace, so a response already on the wire can
   * finish — and the next request the page makes has no choice but to dial again, through the new upstream.
   */
  function set(connection) {
    const normalized = normalize(connection);
    if (normalized.ok !== true) return normalized;
    const previous = upstream;
    const changed = (previous?.id ?? null) !== (normalized.upstream?.id ?? null);
    upstream = normalized.upstream;
    switchedAt = iso();
    log.info('relay', {
      step: 'upstream',
      sessionId,
      from: previous?.id ?? null,
      to: upstream?.id ?? null,
      direct: upstream === null,
      tunnels: tunnels.size
    });
    if (changed) drain();
    return {
      ok: true,
      proxyId: upstream?.id ?? null,
      previousId: previous?.id ?? null,
      direct: upstream === null,
      port,
      /** How many tunnels opened on the old egress are being closed, so the new one is the only way out. */
      draining,
      tunnels: tunnels.size
    };
  }

  /** The upstream in use right now (a connection record, or null). Read by every new connection. */
  function current() {
    return upstream;
  }

  /** The `CONNECT host:port` target, or null when the line is not one this relay can carry. */
  const connectTarget = (value) => {
    const match = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(String(value ?? '').trim());
    if (!match) return null;
    const port_ = Number(match[2]);
    if (!Number.isInteger(port_) || port_ < 1 || port_ > 65535) return null;
    return { host: match[1], port: port_ };
  };

  /** The target of a plain (absolute-form) URL the browser sent, or null. */
  const urlTarget = (value, fallbackHost = '') => {
    const raw = String(value ?? '');
    try {
      const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${fallbackHost}${raw}`);
      const host = String(parsed.hostname ?? '').replace(/^\[|\]$/g, '');
      if (!host) return null;
      return {
        host,
        port: Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`
      };
    } catch {
      return null;
    }
  };

  /** Ends ONE tunnel from both sides, and forgets it. Never throws: a tunnel may already be gone. */
  const closeTunnel = (open) => {
    tunnels.delete(open);
    carried.delete(open.upstream);
    try {
      open.client.destroy();
    } catch {
      // The browser already went away.
    }
    try {
      open.upstream.destroy();
    } catch {
      // The upstream already went away.
    }
  };

  /**
   * THE DRAIN — what makes a swap REAL to a browser that keeps its connections.
   *
   * A tunnel opened on the old egress is closed, so the next request the page makes has to dial again and
   * therefore leaves through the new upstream. Two rules keep that honest in both directions:
   *
   *   - a tunnel that is MOVING BYTES is carrying a response, so it is given one more grace (`RELAY_DRAIN_GRACE_MS`)
   *     instead of being cut mid-flight;
   *   - nothing survives `RELAY_DRAIN_CAP_MS`. An egress the portal has already refused is not worth a request
   *     that has not finished — and a rotation that leaves the old tunnel open is a rotation that did nothing.
   *
   * It is fire-and-forget on purpose: `set()` answers the caller immediately, because the answer is about the
   * EGRESS (already swapped) and never about a socket the browser may still be draining.
   */
  function drain() {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    if (tunnels.size === 0) {
      draining = 0;
      return;
    }

    const deadline = Date.now() + RELAY_DRAIN_CAP_MS;
    draining = tunnels.size;
    log.info('relay', { step: 'drain', sessionId, tunnels: tunnels.size, upstream: upstream?.id ?? null });

    const step = () => {
      drainTimer = null;
      if (tunnels.size === 0) {
        draining = 0;
        return;
      }
      const expired = Date.now() >= deadline;
      for (const open of [...tunnels]) {
        const moved = carriedBytes(open.client, open.upstream);
        if (moved !== open.moved && !expired) {
          // Still carrying something: one more grace, and the cap is what stops it being endless.
          open.moved = moved;
          continue;
        }
        closeTunnel(open);
      }
      draining = tunnels.size;
      if (tunnels.size > 0) {
        drainTimer = setTimeout(step, RELAY_DRAIN_GRACE_MS);
        drainTimer?.unref?.();
        return;
      }
      log.info('relay', { step: 'drained', sessionId, upstream: upstream?.id ?? null });
    };

    drainTimer = setTimeout(step, RELAY_DRAIN_GRACE_MS);
    drainTimer?.unref?.();
  }

  /** Ends one client's tunnel from BOTH sides, so neither half is left half-open. */
  const join = (client, upstreamSocket) => {
    carried.add(upstreamSocket);
    const open = { client, upstream: upstreamSocket, moved: carriedBytes(client, upstreamSocket) };
    tunnels.add(open);
    const forget = () => {
      carried.delete(upstreamSocket);
      tunnels.delete(open);
      if (tunnels.size === 0) draining = 0;
    };
    upstreamSocket.on('close', forget);
    upstreamSocket.on('error', forget);

    const finish = () => {
      forget();
      client.destroy();
      upstreamSocket.destroy();
    };
    client.on('close', finish);
    client.on('error', finish);
    upstreamSocket.on('close', finish);
    upstreamSocket.on('error', finish);
    client.pipe(upstreamSocket);
    upstreamSocket.pipe(client);
  };

  /** Answers `CONNECT host:port` — the lane every https/wss request takes. */
  function carryConnect(req, clientSocket, head) {
    const chosen = upstream;
    const target = connectTarget(req.url);
    const refuse = () => {
      try {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch {
        // The browser already went away.
      }
    };
    if (!target) {
      refuse();
      return;
    }

    tunnel(chosen, target, { timeoutMs })
      .then((upstreamSocket) => {
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: ify-relay\r\n\r\n');
        if (head && head.length) upstreamSocket.write(head);
        join(clientSocket, upstreamSocket);
      })
      .catch((error) => {
        log.warn('relay', {
          step: 'tunnel-failed',
          sessionId,
          upstream: chosen?.id ?? null,
          host: target.host,
          message: String(error?.message ?? error).slice(0, 160)
        });
        refuse();
      });
  }

  /** Answers a PLAIN HTTP request — the only lane that is not a tunnel. */
  function carryRequest(req, res) {
    const chosen = upstream;
    const target = urlTarget(req.url, req.headers.host ?? '');
    if (!target) {
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('the relay could not read the request target');
      return;
    }

    const headers = stripHopByHop(req.headers);
    if (req.headers.host) headers.host = req.headers.host;
    // The relay opens its own connection for this request, so the browser's keep-alive cannot be promised.
    headers.connection = 'close';

    // AN HTTP UPSTREAM IS SPOKEN TO IN ABSOLUTE FORM — that is what makes it a proxy. DIRECT and SOCKS
    // egresses are the connection itself, so they are reached through a tunnel and the request is origin-form.
    const viaHttpProxy = chosen && (chosen.scheme === 'http' || chosen.scheme === 'https');
    if (viaHttpProxy) {
      const auth = authorization(chosen);
      if (auth) headers['proxy-authorization'] = auth;
    }

    const outbound = httpRequest(
      viaHttpProxy
        ? {
            host: chosen.host,
            port: chosen.port,
            method: req.method,
            path: /^[a-z][a-z0-9+.-]*:\/\//i.test(String(req.url ?? ''))
              ? req.url
              : `http://${req.headers.host ?? authority(target)}${req.url ?? '/'}`,
            headers,
            agent: false
          }
        : {
            host: target.host,
            port: target.port,
            method: req.method,
            path: target.path,
            headers,
            agent: false,
            createConnection: (options, callback) => {
              tunnel(chosen, target, { timeoutMs })
                .then((socket) => callback(null, socket))
                .catch((error) => callback(error));
            }
          }
    );

    outbound.on('response', (answer) => {
      if (!res.headersSent) res.writeHead(answer.statusCode ?? 502, stripHopByHop(answer.headers));
      answer.pipe(res);
    });

    outbound.on('error', (error) => {
      log.warn('relay', {
        step: 'request-failed',
        sessionId,
        upstream: chosen?.id ?? null,
        message: String(error?.message ?? error).slice(0, 160)
      });
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('the egress could not carry this request');
    });

    req.pipe(outbound);
  }

  /**
   * Answers a plain `ws://` upgrade: the browser's own handshake is carried inside a tunnel, unchanged.
   *
   * `https`/`wss` never reach this lane — they arrive as `CONNECT`, which is already a tunnel.
   */
  function carryUpgrade(req, clientSocket, head) {
    const chosen = upstream;
    const target = urlTarget(req.url, req.headers.host ?? '');
    const refuse = () => {
      try {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch {
        // The browser already went away.
      }
    };
    if (!target) {
      refuse();
      return;
    }

    tunnel(chosen, target, { timeoutMs })
      .then((upstreamSocket) => {
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        const lines = [
          `${req.method ?? 'GET'} ${target.path} HTTP/1.1`,
          `Host: ${req.headers.host ?? authority(target)}`
        ];
        for (const [name, value] of Object.entries(req.headers)) {
          const key = name.toLowerCase();
          // Only the relay's own hop headers go; `Connection: Upgrade` and `Upgrade` ARE the handshake.
          if (key === 'proxy-connection' || key === 'proxy-authorization') continue;
          if (Array.isArray(value)) for (const entry of value) lines.push(`${name}: ${entry}`);
          else if (typeof value === 'string') lines.push(`${name}: ${value}`);
        }
        upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head && head.length) upstreamSocket.write(head);
        join(clientSocket, upstreamSocket);
      })
      .catch((error) => {
        log.warn('relay', {
          step: 'upgrade-failed',
          sessionId,
          upstream: chosen?.id ?? null,
          host: target.host,
          message: String(error?.message ?? error).slice(0, 160)
        });
        refuse();
      });
  }

  /** Starts the listener on the port the OPERATING SYSTEM assigns. */
  function listen() {
    if (seedRefusal) return Promise.resolve(seedRefusal);
    if (server) return Promise.resolve(refusal(RELAY_ERRORS.listen_failed, 'this relay is already listening'));
    return new Promise((resolve) => {
      const created = createServer((req, res) => {
        try {
          carryRequest(req, res);
        } catch (error) {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('the egress could not carry this request');
        }
      });

      created.on('connect', (req, socket, head) => {
        socket.on('error', () => socket.destroy());
        carryConnect(req, socket, head);
      });
      created.on('upgrade', (req, socket, head) => {
        socket.on('error', () => socket.destroy());
        carryUpgrade(req, socket, head);
      });
      created.on('clientError', (error, socket) => {
        try {
          if (socket.writable && !socket.writableEnded) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        } catch {
          // Already closed.
        }
      });

      created.once('error', (error) => {
        server = null;
        port = null;
        log.problem('relay', {
          step: 'listen-failed',
          sessionId,
          cause: error?.code ?? null,
          message: String(error?.message ?? error).slice(0, 160)
        });
        resolve(
          refusal(RELAY_ERRORS.listen_failed, 'the session egress relay could not start on the loopback interface', {
            cause: error?.code ?? null
          })
        );
      });

      created.listen(0, RELAY_HOST, () => {
        const address = created.address();
        const assigned = typeof address === 'object' && address ? Number(address.port) : NaN;
        if (!Number.isInteger(assigned) || assigned <= 0) {
          created.close();
          resolve(refusal(RELAY_ERRORS.listen_failed, 'the operating system did not report an assigned port'));
          return;
        }
        server = created;
        port = assigned;
        listeningSince = iso();
        log.info('relay', { step: 'listening', sessionId, port: assigned, upstream: upstream?.id ?? null });
        resolve({ ok: true, url: `http://${RELAY_HOST}:${assigned}`, port: assigned, host: RELAY_HOST });
      });
    });
  }

  /** Ends the listener and every tunnel it carried. Idempotent, and nothing is left bound afterwards. */
  function close() {
    const currentServer = server;
    server = null;
    port = null;
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
    draining = 0;
    for (const open of [...tunnels]) closeTunnel(open);
    tunnels.clear();
    for (const socket of carried) {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    }
    carried.clear();
    if (!currentServer) return Promise.resolve({ ok: true, closed: false });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        currentServer.closeAllConnections?.();
        resolve({ ok: true, closed: true });
      }, 500);
      timer.unref?.();
      try {
        currentServer.close(() => {
          clearTimeout(timer);
          resolve({ ok: true, closed: true });
        });
        currentServer.closeIdleConnections?.();
      } catch {
        clearTimeout(timer);
        resolve({ ok: true, closed: true });
      }
    });
  }

  /**
   * The non-secret facts about this relay — what a diagnostic or `browser.status()` may show.
   *
   * NO CREDENTIAL, ever: the upstream is named by its ID, and the address of the relay itself is the only
   * network fact here.
   */
  function status() {
    return {
      listening: server?.listening === true,
      host: RELAY_HOST,
      port,
      url: port ? `http://${RELAY_HOST}:${port}` : null,
      upstreamId: upstream?.id ?? null,
      direct: upstream === null,
      tunnels: tunnels.size,
      /** How many tunnels opened on the previous egress are still being closed after the last swap. */
      draining,
      listeningSince,
      switchedAt
    };
  }

  return {
    listen,
    close,
    set,
    current,
    status,
    /** The upstream in use, by id only — what a snapshot may carry. */
    get upstreamId() {
      return upstream?.id ?? null;
    },
    /** The address the browser is launched at, once listening (`null` before that). */
    get url() {
      return port ? `http://${RELAY_HOST}:${port}` : null;
    },
    /** The port the operating system assigned (`null` before listening). */
    get port() {
      return port;
    },
    isListening: () => server?.listening === true
  };
}
