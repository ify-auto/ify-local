/**
 * The Gmail integration — one authorized mailbox, read-only, isolated from the Agency account.
 *
 * THREE SEPARATIONS THIS MODULE KEEPS
 *   1. FROM THE AGENCY CONFIGURATION. The main-server access key lives in the account store and never
 *      meets a Google token. The two are stored in different places, with different lifetimes.
 *   2. FROM PAYLOAD CODE. A payload reaches exactly two narrow methods through the IFY facade
 *      (`IFY.gmail.list`, `IFY.gmail.get`), both read-only, both resolved against the session that
 *      owns the frame. No token, no OAuth client and no arbitrary endpoint is reachable from a page.
 *   3. FROM THE BROWSER. Reading mail uses the Gmail API with an OAuth token — never a logged-in
 *      browser session, never a scraped page, never a Playwright context.
 *
 * ONE ATTEMPT OWNS ONE LISTENER. An authorization is a `state`, a PKCE verifier, an expiry AND its own
 * temporary loopback server (`./loopback.js`) on a port the operating system picked. Two attempts —
 * two profiles, or two tries on one profile — therefore cannot share a callback, and one cannot
 * complete from another's response. The listener is started BEFORE the URL is returned, because the
 * URL has to carry the port that listener actually bound to.
 *
 * THE PENDING STATE IS IN MEMORY ONLY: writing it to disk would create a replayable artifact for a
 * flow that takes a minute. It is destroyed on the match, on the timeout and on cancellation.
 */

import { createGmailApi } from './api.js';
import { createPkce, createState } from './oauth.js';
import { AUTHORIZATION_TIMEOUT_MS, createLoopbackCallback } from './loopback.js';

/** How long a pending authorization stays usable, and how many may be pending. */
export const PENDING_TTL_MS = AUTHORIZATION_TIMEOUT_MS;
export const PENDING_LIMIT = 5;

/** How close to expiry an access token is refreshed. */
const REFRESH_WINDOW_MS = 60 * 1000;

const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** One promise per attempt, so a caller (and a test) can await the outcome without polling. */
function deferred() {
  let resolve;
  const promise = new Promise((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/**
 * Builds the Gmail controller.
 *
 * @param {object} options
 * @param {object} options.oauth - the Google OAuth client (`./oauth.js`).
 * @param {object} options.store - the connection store (`./store.js`).
 * @param {(options: object) => object} [options.apiFactory] - how an API client is built for a token.
 * @param {(options: object) => object} [options.loopbackFactory] - how a callback listener is built.
 * @param {number} [options.timeoutMs] - how long an attempt may wait for its callback.
 * @param {() => Date} [options.now]
 * @param {object} [options.log]
 */
export function createGmailController({
  oauth,
  store,
  apiFactory = (options) => createGmailApi(options),
  loopbackFactory = (options) => createLoopbackCallback(options),
  timeoutMs = AUTHORIZATION_TIMEOUT_MS,
  now = () => new Date(),
  clientFingerprint = () => null,
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (!oauth || typeof oauth.buildAuthorizationUrl !== 'function') {
    throw new Error('the Gmail controller needs the OAuth client');
  }
  if (!store || typeof store.read !== 'function') {
    throw new Error('the Gmail controller needs a connection store');
  }

  /** The profile this controller acts for. Every row it touches is that profile's own. */
  const profileId = typeof store.profileId === 'string' && store.profileId ? store.profileId : null;

  /**
   * state -> attempt. Memory only, bounded, and each attempt holds ITS OWN listener:
   * `{ verifier, redirectUri, createdAt, loginHint, listener, settled, outcome, deferred }`.
   */
  const pending = new Map();

  const iso = () => now().toISOString();

  /** Ends one attempt exactly once, and resolves whoever is waiting for it. */
  function settleAttempt(attempt, result) {
    if (!attempt || attempt.settled) return attempt?.outcome ?? result;
    attempt.settled = true;
    attempt.outcome = result;
    pending.delete(attempt.state);
    attempt.deferred.resolve(result);
    return result;
  }

  /**
   * Drops expired attempts, and the oldest when the bound is reached.
   *
   * An expired attempt's listener is CLOSED, not merely forgotten: leaving a port bound would leak a
   * socket for every abandoned consent screen.
   */
  function sweepPending() {
    const cutoff = now().getTime() - PENDING_TTL_MS;
    for (const [state, attempt] of pending) {
      if (attempt.createdAt < cutoff) {
        pending.delete(state);
        settleAttempt(attempt, refusal('expired_state', 'this authorization has expired; start again'));
        void attempt.listener?.close();
      }
    }
    while (pending.size >= PENDING_LIMIT) {
      const oldest = pending.keys().next().value;
      if (oldest === undefined) break;
      const attempt = pending.get(oldest);
      pending.delete(oldest);
      settleAttempt(attempt, refusal('authorization_cancelled', 'too many authorizations were waiting; start again'));
      void attempt?.listener?.close();
    }
  }

  /** Closes the listener of a finished attempt without letting its own close report a new outcome. */
  async function closeListener(attempt) {
    try {
      await attempt?.listener?.close();
    } catch {
      // The port is gone whatever the close reported.
    }
  }

  /** One API client for the current access token, refreshing it when it is close to expiry. */
  async function authorizedApi() {
    const record = store.read();
    if (!record) return refusal('gmail_not_connected', 'no Gmail account is connected');
    if (!record.tokens) {
      return refusal(
        record.error?.code ?? 'gmail_tokens_unreadable',
        record.error?.message ?? 'the stored Gmail tokens could not be read'
      );
    }

    const expiresAt = record.tokens.expiresAt ?? record.expiresAt;
    const expiring =
      typeof expiresAt === 'string' ? Date.parse(expiresAt) - now().getTime() < REFRESH_WINDOW_MS : false;

    let tokens = record.tokens;
    if (expiring || !tokens.accessToken) {
      const refreshed = await oauth.refresh({ refreshToken: tokens.refreshToken });
      if (refreshed.ok !== true) {
        store.noteError(refreshed.error ?? 'gmail_refresh_failed');
        log.warn('gmail', { step: 'refresh-failed', code: refreshed.error });
        return refusal(
          refreshed.error ?? 'gmail_refresh_failed',
          refreshed.message ?? 'the access token could not be renewed',
          { reauthorize: refreshed.code === 'invalid_grant' }
        );
      }

      // A refresh response often omits the refresh token; the stored one is kept, never dropped.
      tokens = {
        ...tokens,
        ...refreshed.tokens,
        refreshToken: refreshed.tokens.refreshToken ?? tokens.refreshToken
      };
      // The fingerprint is WHICH client issued these tokens: a refresh does not change it, and dropping
      // it here would make a later client-id change undetectable.
      store.save({
        email: record.email,
        scope: tokens.scope,
        tokens,
        expiresAt: tokens.expiresAt,
        fingerprint: record.clientFingerprint ?? null
      });
    }

    return { ok: true, api: apiFactory({ accessToken: tokens.accessToken }), record };
  }

  /**
   * Whether the stored tokens were issued by the OAuth application now configured.
   *
   * A refresh token belongs to the client that requested it: after a client-id change Google refuses it,
   * and the honest answer is "reconnect this profile", not "disconnected" and not a silent retry with
   * another profile's authorization.
   */
  function reconnectRequired(record) {
    if (!record || record.connected !== true) return false;
    const current = typeof clientFingerprint === 'function' ? clientFingerprint() : null;
    if (!current || !record.clientFingerprint) return false;
    return record.clientFingerprint !== current;
  }

  /**
   * The ONE completion path: the listener already matched the state, so this exchanges with THIS
   * attempt's verifier and THIS attempt's redirect URI, then stores the tokens.
   *
   * The exact redirect URI is passed through unchanged: Google compares it with the authorization
   * request, and a different value (a different port) is refused.
   */
  async function completeAttempt(attempt, code) {
    if (typeof code !== 'string' || !code) return refusal('invalid_code', 'the callback carried no authorization code');

    const exchanged = await oauth.exchangeCode({
      code,
      codeVerifier: attempt.verifier,
      redirectUri: attempt.redirectUri
    });
    if (exchanged.ok !== true) {
      log.warn('gmail', { step: 'exchange-failed', code: exchanged.error });
      return exchanged;
    }

    const profile = await apiFactory({ accessToken: exchanged.tokens.accessToken }).profile();
    const email = profile.ok === true ? profile.profile?.emailAddress ?? null : null;

    store.save({
      email,
      scope: exchanged.tokens.scope,
      tokens: exchanged.tokens,
      expiresAt: exchanged.tokens.expiresAt,
      // WHICH client issued these tokens. A later client-id change is detected by comparing it, so the
      // profile can be told to reconnect instead of failing on the first refresh.
      fingerprint: typeof clientFingerprint === 'function' ? clientFingerprint() : null
    });

    log.info('gmail', { step: 'connected', profileId, email, scope: exchanged.tokens.scope });
    return { ok: true, profileId, email, scope: exchanged.tokens.scope, expiresAt: exchanged.tokens.expiresAt };
  }

  /** Cancels every waiting attempt, closing its listener. One implementation, two callers. */
  async function cancelAuthorizations() {
    const attempts = [...pending.values()];
    for (const attempt of attempts) {
      settleAttempt(attempt, refusal('authorization_cancelled', 'the authorization was cancelled; start it again'));
    }
    await Promise.all(attempts.map((attempt) => closeListener(attempt)));
    return { ok: true, cancelled: attempts.length };
  }

  return {
    /** Which profile this controller acts for. Never a token. */
    profileId,

    /** How many authorization attempts are waiting (the registry uses it to route a callback). */
    pendingCount: () => pending.size,

    /** The non-secret snapshot a surface shows. Never a token. */
    status() {
      const record = store.status();
      return {
        profileId,
        configured: oauth.isConfigured() === true,
        scope: oauth.scope,
        // WHERE a callback would arrive — the path, never a fixed port: each attempt gets its own and
        // the panel shows none of them, because no operator has to configure one.
        callbackPath: oauth.contract?.type === 'desktop' ? '/callback' : null,
        reconnectRequired: reconnectRequired(record),
        ...record,
        pending: pending.size,
        at: iso()
      };
    },

    /**
     * Starts an authorization: a fresh state, a fresh PKCE pair, a fresh loopback listener.
     *
     * ORDER IS THE CONTRACT. The listener is started FIRST, its port is read from the running server,
     * and only then is the URL built — so the URL always carries a port that is really being listened
     * on. If the listener cannot start, NO URL IS RETURNED and no browser should be opened: there
     * would be nowhere for Google to answer.
     *
     * The URL is returned, never followed here: the operator's browser is the only place a Google
     * consent screen belongs, and this process does not drive it.
     */
    async beginAuthorization({ loginHint = null } = {}) {
      if (oauth.isConfigured() !== true) {
        return refusal(
          'gmail_not_configured',
          'A Google Desktop OAuth client id must be saved under Account > Agency before a profile can connect',
          { configured: false }
        );
      }

      sweepPending();

      const state = createState();
      const pkce = createPkce();
      const attempt = {
        state,
        verifier: pkce.verifier,
        createdAt: now().getTime(),
        loginHint,
        redirectUri: null,
        listener: null,
        settled: false,
        outcome: null,
        deferred: deferred()
      };

      let listener = null;
      try {
        listener = loopbackFactory({
          expectedState: state,
          timeoutMs,
          log,
          onCallback: ({ code }) => completeAttempt(attempt, code)
        });
      } catch (error) {
        log.problem('gmail', { step: 'listener-failed', message: error?.message ?? null });
        return refusal('authorization_listener_failed', 'the local callback listener could not be created');
      }

      const started = await listener.listen();
      if (started.ok !== true) {
        log.problem('gmail', { step: 'listener-failed', code: started.error ?? null });
        return refusal(
          'authorization_listener_failed',
          started.message ?? 'no local port could be reserved for the callback; try again',
          { cause: started.cause ?? null }
        );
      }

      attempt.listener = listener;
      attempt.redirectUri = started.redirectUri;
      listener.waitForOutcome().then((result) => settleAttempt(attempt, result));

      const built = oauth.buildAuthorizationUrl({
        state,
        codeChallenge: pkce.challenge,
        redirectUri: started.redirectUri,
        loginHint
      });
      if (built.ok !== true) {
        settleAttempt(attempt, built);
        await closeListener(attempt);
        return built;
      }

      pending.set(state, attempt);
      log.info('gmail', { step: 'authorization-started', profileId, port: started.port, pending: pending.size });
      return {
        ok: true,
        profileId,
        url: built.url,
        state,
        // The exact URI the request carries. It is the SAME value the exchange will send.
        redirectUri: started.redirectUri,
        expiresAt: new Date(attempt.createdAt + timeoutMs).toISOString()
      };
    },

    /**
     * The outcome of ONE attempt, once it has one: connected, denied, timed out or cancelled.
     *
     * A caller that wants to follow an attempt (the panel already re-reads on focus) can await this
     * instead of polling; it always settles, because every attempt has a timeout.
     */
    authorizationOutcome({ state } = {}) {
      if (typeof state !== 'string' || !state) return null;
      for (const [issued, attempt] of pending) {
        if (issued === state) return attempt.deferred.promise;
      }
      return null;
    },

    /**
     * Cancels every attempt this controller is waiting for, closing their listeners.
     *
     * Used when the profile is disconnected and when the process shuts down: a callback must never be
     * able to attach tokens to a mailbox the operator just disconnected.
     */
    close() {
      return cancelAuthorizations();
    },

    /**
     * Disconnects: revokes the token at Google (best effort) and forgets it locally.
     *
     * Any authorization this profile still has waiting is CANCELLED first and its listener closed, so
     * a callback that arrives afterwards cannot attach tokens to a mailbox the operator just
     * disconnected. The local record goes REGARDLESS of what Google answers: a revocation that could
     * not be sent is reported, but leaving a token behind because a network call failed would be the
     * wrong trade.
     */
    async disconnect() {
      const cancelled = await cancelAuthorizations();
      const record = store.read();
      let revoked = null;
      if (record?.tokens?.refreshToken || record?.tokens?.accessToken) {
        revoked = await oauth.revoke({ token: record.tokens.refreshToken ?? record.tokens.accessToken });
      }
      store.clear();
      log.info('gmail', { step: 'disconnected', revoked: revoked?.ok === true, cancelled: cancelled.cancelled });
      return {
        ok: true,
        revoked: revoked?.ok === true,
        revocationError: revoked && revoked.ok !== true ? revoked.error ?? 'revoke_failed' : null
      };
    },

    /** The mailbox profile (address and counts). Never a token. */
    async profile() {
      const authorized = await authorizedApi();
      if (authorized.ok !== true) return authorized;
      const profile = await authorized.api.profile();
      if (profile.ok !== true) {
        store.noteError(profile.error);
        return profile;
      }
      return { ok: true, profile: profile.profile };
    },

    /**
     * Lists messages matching a Gmail search query.
     *
     * `maxResults` is bounded HERE as well as in the API client, so a caller cannot ask this process
     * for an unbounded page.
     */
    async list({ query = null, maxResults = 10, pageToken = null } = {}) {
      const authorized = await authorizedApi();
      if (authorized.ok !== true) return authorized;

      const answer = await authorized.api.list({ query, maxResults, pageToken });
      if (answer.ok !== true) {
        store.noteError(answer.error);
        return answer;
      }
      return {
        ok: true,
        email: authorized.record.email,
        messages: answer.messages,
        ids: answer.ids,
        nextPageToken: answer.nextPageToken,
        resultSizeEstimate: answer.resultSizeEstimate
      };
    },

    /** One message, read-only: `metadata` (headers + snippet) or `full` (also the bodies). */
    async get({ id, format = 'metadata' } = {}) {
      const authorized = await authorizedApi();
      if (authorized.ok !== true) return authorized;

      const answer = await authorized.api.get({ id, format });
      if (answer.ok !== true) {
        store.noteError(answer.error);
        return answer;
      }
      return { ok: true, email: authorized.record.email, message: answer.message };
    },

    /**
     * The IDS matching a Gmail search, with the page token — the first half of a complete read.
     *
     * No metadata round trip per id: the caller wants FULL messages, and paying for a metadata read it
     * would throw away is exactly the waste this split avoids.
     */
    async searchIds({ query = null, maxResults = 10, pageToken = null } = {}) {
      const authorized = await authorizedApi();
      if (authorized.ok !== true) return authorized;

      const answer = await authorized.api.list({ query, maxResults, pageToken, withMetadata: false });
      if (answer.ok !== true) {
        store.noteError(answer.error);
        return answer;
      }
      return {
        ok: true,
        profileId,
        email: authorized.record.email,
        ids: answer.ids,
        nextPageToken: answer.nextPageToken,
        resultSizeEstimate: answer.resultSizeEstimate,
        limit: maxResults
      };
    },

    /**
     * ONE message, exactly as Gmail returns it, authorized as THIS profile.
     *
     * The normalization is the caller's job (`../mail/service.js`), because the panel and the payload
     * facade must return the same shape and that shape belongs to the mailbox service, not here.
     */
    async rawMessage({ id } = {}) {
      const authorized = await authorizedApi();
      if (authorized.ok !== true) return authorized;

      const answer = await authorized.api.message({ id, format: 'full' });
      if (answer.ok !== true) {
        store.noteError(answer.error);
        return answer;
      }
      return { ok: true, profileId, email: authorized.record.email, raw: answer.raw };
    }
  };
}

