/**
 * The local HTTP surface — a minimal control API, not a second main server.
 *
 * WHAT IT IS FOR: authentication status and local sign-out, reading and updating local configuration,
 * managing proxy entries, managing the declared variable configuration, listing cached payload
 * metadata, starting and stopping automation runs, and reading session status and the diagnostics those
 * operations need. Nothing else exists, and no endpoint is speculative.
 *
 * THE SECURITY POSTURE, in order:
 *   1. it binds to `127.0.0.1` by default (`LOCAL_HOST` can move it, and the operator who does that has
 *      made a deliberate choice the log reports);
 *   2. the `Host` header must be a loopback name:port. A request that arrives with any other Host is
 *      refused, which is what stops a DNS-rebinding page from talking to this API as though it were
 *      same-origin;
 *   3. a STATE-CHANGING request (POST/PATCH/PUT/DELETE) must carry either NO `Origin` (a local tool,
 *      curl) or an `Origin` equal to this server's own — a foreign origin is refused. A JSON body
 *      additionally has to be sent as `application/json`, which a cross-site form cannot do; the ONE
 *      binary exception is the file-variable upload, whose body is the file itself;
 *   4. nothing that comes back carries a credential: no access key, no proxy password, no header.
 *
 * It is not a proxy for the main server: no route forwards an arbitrary request, and every main-server
 * call is made by the module that owns it, with the stored account's own headers.
 */

import express from 'express';

import { LocalError, errorBody } from './errors.js';
import { mediaDir, publicDir } from './paths.js';
import { createLogger } from './log.js';
import { SERVICE_NAME, SERVICE_VERSION } from './version.js';
import { isMediaFile } from './media/audio.js';
import { DEFAULT_INCLUDE_PROXY, DEFAULT_MODE } from './session/manager.js';

/** The header a same-origin local call may carry. */
const LOCAL_ORIGIN_HEADER = 'origin';

/** The name of the local control panel's own marker header (informational, never a permission). */
export const LOCAL_CLIENT_HEADER = 'X-BLSIFY-LOCAL';

/** True when a host string names the loopback interface (any port). */
export function isLoopbackHost(host) {
  const value = String(host ?? '').toLowerCase().trim();
  if (!value) return false;
  const name = value.startsWith('[') ? value.slice(0, value.indexOf(']') + 1) : value.split(':')[0];
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]' || name === '::1';
}

/** The origins this server considers its own, for a given port. */
export function localOrigins(port) {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]);
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The ONE binary upload route. Every other state-changing request is JSON; a file variable is sent
 * as the file's own bytes (`application/octet-stream`, `image/png`, …), with its declaration path and
 * original name in the query, so no multipart parser or new dependency is needed.
 */
export function isFileVariableUpload(path) {
  return /^\/api\/profiles\/[^/]+\/variables\/file\/?$/.test(String(path ?? ''));
}

/**
 * THE STATUS ONE DECLARED-VARIABLE REFUSAL TRAVELS WITH.
 *
 * `/api/extension/data` is the ONE endpoint whose SUCCESS body is a bare JSON value, so a caller can
 * no longer tell success from failure by looking for `ok` in the body. The status carries that, and
 * the body stays the controller's own refusal (`{ ok: false, error, message, … }`) — the code a
 * payload already handles, unchanged.
 */
export const DATA_REFUSAL_STATUS = Object.freeze({
  unauthorized: 401,
  invalid_manifest_path: 400,
  unsupported_data_path: 400,
  profile_required: 400,
  data_invalid: 422,
  data_missing: 404,
  data_not_initialized: 409,
  payload_unavailable: 409,
  profile_missing: 409,
  session_unknown: 404,
  storage_failed: 500
});

/** The status for one refusal, defaulting to a plain bad request. */
export function dataRefusalStatus(refusal) {
  const code = typeof refusal?.error === 'string' ? refusal.error : '';
  return DATA_REFUSAL_STATUS[code] ?? 400;
}

/**
 * Builds the local Express application.
 *
 * @param {object} options
 * @param {object} options.app - the composed application (`createApplication()`).
 * @param {number} [options.port] - the port this server listens on (for the origin check).
 * @param {object} [options.log]
 */
export function createLocalServer({ app, port = 4319, log = createLogger('api') } = {}) {
  if (!app) throw new Error('the local server needs the application');

  const server = express();
  const origins = localOrigins(port);

  server.disable('x-powered-by');

  // Host must be a loopback name — the DNS-rebinding guard.
  server.use((req, res, next) => {
    if (!isLoopbackHost(req.headers.host)) {
      return res.status(421).json({
        ok: false,
        error: 'invalid_host',
        message: 'the request is not addressed to the local client'
      });
    }
    next();
  });

  // State-changing requests: same-origin (or no Origin at all) and a JSON body.
  server.use((req, res, next) => {
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) return next();

    const origin = req.headers[LOCAL_ORIGIN_HEADER];
    if (typeof origin === 'string' && origin.length > 0 && !origins.has(origin)) {
      return res.status(403).json({
        ok: false,
        error: 'invalid_origin',
        message: 'the request did not come from this application'
      });
    }

    const type = String(req.headers['content-type'] ?? '').toLowerCase();
    const length = Number(req.headers['content-length'] ?? 0);
    const hasBody = length > 0 || req.headers['transfer-encoding'] !== undefined;
    if (hasBody && !type.startsWith('application/json') && !isFileVariableUpload(req.path)) {
      return res.status(415).json({
        ok: false,
        error: 'unsupported_media_type',
        message: 'a state-changing request must send application/json'
      });
    }

    // A same-origin page may also identify itself; the marker is checked only when it is sent, so a
    // curl call is not forced to know it.
    const marker = req.headers[LOCAL_CLIENT_HEADER.toLowerCase()];
    if (marker !== undefined && marker !== '1') {
      return res.status(400).json({
        ok: false,
        error: 'invalid_client_marker',
        message: 'the local client marker is not recognised'
      });
    }

    next();
  });

  // The file-variable upload is BINARY and route-scoped; every other body stays JSON. It runs before
  // the JSON parser, which then leaves an already-parsed body alone.
  server.use(
    '/api/profiles/:id/variables/file',
    express.raw({ type: () => true, limit: '32mb' })
  );

  server.use(express.json({ limit: '256kb' }));

  // The control surface itself, served from this same process.
  server.use('/', express.static(publicDir, { index: 'index.html', extensions: ['html'] }));

  /**
   * THE PANEL'S OWN NOTIFICATION SOUNDS.
   *
   * The Sessions page plays one of these when a payload asks for it through a progress event. The files
   * ship in `local/src/media` and are served under a FIXED set of names — no traversal, no caller-chosen
   * path, and no duplicate copy under `public/`. The set itself is declared once, in `src/media/audio.js`,
   * and `session/progress.js` keeps an event's `audio` only when it names one of the same sounds: the
   * route and the validator can never disagree about what this client has.
   */
  server.get('/media/:file', (req, res, next) => {
    const file = String(req.params.file ?? '');
    if (!isMediaFile(file)) {
      return res.status(404).json({ ok: false, error: 'not_found', message: 'no such media file' });
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(file, { root: mediaDir }, (error) => {
      if (error) next(error);
    });
  });

  // ---- local profiles ---------------------------------------------------------
  //
  // LOCAL OWNERSHIP: these are the agency owner's own identities on this machine, with their own Gmail,
  // Google OAuth configuration and declared-variable values. Nothing here is sent to the main server, and
  // nothing here authorizes anything: the account remains the server's answer.
  // A refusal is a STRUCTURED 200 answer, not an HTTP failure: the page needs the per-row problems, and
  // this is the convention the variables routes already use. Only a real fault is an HTTP error.

  server.get('/api/profiles', (req, res, next) => {
    try {
      res.json(app.profiles.list());
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/profiles', async (req, res, next) => {
    try {
      const created = app.profiles.create(req.body ?? {});
      // A refusal is a STRUCTURED answer, not an HTTP failure: the page needs the per-row problems, and
      // this is the convention the variables routes already use.
      if (created.ok !== true) return res.status(200).json(created);

      // THE ADDRESS THE PROFILE WAS CREATED WITH IS ALSO ITS `account.email`. One value, typed once:
      // every declared email variable that is still empty is filled from the profile, and the answer says
      // which ones were written so the page can report it instead of the operator finding out later.
      const emailVariables = await app.profiles.syncEmailVariables(created.profile.id);
      res.status(201).json({ ...created, emailVariables });
    } catch (error) {
      next(error);
    }
  });

  server.patch('/api/profiles/:id', async (req, res, next) => {
    try {
      // The address BEFORE the edit, so an email variable that still holds it can follow the change — and
      // one an operator typed by hand cannot be overwritten.
      const before = app.profiles.variables(req.params.id);
      const updated = app.profiles.update(req.params.id, req.body ?? {});
      if (updated.ok !== true) return res.json(updated);

      const previous = before.ok === true ? before.profile?.gmail ?? null : null;
      const changed = Boolean(previous) && previous !== updated.profile?.gmail;
      const emailVariables = changed
        ? await app.profiles.syncEmailVariables(updated.profile.id, { previous })
        : null;

      res.json({ ...updated, emailVariables });
    } catch (error) {
      next(error);
    }
  });

  server.delete('/api/profiles/:id', (req, res, next) => {
    try {
      const removed = app.profiles.remove(req.params.id);
      res.json(removed);
    } catch (error) {
      next(error);
    }
  });

  /** The declared variables of ONE profile: definitions from the manifest, values from this profile. */
  server.get('/api/profiles/:id/variables', (req, res, next) => {
    try {
      const snapshot = app.profiles.variables(req.params.id);
      res.json(snapshot);
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/profiles/:id/variables/file', async (req, res, next) => {
    try {
      const path = typeof req.query.path === 'string' ? req.query.path : '';
      if (!path.trim()) {
        throw LocalError.badRequest('invalid_payload', 'a declared variable path is required');
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw LocalError.badRequest('invalid_payload', 'the uploaded file is empty');
      }

      const uploaded = await app.profiles.uploadFile(req.params.id, {
        path,
        name: typeof req.query.name === 'string' ? req.query.name : '',
        mime: typeof req.query.type === 'string' ? req.query.type : req.headers['content-type'],
        data: req.body
      });
      res.json(uploaded);
    } catch (error) {
      next(error);
    }
  });

  server.put('/api/profiles/:id/variables', async (req, res, next) => {
    try {
      const path = req.body?.path;
      if (typeof path !== 'string' || !path.trim()) {
        throw LocalError.badRequest('invalid_payload', 'a declared variable path is required');
      }
      if (!Object.prototype.hasOwnProperty.call(req.body ?? {}, 'value')) {
        throw LocalError.badRequest('invalid_payload', 'a value is required');
      }
      const written = await app.profiles.setVariable(req.params.id, { path, value: req.body.value });
      res.json(written);
    } catch (error) {
      next(error);
    }
  });

  server.delete('/api/profiles/:id/variables', async (req, res, next) => {
    try {
      const path = typeof req.query.path === 'string' ? req.query.path : req.body?.path;
      if (typeof path !== 'string' || !path.trim()) {
        throw LocalError.badRequest('invalid_payload', 'a declared variable path is required');
      }
      const cleared = await app.profiles.removeVariable(req.params.id, path);
      res.json(cleared);
    } catch (error) {
      next(error);
    }
  });

  /**
   * A profile's Google CONNECTION is not configured here any more.
   *
   * The OAuth application (ONE Desktop client id) belongs to the agency — `PUT /api/agency/oauth` — and a
   * profile only holds its own authorization (`/api/profiles/:id/gmail`). The old per-profile
   * `PUT /api/profiles/:id/oauth` routes were removed with the ownership: keeping them would let a page
   * write a second, competing application configuration into a table nothing reads.
   */

  // ---- status and diagnostics --------------------------------------------------
  server.get('/api/status', async (req, res, next) => {
    try {
      const account = await app.auth.status();
      // THE SHELL GETS THE CURATED DOCUMENT TOO: `/api/status` is a user-facing route, so the payload arrives in
      // the same restricted shape as `GET /api/payloads` — installed, active version, readiness, a safe sentence.
      const payload = app.payloads.publicStatus();
      const sessions = app.sessions.status();
      const proxy = app.proxy.list();
      const agency = app.agency.oauth();
      res.json({
        ok: true,
        // THE PROCESS'S OWN IDENTITY, read from `local/package.json` (`src/version.js`) and never a literal:
        // the version is the manifest ENGINE version a payload declares, so every surface that shows it is
        // showing the package this process actually is.
        service: SERVICE_NAME,
        version: SERVICE_VERSION,
        time: new Date().toISOString(),
        // THE LOCAL ADDRESS, read from the request this panel was served on — never a literal host or port,
        // and never the main server's. The sidebar footer names the process an operator is looking at.
        local: {
          url: `${req.protocol}://${req.get('host') ?? 'unknown'}`,
          host: req.hostname ?? null
        },
        mainServer: app.mainServer(),
        account: {
          state: account.state,
          connection: account.connection,
          profileId: account.profileId,
          lastError: account.lastError
        },
        payload,
        sessions: {
          counts: sessions.counts,
          limits: sessions.limits,
          list: sessions.sessions.map((entry) => ({
            id: entry.id,
            mode: entry.mode,
            state: entry.state,
            open: entry.open,
            proxyId: entry.proxyId,
            url: entry.url
          }))
        },
        proxy: {
          selected: proxy.selected,
          total: proxy.proxies.length,
          enabled: proxy.proxies.filter((entry) => entry.enabled === true).length
        },
        // The AGENCY application's state; how many profiles EXIST; and how many of them really hold a mailbox (a
        // `profile_gmail` row). Creating a profile does not connect one, and a payload's AUTH needs the mailbox for
        // the consent link — so `connected` is the number a surface shows.
        // never a specific address: `/api/status` is not a mailbox surface.
        gmail: { configured: agency.configured === true, profiles: app.profiles.list().profiles.length, connected: app.gmail.connectedProfiles().length }
      });
    } catch (error) {
      next(error);
    }
  });

  // ---- authentication ---------------------------------------------------------
  // The access key enters here and NOWHERE else: it is handed to the controller, which returns only
  // the account record, and no response (and no log line) ever carries the key back.
  server.get('/api/auth', async (req, res, next) => {
    try {
      // `savedKey` is a BOOLEAN plus a timestamp, never the key: it lets the login screen tell "nothing
      // saved" (show Login) from "saved but unconfirmed" (validate, or retry when offline).
      res.json({ ok: true, account: await app.auth.status(), savedKey: app.auth.savedKey() });
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/auth/session', async (req, res, next) => {
    try {
      const key = req.body?.key;
      if (typeof key !== 'string' || !key.trim()) {
        throw LocalError.badRequest('invalid_payload', 'an access key is required');
      }
      try {
        const account = await app.auth.register({ key });
        return res.json({ ok: true, account });
      } catch (error) {
        if (error?.code === 'invalid_payload') {
          throw LocalError.badRequest('invalid_payload', error.message);
        }
        throw error;
      }
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/auth/refresh', async (req, res, next) => {
    try {
      res.json({ ok: true, account: await app.auth.refresh() });
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/auth/logout', async (req, res, next) => {
    try {
      const account = await app.auth.signOut();
      app.updates.stop();
      app.sessions.stopRuns({ reason: 'signed_out' });
      res.json({ ok: true, account });
    } catch (error) {
      next(error);
    }
  });

  // ---- local configuration ----------------------------------------------------
  server.get('/api/config', (req, res, next) => {
    try {
      res.json({ ok: true, config: app.settings.read(), mainServer: app.mainServer() });
    } catch (error) {
      next(error);
    }
  });

  server.patch('/api/config', (req, res, next) => {
    try {
      if (!isPlainObject(req.body)) throw LocalError.badRequest('invalid_payload', 'a settings object is required');
      const config = app.settings.update(req.body);
      res.json({ ok: true, config, mainServer: app.mainServer() });
    } catch (error) {
      if (error?.code === 'invalid_main_url' || /^(unsupported setting|browser\.|execution\.|proxy\.|selectedProxy|a settings update)/.test(String(error?.message ?? ''))) {
        return next(LocalError.badRequest('invalid_payload', error.message));
      }
      next(error);
    }
  });

  // ---- payload metadata -------------------------------------------------------
  /**
   * THE PAYLOAD AS A SURFACE MAY SEE IT.
   *
   * The payload is a restricted built-in component: this route answers its OPERATIONAL state (installed, active
   * version, ready, verified, an announced update, the stage of a running one, a safe error) and nothing else.
   * There is no inventory, no script name, no hash, no signing key and no manifest in the document — the store's
   * per-version rows exist for the runtime, not for a browser — and no route on this server serves payload
   * content of any kind.
   */
  server.get('/api/payloads', (req, res, next) => {
    try {
      res.json({ ok: true, payload: app.payloads.publicStatus() });
    } catch (error) {
      next(error);
    }
  });

  /**
   * ASKS THE COMPONENT TO CHECK FOR AN UPDATE — the page's one action.
   *
   * The work is the pipeline's own (fetch, verify, commit, activate, retain); this route only reports how it
   * ended. `result` is reduced to what a surface may read: whether it worked, the version now active, whether
   * anything changed, and a machine code + safe sentence on failure. The internal result still carries the
   * verifying key, and it stays inside this process.
   */
  server.post('/api/payloads/refresh', async (req, res, next) => {
    try {
      const result = await app.payloads.refresh({ reason: 'request' });
      res.json({
        ok: result.ok === true,
        result: {
          ok: result.ok === true,
          version: result.ok === true ? result.version ?? null : null,
          unchanged: result.unchanged === true,
          error: result.ok === true ? null : result.error ?? 'payload_refresh_failed'
        },
        payload: app.payloads.publicStatus()
      });
    } catch (error) {
      next(error);
    }
  });

  // ---- notifications ----------------------------------------------------------
  // THE LOCAL INBOX: standard user notifications the main server sent over the existing
  // update socket. Kept for 24 hours, deduplicated by id, newest first. The PAGE never sends
  // a notification back; it may mark the inbox read, remove one entry, or clear the inbox.
  // Nothing here touches the extension contract.
  server.get('/api/notifications', (req, res, next) => {
    try {
      const limit = Number(req.query?.limit);
      const options = Number.isInteger(limit) && limit > 0 ? { limit } : {};
      res.json({
        ok: true,
        ttlMs: app.notifications.ttlMs,
        unread: app.notifications.unread(options),
        notifications: app.notifications.list(options)
      });
    } catch (error) {
      next(error);
    }
  });

  /** The sidebar's unread count, on its own so a badge read is one tiny query. */
  server.get('/api/notifications/unread', (req, res, next) => {
    try {
      res.json({ ok: true, unread: app.notifications.unread() });
    } catch (error) {
      next(error);
    }
  });

  /** The Notifications page displayed the inbox: every current entry is now read. */
  server.post('/api/notifications/read', (req, res, next) => {
    try {
      res.json(app.notifications.markAllRead());
    } catch (error) {
      next(error);
    }
  });

  /** Remove one notification permanently. A missing id is reported, never silently accepted. */
  server.delete('/api/notifications/:id', (req, res, next) => {
    try {
      const removed = app.notifications.remove(req.params.id);
      if (removed.removed !== true) {
        throw LocalError.notFound('notification_not_found', 'no such notification');
      }
      res.json(removed);
    } catch (error) {
      next(error);
    }
  });

  /** Clear the whole inbox. */
  server.delete('/api/notifications', (req, res, next) => {
    try {
      res.json(app.notifications.clear());
    } catch (error) {
      next(error);
    }
  });

  /**
   * THE NOTIFICATIONS STREAM — how the open panel is TOLD about a first-save notification
   * instead of polling for it.
   *
   * One Server-Sent-Events stream per open panel forwards `notification.received` with the
   * STORED record (it carries `receivedAt`/`expiresAt`) and the new unread total. The page
   * inserts exactly one card; the global notification center plays the sound. The initial
   * `GET /api/notifications` remains the silent read that restores the persisted inbox. A
   * duplicate id is never published here.
   */
  server.get('/api/notifications/stream', (req, res, next) => {
    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders?.();
      res.write('retry: 2000\n\n');
      res.write('event: ready\ndata: {}\n\n');

      const unsubscribe = app.notifications.subscribe((event) => {
        try {
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        } catch {
          // A write on a closed stream ends the subscription below, via the close handler.
        }
      });

      res.on('close', () => unsubscribe());
      return undefined;
    } catch (error) {
      return next(error);
    }
  });

  // ---- telegram ---------------------------------------------------------------
  /**
   * THE TELEGRAM CHANNEL — the local server's ADDITIONAL notification destination.
   *
   * These routes configure it and read its diagnostics; none of them sends anything except the Test
   * action, and no response ever carries the bot token (the controller's public document holds a
   * masked hint and nothing else). Alerts themselves are not triggered from here: they follow the
   * events this process receives from the payload it is running.
   *
   * Every refusal is answered with `ok: false` and a code the page can show (`chat_id_invalid`,
   * `telegram_authentication`, …), so a validation failure is a result the user reads rather than a
   * generic HTTP error.
   */
  server.get('/api/telegram', (req, res, next) => {
    try {
      res.json({ ok: true, telegram: app.telegram.status() });
    } catch (error) {
      next(error);
    }
  });

  /** Save or update the bot token / chat id. A blank token preserves the stored one. */
  server.post('/api/telegram', (req, res, next) => {
    try {
      res.json(app.telegram.save(req.body ?? {}));
    } catch (error) {
      next(error);
    }
  });

  /** Save the bot token, and link the chat that has pressed Start (no numeric id is ever asked for). */
  server.post('/api/telegram/chat', async (req, res, next) => {
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const chosen = body.chatId === undefined || body.chatId === null ? {} : { chatId: String(body.chatId) };
      res.json(await app.telegram.discoverChat(chosen));
    } catch (error) {
      next(error);
    }
  });

  /** Enable or disable Telegram delivery. Enabling requires a usable configuration. */
  server.patch('/api/telegram', (req, res, next) => {
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      res.json(app.telegram.setEnabled(body.enabled));
    } catch (error) {
      next(error);
    }
  });

  /** Save the selected event types. An unknown type of the ACTIVE manifest is refused. */
  server.put('/api/telegram/events', (req, res, next) => {
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      res.json(app.telegram.selectEvents(body.events));
    } catch (error) {
      next(error);
    }
  });

  /** Send one real test message and report what Telegram actually said. */
  server.post('/api/telegram/test', async (req, res, next) => {
    try {
      res.json(await app.telegram.test());
    } catch (error) {
      next(error);
    }
  });

  /** The delivery ledger, newest first — a diagnostic list, never the message text. */
  server.get('/api/telegram/deliveries', (req, res, next) => {
    try {
      const limit = Number(req.query?.limit);
      const options = Number.isInteger(limit) && limit > 0 ? { limit } : {};
      res.json({ ok: true, deliveries: app.telegram.deliveries(options) });
    } catch (error) {
      next(error);
    }
  });

  /**
   * WHY AN ALERT WAS, OR WAS NOT, SENT — the decision trail for events this local server received.
   *
   * A delivery failure is already visible in the ledger above; this answers the other half of the question, which is
   * usually "nothing arrived": the event was rejected because it came from the remote server, was not declared by
   * the active payload, was not selected, Telegram was disabled, or the configuration was missing. Nothing sensitive
   * is in it: a type, a session id, a decision code and a time.
   */
  server.get('/api/telegram/diagnostics', (req, res, next) => {
    try {
      const limit = Number(req.query?.limit);
      const options = Number.isInteger(limit) && limit > 0 ? { limit } : {};
      res.json({
        ok: true,
        diagnostics: app.telegram.diagnostics(options),
        deliveries: app.telegram.deliveries({ limit: 20 })
      });
    } catch (error) {
      next(error);
    }
  });

  /**
   * THE GUIDED SETUP ROUTES — first-time onboarding, kept apart from delivery configuration.
   *
   * Every answer carries the PUBLIC onboarding document (never a token): the page can repaint the
   * whole wizard from any response, which is what makes a refresh or a failed step resumable. A
   * refusal is `ok: false` with a code and a sentence; the progress already made is preserved.
   */
  server.get('/api/telegram/onboarding', (req, res, next) => {
    try {
      res.json({
        ok: true,
        onboarding: app.telegramOnboarding.status(),
        telegram: app.telegram.status()
      });
    } catch (error) {
      next(error);
    }
  });

  /** Starts or resumes setup, generating `ify_########_bot` unless one already exists. */
  server.post('/api/telegram/onboarding/start', (req, res, next) => {
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      res.json(app.telegramOnboarding.start({ regenerate: body.regenerate === true }));
    } catch (error) {
      next(error);
    }
  });

  /** Persists which wizard screen is open, so a refresh resumes exactly there. */
  server.post('/api/telegram/onboarding/step', (req, res, next) => {
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      res.json(app.telegramOnboarding.advance(body.screen));
    } catch (error) {
      next(error);
    }
  });

  /** Validates the BotFather token with `getMe`, then seals it. The token is never answered back. */
  server.post('/api/telegram/onboarding/token', async (req, res, next) => {
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      res.json(await app.telegramOnboarding.connect(body.token));
    } catch (error) {
      next(error);
    }
  });

  /** Applies one branding operation (`name`, `description`, `shortDescription`, `photo`, `verify`) or all. */
  server.post('/api/telegram/onboarding/brand', async (req, res, next) => {
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const step = typeof body.step === 'string' && body.step ? body.step : 'all';
      res.json(await app.telegramOnboarding.brand(step, { force: body.force === true }));
    } catch (error) {
      next(error);
    }
  });

  /** One long-poll slice of "waiting for the user to press Start"; repeated only while the step is open. */
  server.post('/api/telegram/onboarding/wait', async (req, res, next) => {
    try {
      const body = isPlainObject(req.body) ? req.body : {};
      const timeout = Number(body.timeout);
      res.json(
        await app.telegramOnboarding.waitForStart(Number.isFinite(timeout) ? { timeout } : {})
      );
    } catch (error) {
      next(error);
    }
  });

  /** Sends the final connection message; only Telegram's confirmation completes setup. */
  server.post('/api/telegram/onboarding/test', async (req, res, next) => {
    try {
      res.json(await app.telegramOnboarding.completeTest());
    } catch (error) {
      next(error);
    }
  });

  /** Re-reads the bot identity from Telegram, without asking for the token again. */
  server.post('/api/telegram/bot/refresh', async (req, res, next) => {
    try {
      res.json(await app.telegramOnboarding.refreshBot());
    } catch (error) {
      next(error);
    }
  });

  /** Forgets the bot and the chat; delivery is disabled and the event selection is kept. */
  server.post('/api/telegram/disconnect', (req, res, next) => {
    try {
      res.json(app.telegramOnboarding.disconnect());
    } catch (error) {
      next(error);
    }
  });

  // ---- proxies ----------------------------------------------------------------
  // Every proxy operation is LOCAL. Nothing here reaches the main server, and a password is never
  // returned: `hasPassword` is all a caller learns.
  server.get('/api/proxies', (req, res, next) => {
    try {
      res.json(app.proxy.list());
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/proxies', async (req, res, next) => {
    try {
      res.json(await proxyCall(() => app.proxy.add(req.body ?? {})));
    } catch (error) {
      next(error);
    }
  });

  server.patch('/api/proxies/:id', async (req, res, next) => {
    try {
      res.json(await proxyCall(() => app.proxy.update(req.params.id, req.body ?? {})));
    } catch (error) {
      next(error);
    }
  });

  server.delete('/api/proxies/:id', async (req, res, next) => {
    try {
      res.json(await proxyCall(() => app.proxy.remove(req.params.id)));
    } catch (error) {
      next(error);
    }
  });

  /**
   * REMOVES EVERY STORED PROXY — the page's `Remove all`.
   *
   * `DELETE /api/proxies` (no id) is the collection itself, which is what "remove all" means. The answer states how many
   * rows went and how many reservations were released with them; a run in flight refuses it with `session_active`
   * (409) and says how many proxies are in use, because deleting the egress under a payload is the one thing this must
   * never do.
   */
  server.delete('/api/proxies', async (req, res, next) => {
    try {
      res.json(await proxyCall(() => app.proxy.removeAll()));
    } catch (error) {
      next(error);
    }
  });

  /**
   * THE DEFAULT SELECTION IS NO LONGER A PAGE ACTION.
   *
   * There is no `/api/proxies/:id/select`, no `/select-none` and no `/rotate`: the Proxies page no longer offers "Use as
   * default", "Clear default" or "Rotate default", so the endpoints that existed only for those three buttons are gone
   * with them. The SETTING itself still exists and is still honoured by `requirement()` and `connection()` — a session
   * that does not choose its own egress uses it — and it is set through the settings API (`selectedProxy`), which is
   * where every other stored preference is written. A session's OWN proxy is `/api/sessions/:id/proxy`, which is
   * untouched, and a payload's rotation is `actions / proxy / rotation`, which is the proxy component's decision.
   */

  // TEST PROXY IS GONE. There is no `/api/proxies/:id/test` and no `/api/proxies/test-all`: a proxy is
  // used, not probed, and a hidden alternate path would be the same feature under another name.

  /**
   * THE PASTED LIST, VALIDATED WITHOUT WRITING.
   *
   * The page sends what the operator pasted, one proxy per line, AND the FORMAT it is written in (`format`, one of
   * `PROXY_INPUT_FORMATS`). The server reads every line in exactly that format — it never guesses from the text — and
   * answers what the replacement WOULD do plus every line it cannot use, by number and reason, never by credential.
   * Nothing is written, so the confirmation that follows is about a list that is already known to be usable.
   */
  server.post('/api/proxies/replace/preview', (req, res, next) => {
    try {
      const text = req.body?.text;
      if (typeof text !== 'string') throw LocalError.badRequest('invalid_payload', 'the pasted text is required');
      const format = req.body?.format === undefined ? undefined : String(req.body.format);
      res.json(app.proxy.replacePreview(text, format));
    } catch (error) {
      next(error);
    }
  });

  /**
   * REPLACES THE WHOLE POOL from the pasted list, read in the selected format.
   *
   * One transaction: the stored proxies are deleted and the list is stored in its order. Nothing is merged, and a list
   * with one unusable line writes NOTHING (the controller refuses it whole).
   */
  server.post('/api/proxies/replace', async (req, res, next) => {
    try {
      const text = req.body?.text;
      if (typeof text !== 'string') throw LocalError.badRequest('invalid_payload', 'the pasted text is required');
      const format = req.body?.format === undefined ? undefined : String(req.body.format);
      res.json(await proxyCall(() => app.proxy.replaceFromText(text, format)));
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/proxies/import/preview', (req, res, next) => {
    try {
      const text = req.body?.text;
      if (typeof text !== 'string') throw LocalError.badRequest('invalid_payload', 'the file text is required');
      res.json(app.proxy.importPreview(text));
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/proxies/import', async (req, res, next) => {
    try {
      const text = req.body?.text;
      if (typeof text !== 'string') throw LocalError.badRequest('invalid_payload', 'the file text is required');
      res.json(await proxyCall(() => app.proxy.importApply(text)));
    } catch (error) {
      next(error);
    }
  });

  /**
   * THE TXT EXPORT — one proxy per line, through the same formatter an import reads.
   *
   * The file carries the credentials, because moving a pool between machines is what an export is for;
   * `withPassword` says how many lines have one, and the surface says so before offering the file.
   */
  server.get('/api/proxies/export', (req, res, next) => {
    try {
      const exported = app.proxy.exportText();
      res.json({
        ok: true,
        filename: exported.filename,
        text: exported.text,
        count: exported.count,
        withPassword: exported.withPassword
      });
    } catch (error) {
      next(error);
    }
  });

  // ---- variables (the manifest's declared client data) ------------------------
  // `?session=SESSION-…` reads the form AS THAT SESSION SEES IT: the profile root overlaid by the
  // session's own overrides. Without it, the profile root alone — exactly what the extension holds.
  /**
   * The data controller a variables request is about.
   *
   * Without `?session=` it is the installation root. With one, it is the LOCAL profile that session runs
   * as — the SAME resolver the payload lane uses (`app.dataScope`), so the panel and a payload can never
   * disagree about whose values they are looking at. A session whose profile is gone is refused with a
   * code rather than quietly answered from the root.
   */
  const variablesScope = (sessionId) => {
    const scope = sessionId ? app.dataScope.forSession(sessionId) : app.dataScope.forLocalProfile(null);
    return scope.ok === true ? scope : { ...scope, ok: false };
  };

  const scopeSummary = (scope) => ({ source: scope.source ?? null, localProfileId: scope.localProfileId ?? null });

  server.get('/api/variables', (req, res, next) => {
    try {
      const sessionId = typeof req.query.session === 'string' && req.query.session ? req.query.session : null;
      const scope = variablesScope(sessionId);
      if (scope.ok !== true) return res.status(409).json({ ok: false, ...scope });

      const variables = sessionId ? scope.controller.sessionSnapshot(sessionId) : scope.controller.snapshot();
      res.json({ ok: variables.ok !== false, variables, profile: scopeSummary(scope) });
    } catch (error) {
      next(error);
    }
  });

  server.put('/api/variables', async (req, res, next) => {
    try {
      const path = req.body?.path;
      if (typeof path !== 'string' || !path.trim()) {
        throw LocalError.badRequest('invalid_payload', 'a declared variable path is required');
      }
      if (!Object.prototype.hasOwnProperty.call(req.body ?? {}, 'value')) {
        throw LocalError.badRequest('invalid_payload', 'a value is required');
      }

      const sessionId = typeof req.body?.session === 'string' && req.body.session ? req.body.session : null;
      const scope = variablesScope(sessionId);
      if (scope.ok !== true) return res.status(409).json({ ok: false, ...scope });

      const result = sessionId
        ? await scope.controller.setSession({ sessionId, path, value: req.body.value })
        : await scope.controller.set({ path, value: req.body.value });

      if (result.ok !== true) {
        return res
          .status(result.error === 'data_invalid' || result.error === 'invalid_manifest_path' ? 400 : 409)
          .json(result);
      }
      res.json({
        ok: true,
        result,
        profile: scopeSummary(scope),
        variables: sessionId ? scope.controller.sessionSnapshot(sessionId) : scope.controller.snapshot()
      });
    } catch (error) {
      next(error);
    }
  });

  server.delete('/api/variables', async (req, res, next) => {
    try {
      const path = typeof req.query.path === 'string' ? req.query.path : req.body?.path;
      if (typeof path !== 'string' || !path.trim()) {
        throw LocalError.badRequest('invalid_payload', 'a declared variable path is required');
      }

      const sessionId =
        (typeof req.query.session === 'string' && req.query.session) ||
        (typeof req.body?.session === 'string' && req.body.session) ||
        null;
      const scope = variablesScope(sessionId);
      if (scope.ok !== true) return res.status(409).json({ ok: false, ...scope });

      const result = sessionId
        ? await scope.controller.removeSession({ sessionId, path })
        : await scope.controller.remove({ path });

      if (result.ok !== true) {
        return res
          .status(result.error === 'data_invalid' || result.error === 'invalid_manifest_path' ? 400 : 409)
          .json(result);
      }
      res.json({
        ok: true,
        result,
        profile: scopeSummary(scope),
        variables: sessionId ? scope.controller.sessionSnapshot(sessionId) : scope.controller.snapshot()
      });
    } catch (error) {
      next(error);
    }
  });

  // ---- automation sessions ----------------------------------------------------
  // A session is created explicitly, started explicitly and stopped explicitly. Several may exist at
  // once; each has its own context, proxy, mode and variables, and none of them is "the" session.
  server.post('/api/sessions', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const created = app.sessions.create({
        mode: typeof body.mode === 'string' ? body.mode : null,
        proxyId: Object.prototype.hasOwnProperty.call(body, 'proxyId') ? body.proxyId : undefined,
        label: typeof body.label === 'string' ? body.label : '',
        payloadId: typeof body.payloadId === 'string' ? body.payloadId : null,
        profileId: typeof body.profileId === 'string' ? body.profileId : null,
        // The LOCAL profile (a `profiles` row) whose values this session reads — a different id from
        // the contract profile above. Omitted or null keeps the installation root.
        localProfileId: typeof body.localProfileId === 'string' && body.localProfileId ? body.localProfileId : null,
        /**
         * THE GROUP A SESSION JOINS, so a team can be built one member at a time.
         *
         * `from-profile` creates N children of ONE profile, and a profile is one account: N children then read the
         * SAME account credentials, and a portal that keeps one live session per account logs them out of each other
         * mid-run (measured: `401 Your session has expired` 17 s after a successful login). Joining an existing group
         * is what lets each member carry its OWN profile — the `#create` path already refuses a group id that names
         * nothing, so a session can never claim a parent that is not there.
         */
        groupId: typeof body.groupId === 'string' && body.groupId ? body.groupId : null
      });
      if (created.ok !== true) return res.status(409).json(created);

      // A session may be started in the same call — what a surface with one button does.
      if (body.start === true) {
        const started = await app.sessions.start(created.session.id, {
          url: typeof body.url === 'string' && body.url.trim() ? body.url.trim() : null
        });
        const ok = started.ok === true || started.started === true;
        return res.status(ok ? 200 : 409).json({ ok, result: started, session: app.sessions.get(created.session.id)?.status() ?? null });
      }

      return res.status(201).json({ ok: true, ...created, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  /**
   * CREATES ONE SESSION PER EXTENSION A PROFILE HOLDS (N assignments -> N sessions).
   *
   * The dialog sends a label, a profile and one "Include proxy" flag; HOW MANY sessions is decided by
   * the profile's own extensions (`profile_extensions`), and the proxy component supplies one distinct
   * available proxy per session when asked. Everything else — ids, persistence, observers, SSE events,
   * lifecycle and cleanup — is the EXISTING creation path called once per extension, with a rollback
   * if any of them fails.
   *
   * `POST /api/sessions` (one session, explicit ids) is unchanged for existing consumers; this is an
   * addition, not a replacement.
   */
  server.post('/api/sessions/from-profile', async (req, res, next) => {
    try {
      const body = req.body ?? {};
      const created = await app.sessions.createFromProfile({
        label: typeof body.label === 'string' ? body.label : '',
        localProfileId: typeof body.localProfileId === 'string' && body.localProfileId ? body.localProfileId : null,
        // PROXIES ARE INCLUDED UNLESS THE CALLER SAYS OTHERWISE: a batch is meant to run unattended, each child
        // through its own egress. `false` is honoured exactly, and an omitted flag means the default (included) —
        // which is what the panel's own dialog sends too, so the two can never disagree.
        includeProxy: Object.prototype.hasOwnProperty.call(body, 'includeProxy')
          ? body.includeProxy === true
          : DEFAULT_INCLUDE_PROXY,
        // BROWSER VISIBILITY: `headful` (a visible window) or `headless` (a background browser). Omitted means
        // `headless`, the same default the panel's dialog shows.
        mode: typeof body.mode === 'string' && body.mode ? body.mode : DEFAULT_MODE,
        // HOW MANY SESSIONS this one operation creates. Omitted keeps the single-session behaviour every
        // existing caller has; any safe positive whole number is accepted — the server has NO ceiling — and
        // more than one produces ONE parent container with that many children, each with its own browser
        // profile and (when proxies are included) its own reserved proxy.
        count: body.count === undefined || body.count === null ? 1 : Number(body.count),
        // AN EXPLICIT PROXY, or `null` for none. Omitted means "decide from `includeProxy`", which is what
        // the older callers send.
        proxyId: Object.prototype.hasOwnProperty.call(body, 'proxyId')
          ? typeof body.proxyId === 'string' && body.proxyId
            ? body.proxyId
            : null
          : undefined
      });
      if (created.ok !== true) return res.status(409).json(created);
      return res.status(201).json({ ok: true, ...created, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  // ---- the parent containers ---------------------------------------------------
  //
  // A parent is a MANAGEMENT row over a batch of sessions created together. It owns no browser, no proxy
  // and no run, and it is never addressed as a session: the routes below act on the children the SERVER
  // resolves from the stored relationship, so a client cannot name (or reach) a child of another parent.
  server.get('/api/session-groups', (req, res, next) => {
    try {
      res.json({ ok: true, groups: app.sessions.groups() });
    } catch (error) {
      next(error);
    }
  });

  server.get('/api/session-groups/:id', (req, res, next) => {
    try {
      const group = app.sessions.group(req.params.id);
      if (!group) throw LocalError.notFound('unknown_group', 'that session group does not exist');
      res.json({ ok: true, group });
    } catch (error) {
      next(error);
    }
  });

  /**
   * STARTS EVERY ELIGIBLE CHILD of one parent.
   *
   * THE REQUEST DOES NOT WAIT FOR THE BROWSERS. It answers `202 Accepted` with the group as it is right now, and
   * the manager issues the starts CONCURRENTLY; each child's outcome arrives on the existing stream
   * (`session.group.result`, plus its own `session.state` frames). So the panel shows "Starting…" immediately
   * instead of holding a request open for N browser launches.
   */
  server.post('/api/session-groups/:id/start', async (req, res, next) => {
    try {
      const result = await app.sessions.startGroup(req.params.id, { wait: false });
      if (result.ok !== true && result.error) {
        return res.status(result.error === 'unknown_group' ? 404 : 409).json(result);
      }
      return res.status(202).json({ ok: true, result, group: result.group, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  /** STOPS EVERY RUNNING CHILD of one parent — same shape: accepted now, results on the stream. */
  server.post('/api/session-groups/:id/stop', async (req, res, next) => {
    try {
      const result = await app.sessions.stopGroup(req.params.id, { wait: false });
      if (result.ok !== true && result.error) {
        return res.status(result.error === 'unknown_group' ? 404 : 409).json(result);
      }
      return res.status(202).json({ ok: true, result, group: result.group, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  /**
   * SHOWS THE COMPLETED CHILD'S BROWSER IN A WINDOW — the parent card's `Open`.
   *
   * THE REQUEST NAMES THE PARENT AND NOTHING ELSE: which child is shown is decided by the manager from this parent's
   * own children (explicit successful completion only, persisted winner first), so no child id — of this group or any
   * other — can be asked for. It WAITS for the handoff, because the answer is only useful when the window really
   * exists: the controller closes the headless browser, relaunches the same profile headful, and reports the result.
   *
   * The child's state, progress, proxy and completion record are untouched; the refusal codes are the structured ones
   * (`no_completed_session`, `winner_not_completed`, `session_not_open`, `session_not_loaded`, `group_busy`, …).
   */
  server.post('/api/session-groups/:id/open', async (req, res, next) => {
    try {
      const result = await app.sessions.openWinner(req.params.id);
      if (result.ok !== true) {
        return res.status(result.error === 'unknown_group' ? 404 : 409).json(result);
      }
      return res.json({ ok: true, result, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  /**
   * THE MEMBER SESSION THAT COMPLETED THE APPLICATION STEP — read, and opened.
   *
   * WHAT THIS ANSWERS, AND WHY IT IS NOT `open`. `Open` shows a COMPLETED child's browser and resolves the child from
   * completion history. This answers the different question the main card asks: WHICH member session actually
   * created the authenticated account's appointment, through which egress, and when. That reference is kept per
   * account, is written the moment the booking was confirmed, and outlives the main session's final target — so the
   * operator can open that exact session (never "the last active one") after the group is over or the process
   * restarted.
   *
   * `GET` answers the reference(s) without touching anything. `POST .../open` additionally shows that member's
   * browser when this process holds it and its workflow finished (the same controlled handoff `Open` performs), and
   * otherwise answers the reference with `revealed: false` — the panel opens that member's card instead. A named
   * session that is not one of the successes is refused, never resolved to another.
   */
  server.get('/api/session-groups/:id/successful-session', (req, res, next) => {
    try {
      const group = app.sessions.group(req.params.id);
      if (!group) {
        return res.status(404).json({ ok: false, error: 'unknown_group', message: 'that session group does not exist' });
      }
      const success = group.success ?? { current: null, byProfile: [], sessionId: null };
      return res.json({ ok: true, groupId: group.id, success, session: success.current ?? null });
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/session-groups/:id/successful-session/open', async (req, res, next) => {
    try {
      const wanted = typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() : null;
      const result = await app.sessions.openSuccessful(req.params.id, { sessionId: wanted });
      if (result.ok !== true) {
        const status = result.error === 'unknown_group' ? 404 : 409;
        return res.status(status).json(result);
      }
      return res.json({ ok: true, result, group: result.group ?? null, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  /**
   * RESUMES ONE STEP THE MAIN SESSION'S TEAM IS WAITING ON A PERSON FOR.
   *
   * `Action required` is the one state automatic recovery must not touch: the step is holding its place in the
   * workflow, and only the operator can say the human part is done. The request names the parent and the step, the
   * manager resumes that SAME step (its history kept) and immediately runs one scheduling pass, and the answer is
   * the team as it now is — so the card that showed the step can be re-read from it.
   */
  server.post('/api/session-groups/:id/steps/:step/resume', async (req, res, next) => {
    try {
      const result = await app.sessions.resumeStep(req.params.id, req.params.step);
      if (result.ok !== true) {
        const status = result.error === 'team_unknown' || result.error === 'unknown_step' ? 404 : 409;
        return res.status(status).json(result);
      }
      return res.json({ ok: true, ...result, group: app.sessions.group(req.params.id) });
    } catch (error) {
      next(error);
    }
  });

  /**
   * DELETES THE PARENT AND ALL ITS CHILDREN.
   *
   * This one DOES wait, because it is the operation that must report what it actually managed to delete: the
   * stops are settled, the children are removed, and the parent only goes when nothing of it is left. A partial
   * failure is a 409 naming what is still there — never a silent success.
   */
  server.delete('/api/session-groups/:id', async (req, res, next) => {
    try {
      const result = await app.sessions.deleteGroup(req.params.id);
      if (result.ok !== true) {
        return res.status(result.error === 'unknown_group' ? 404 : 409).json(result);
      }
      return res.json({ ok: true, result, group: null, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  server.get('/api/sessions', (req, res, next) => {
    try {
      res.json({ ok: true, ...app.sessions.status(), history: app.sessions.history() });
    } catch (error) {
      next(error);
    }
  });

  /**
   * THE SESSIONS STREAM — how a surface is TOLD about a change instead of asking.
   *
   * One Server-Sent-Events stream per open panel carries the observer's events; the page patches the
   * one card an event names. There is no polling anywhere in this path: `session.created`,
   * `session.updated`, `session.state`, `session.removed`, `session.progress`, `proxy.changed` and
   * `extension.changed` are forwarded as they happen, each with the session id it belongs to.
   *
   * The initial collection is still `GET /api/sessions` — read ONCE when the page opens.
   */
  server.get('/api/sessions/stream', (req, res, next) => {
    try {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders?.();
      // `retry` lets the browser reconnect on its own; no timer is used on either side.
      res.write('retry: 2000\n\n');
      res.write('event: ready\ndata: {}\n\n');

      const unsubscribe = app.sessions.subscribe((event) => {
        try {
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        } catch {
          // A write on a closed stream ends the subscription below, via the close handler.
        }
      });

      // The RESPONSE's close is what ends a stream (a request's `close` fires immediately on a GET).
      res.on('close', () => unsubscribe());
      return undefined;
    } catch (error) {
      return next(error);
    }
  });

  server.get('/api/sessions/status', (req, res, next) => {
    try {
      res.json({
        ok: true,
        sessions: app.sessions.status(),
        storage: { payloads: app.store.root },
        data: { problems: app.data.problems(), events: app.events.problems() },
        gmail: app.gmail.status()
      });
    } catch (error) {
      next(error);
    }
  });

  server.get('/api/sessions/:id', (req, res, next) => {
    try {
      const session = app.sessions.get(req.params.id);
      if (!session) throw LocalError.notFound('unknown_session', 'that session does not exist');
      res.json({ ok: true, session: session.status() });
    } catch (error) {
      next(error);
    }
  });

  /**
   * ONE SESSION'S EGRESS ROW, for the operator's clipboard: `host:port:user:pass`.
   *
   * THE ONE ROUTE THAT CARRIES A PROXY PASSWORD, and it is deliberately narrow: the id is the route's own,
   * the answer is about THAT session, and it is `no-store` so no cache, history or revalidation keeps a
   * copy. Every snapshot on this server (`session.status()`, `/api/proxies`, the stream) still says nothing
   * about a credential — a card shows a label and an address, and asks for this only when the operator
   * clicks Copy. Nothing here is logged.
   */
  server.get('/api/sessions/:id/proxy', (req, res, next) => {
    try {
      const row = app.sessions.proxyRow(req.params.id);
      if (row.ok !== true) {
        return res.status(row.error === 'unknown_session' ? 404 : 409).json(row);
      }
      res.set('Cache-Control', 'no-store');
      res.json(row);
    } catch (error) {
      next(error);
    }
  });

  /**
   * THE PROXY THAT CREATED THIS ACCOUNT'S APPOINTMENT — the exact string the payload used.
   *
   * THE SECOND (and last) ROUTE THAT CARRIES A PROXY PASSWORD, with the same narrow contract as the egress row
   * above: the id is the route's own, the answer is about THAT session's own successful booking, it is `no-store`,
   * and nothing here is logged. The value is the one the local server resolved when the payload reported the
   * booking — so it stays answerable after the proxy record is edited or removed — and it is what the card's Copy
   * control puts on the clipboard. Every snapshot, list and stream frame keeps showing the MASKED form.
   *
   * A session with no successful appointment proxy is a 409 naming the fact (`no_appointment_proxy`), never an
   * invented line.
   */
  server.get('/api/sessions/:id/appointment-proxy', (req, res, next) => {
    try {
      const row = app.sessions.appointmentProxyRow(req.params.id);
      if (row.ok !== true) {
        return res.status(row.error === 'unknown_session' ? 404 : 409).json(row);
      }
      res.set('Cache-Control', 'no-store');
      res.json(row);
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/sessions/:id/start', async (req, res, next) => {
    try {
      const url = typeof req.body?.url === 'string' && req.body.url.trim() ? req.body.url.trim() : null;
      const result = await app.sessions.start(req.params.id, { url });
      const ok = result.ok === true || result.started === true;
      return res.status(ok ? 200 : 409).json({ ok, result, session: app.sessions.get(req.params.id)?.status() ?? null });
    } catch (error) {
      next(error);
    }
  });

  /**
   * STOPS ONE SESSION — and a stop always wins, even over a start that is still in flight.
   *
   * `force` is what the panel sends, because the operator pressing Stop on a session that is still starting
   * means "cancel it": the launch is cancelled, the browser that launch opened (if it got that far) is closed,
   * and the session settles at STOP. It defaults to `true` for a request that says nothing, since a stop the
   * operator asked for is never the one that should queue.
   */
  server.post('/api/sessions/:id/stop', async (req, res, next) => {
    try {
      const force = req.body?.force !== false;
      const stopped = await app.sessions.stop(req.params.id, { reason: 'stopped', force });
      if (stopped.ok !== true) return res.status(404).json(stopped);
      res.json({ ok: true, ...stopped, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  server.delete('/api/sessions/:id', async (req, res, next) => {
    try {
      const removed = await app.sessions.remove(req.params.id);
      // A cleanup that could not finish (a browser still holding its directory) is a 409, not a 404 and
      // never a silent success: the caller can retry, and the record still knows what to remove.
      if (removed.ok !== true) {
        return res.status(removed.error === 'unknown_session' ? 404 : 409).json(removed);
      }
      res.json({ ok: true, ...removed, status: app.sessions.status() });
    } catch (error) {
      next(error);
    }
  });

  server.patch('/api/sessions/:id', async (req, res, next) => {
    try {
      const body = req.body ?? {};

      // The ONLY session setting a surface may change is its proxy. There is no data policy any more:
      // a session is kept until it is explicitly deleted, so `retention` is refused by name rather than
      // accepted and ignored.
      if (Object.prototype.hasOwnProperty.call(body, 'retention')) {
        throw LocalError.badRequest(
          'invalid_payload',
          'retention no longer exists: a session is kept until it is deleted'
        );
      }
      if (!Object.prototype.hasOwnProperty.call(body, 'proxyId')) {
        throw LocalError.badRequest('invalid_payload', 'a proxyId is required');
      }
      const selected = app.sessions.selectProxy(req.params.id, body.proxyId);
      if (selected.ok !== true) return res.status(409).json(selected);
      res.json({ ok: true, ...selected, session: app.sessions.get(req.params.id)?.status() ?? null });
    } catch (error) {
      next(error);
    }
  });


  // ---- the payload's own buttons (dynamic session actions) ---------------------
  //
  // A card can show buttons the PAYLOAD asked for. This route is the click: it carries an id and nothing
  // else — no code, no selector, no session — and the trigger goes through the SAME `actions` event the
  // payload uses, so the same declaration, handler and refusals apply. The session id is the route's own,
  // and the action must already be registered by that session's document.
  server.post('/api/sessions/:id/actions', async (req, res, next) => {
    try {
      const session = app.sessions.get(req.params.id);
      if (!session) throw LocalError.notFound('unknown_session', 'that session does not exist');

      const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
      if (!id) throw LocalError.badRequest('invalid_payload', 'an action id is required');
      // THE REGISTRATION IS THE PERMISSION: an id this session never registered is refused before the
      // dispatcher is asked, so a refusal names the real reason instead of a delivery problem.
      if (!session.actionOf(id)) {
        return res.status(404).json({ ok: false, error: 'action_not_found', message: 'this session has no dynamic action with that id' });
      }

      const result = await app.dispatch(
        { type: 'actions', data: { lan: 'ui', action: 'trigger', data: { id } } },
        { sessionId: session.id, requestedBy: 'cpanel' }
      );
      const ok = result?.ok === true;
      return res.status(ok ? 200 : 409).json({
        ok,
        result,
        session: app.sessions.get(req.params.id)?.status() ?? null
      });
    } catch (error) {
      next(error);
    }
  });

  //
  // ONE configuration for the whole agency, shared by every profile: a Google DESKTOP client id. There
  // is no secret to seal and no redirect URI to register — the callback is a temporary loopback
  // listener this process opens per authorization (`src/gmail/loopback.js`).
  server.get('/api/agency/oauth', (req, res, next) => {
    try {
      res.json({ ok: true, agency: app.agency.oauth() });
    } catch (error) {
      next(error);
    }
  });

  server.put('/api/agency/oauth', (req, res, next) => {
    try {
      const saved = app.agency.saveOauth({
        clientId: req.body?.clientId,
        clientSecret: req.body?.clientSecret
      });
      // A refusal is a STRUCTURED answer (the dialog needs the field it applies to), not an HTTP failure.
      res.status(saved.ok === true ? 200 : 400).json(saved);
    } catch (error) {
      next(error);
    }
  });

  server.delete('/api/agency/oauth', (req, res, next) => {
    try {
      res.json(app.agency.clearOauth());
    } catch (error) {
      next(error);
    }
  });

  // ---- THE ONE-TIME SETUP and the REPEATABLE AUDIENCE (Account -> OAuth) -----------------------
  //
  // These are STRUCTURED answers, so they always answer 200 and the page branches on `ok` — the same
  // convention the variables routes follow. A refusal (no console session, an invalid address, a write
  // that could not be verified) is a body the page renders, not an HTTP failure it has to unwrap.
  //
  // The server owns every Google call, the validation, the read-back verification and the persistence;
  // the page only renders state and triggers these operations. No secret is ever in a response.

  server.get('/api/agency/oauth/configure/status', (req, res, next) => {
    try {
      res.json({ ok: true, setup: app.agency.setup() });
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/agency/oauth/configure', async (req, res, next) => {
    try {
      res.json(await app.agency.configure());
    } catch (error) {
      next(error);
    }
  });

  server.get('/api/agency/oauth/audience', (req, res, next) => {
    try {
      res.json({ ok: true, audience: app.agency.audience() });
    } catch (error) {
      next(error);
    }
  });

  // The audience is READ from Google on demand and cached; the panel calls this to refresh the count.
  server.get('/api/agency/oauth/audience/list', async (req, res, next) => {
    try {
      res.json(await app.agency.listAudience());
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/agency/oauth/audience/add', async (req, res, next) => {
    try {
      res.json(await app.agency.addAudience({ addresses: req.body?.addresses }));
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/agency/oauth/audience/remove', async (req, res, next) => {
    try {
      res.json(await app.agency.removeAudience({ addresses: req.body?.addresses }));
    } catch (error) {
      next(error);
    }
  });

  server.get('/api/agency/oauth/activity', (req, res, next) => {
    try {
      res.json(app.agency.audienceActivity());
    } catch (error) {
      next(error);
    }
  });

  // ---- THE GOOGLE CONSOLE BROWSER SESSION (Account -> OAuth) -----------------------------------
  //
  // The operator signs in to Google ONCE in the Chrome window IFY opens; these routes read the state and
  // trigger the launch/close. A refusal is structured (200), and NO response here ever carries a cookie, a
  // token or a password — only the state, the account email when Google exposes it, and the sentence.

  server.get('/api/agency/oauth/session', (req, res, next) => {
    try {
      res.json({ ok: true, session: app.agency.session() });
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/agency/oauth/session/connect', async (req, res, next) => {
    try {
      res.json(await app.agency.connectGoogle());
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/agency/oauth/session/verify', async (req, res, next) => {
    try {
      res.json(await app.agency.verifyGoogle());
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/agency/oauth/session/disconnect', async (req, res, next) => {
    try {
      res.json(await app.agency.disconnectGoogle({ clear: req.body?.clear === true }));
    } catch (error) {
      next(error);
    }
  });

  // ---- ONE PROFILE'S MAILBOX ---------------------------------------------------
  //
  // The profile is in the URL because this surface is the panel's: the operator chose it, and the server
  // validates that the profile exists. The payload lane is the opposite case — there the profile comes
  // from the session that owns the frame, and nothing the page sends can name one.

  server.get('/api/profiles/:id/gmail', (req, res, next) => {
    try {
      const found = app.mail.status(req.params.id);
      if (found.ok !== true) return res.status(404).json(found);
      res.json({
        ok: true,
        connection: { ...found.status, agency: app.agency.oauth() }
      });
    } catch (error) {
      next(error);
    }
  });

  // The authorization URL is RETURNED, not followed: the consent screen belongs to the operator's
  // browser, and this process never drives it. Starting an attempt BINDS its loopback listener first —
  // the URL carries the port that listener actually got — so this route is asynchronous, and a failure
  // to reserve a port is an error with no URL (there would be nowhere for Google to answer).
  server.post('/api/profiles/:id/gmail/authorize', async (req, res, next) => {
    try {
      const found = app.gmail.forProfile(req.params.id);
      if (found.ok !== true) return res.status(404).json(found);

      const started = await found.controller.beginAuthorization({
        loginHint: typeof req.body?.loginHint === 'string' ? req.body.loginHint : null
      });
      if (started.ok !== true) return res.status(400).json(started);
      res.json({ ok: true, ...started });
    } catch (error) {
      next(error);
    }
  });

  server.post('/api/profiles/:id/gmail/disconnect', async (req, res, next) => {
    try {
      const found = app.gmail.forProfile(req.params.id);
      if (found.ok !== true) return res.status(404).json(found);
      res.json(await found.controller.disconnect());
    } catch (error) {
      next(error);
    }
  });

  /**
   * A mailbox search for one profile: COMPLETE normalized messages.
   *
   * No request is made until the operator asks for one, and an empty `q` is refused by the mailbox service
   * instead of listing the whole account.
   */
  server.get('/api/profiles/:id/gmail/messages', async (req, res, next) => {
    try {
      const found = await app.mail.search({
        profileId: req.params.id,
        filter: typeof req.query.q === 'string' ? req.query.q : null,
        limit: req.query.limit === undefined ? null : Number(req.query.limit),
        pageToken: typeof req.query.pageToken === 'string' ? req.query.pageToken : null
      });
      // A refusal is a STRUCTURED answer (the surface needs the code to say what to do), not an HTTP
      // failure — the convention the variables routes already follow. `ok: false` carries the reason.
      res.json(found);
    } catch (error) {
      next(error);
    }
  });

  /** One message of one profile, complete (`body.text` and `body.html`), read-only. */
  server.get('/api/profiles/:id/gmail/messages/:messageId', async (req, res, next) => {
    try {
      const found = await app.mail.message({ profileId: req.params.id, id: req.params.messageId });
      res.json(found);
    } catch (error) {
      next(error);
    }
  });

  /**
   * THERE IS NO CALLBACK ROUTE HERE, ON PURPOSE.
   *
   * A Desktop OAuth client does not redirect to the cPanel. Every authorization attempt opens its own
   * temporary listener on `127.0.0.1` at a port the operating system assigns (`src/gmail/loopback.js`),
   * serves `/callback` there, validates the state, completes the exchange and closes itself. The local
   * API therefore never exposes a route Google could reach, and the cPanel port is never part of an
   * OAuth configuration.
   */

  /**
   * The INSTALLATION summary the dashboard shows (no profile, no token, no address it cannot attribute).
   *
   * With several profiles connected the answer is "connected" without naming one: the dashboard must not
   * imply that one particular mailbox is the client's.
   */
  server.get('/api/gmail/status', (req, res, next) => {
    try {
      const profiles = app.profiles.list().profiles;
      const connected = profiles
        .map((profile) => app.mail.status(profile.id))
        .filter((entry) => entry.ok === true && entry.status?.connected === true);

      res.json({
        ok: true,
        gmail: {
          configured: app.agency.oauth().configured === true,
          profiles: profiles.length,
          connectedProfiles: connected.length,
          connected: connected.length > 0,
          email: connected.length === 1 ? connected[0].status.email ?? null : null
        }
      });
    } catch (error) {
      next(error);
    }
  });

  // ---- errors -----------------------------------------------------------------
  server.use((req, res) => {
    res.status(404).json({ ok: false, error: 'not_found' });
  });

  // eslint-disable-next-line no-unused-vars -- Express identifies error handlers by arity
  server.use((error, req, res, next) => {
    if (error instanceof LocalError) {
      return res.status(error.status).json(errorBody(error));
    }
    if (error?.type === 'entity.parse.failed') {
      return res.status(400).json({ ok: false, error: 'bad_request', message: 'the request body is not valid JSON' });
    }
    if (error?.type === 'entity.too.large') {
      return res.status(413).json({
        ok: false,
        error: 'file_too_large',
        message: 'the uploaded file is larger than this server accepts'
      });
    }
    // A refusal a module produced with a stable code is reported as itself, with a 400: these are all
    // caller mistakes (a duplicate proxy, an unknown id, a run already in flight).
    if (typeof error?.code === 'string' && error.code) {
      const status =
        error.code === 'proxy_not_found' ? 404 : error.code === 'proxy_duplicate' ? 409 : error.code === 'session_active' ? 409 : 400;
      return res.status(status).json({ ok: false, error: error.code, message: error.message });
    }
    log.problem('api', { message: error?.message ?? 'unknown error' });
    return res.status(500).json({ ok: false, error: 'internal_error', message: 'the request could not be served' });
  });

  return server;
}

/** Runs one proxy operation, turning its structured refusals into HTTP errors. */
async function proxyCall(operation) {
  try {
    return await operation();
  } catch (error) {
    if (typeof error?.code === 'string' && error.code) throw error;
    throw LocalError.badRequest('proxy_invalid', error?.message ?? 'the proxy operation failed');
  }
}

