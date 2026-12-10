/**
 * Google OAuth 2.0 for the Gmail API — the DESKTOP application flow, and only the read scope.
 *
 * WHAT THIS FILE IS: the protocol. It builds the authorization URL, exchanges a code, refreshes an
 * access token and revokes one. It holds no storage, no session and no policy — the controller does.
 *
 * THE CONTRACT IS A GOOGLE *DESKTOP* APPLICATION CLIENT, AND NOTHING ELSE
 *   - `provider` `google`, `type` `desktop`, ONE scope (`gmail.readonly`), PKCE `S256`, `offline`;
 *   - a loopback redirect (`http://127.0.0.1:<port>/callback`) chosen at RUN TIME by the operating
 *     system (port `0`) and never configured, registered or fixed;
 *   - the Desktop client's id AND secret. A Desktop secret is NOT confidential — Google ships it in
 *     the client's JSON — but Google's token endpoint still REQUIRES it on both grants. PKCE does not
 *     replace it: a request without `client_secret` is answered `invalid_request`, which is exactly
 *     what this module used to hide. The secret is therefore optional in STORAGE and sent whenever it
 *     is stored; when it is missing, the refusal says so in words an operator can act on.
 *
 * THE REDIRECT URI IS PER ATTEMPT. `buildAuthorizationUrl` and `exchangeCode` both take the URI the
 * loopback listener actually bound to, and the caller passes the SAME value to both. Nothing here
 * invents a port or remembers a previous attempt's address.
 *
 * THE SCOPE IS `gmail.readonly` AND ONLY THAT. This client never asks to send, delete or modify mail,
 * so the consent screen cannot grant it: the requirement is reading, and the request says so.
 *
 * NOTHING HERE LOGS. An authorization code, an access token and a refresh token are values that must
 * never reach a log line, an error message or a snapshot, and this module never formats one.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Google's endpoints. Overridable so a test can stand a stub in their place, nothing more. */
export const GOOGLE_ENDPOINTS = Object.freeze({
  authorization: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke'
});

/** The ONE scope this client requests. */
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

/** The only provider and application type this client supports. There is no Web OAuth mode. */
export const GOOGLE_OAUTH_PROVIDER = 'google';
export const GOOGLE_OAUTH_TYPE = 'desktop';

/** PKCE method and access type. Both are part of the contract, not preferences. */
export const PKCE_METHOD = 'S256';
export const ACCESS_TYPE = 'offline';

/** The dedicated callback path. The temporary loopback listener serves this path and nothing else. */
export const CALLBACK_PATH = '/callback';

/** The loopback host a callback listener must bind to. Never `0.0.0.0`. */
export const LOOPBACK_HOST = '127.0.0.1';

/**
 * THE CONTRACT, as one readable value.
 *
 * It is the shape the configuration is validated against and the shape the panel reports. A Web
 * client cannot satisfy it: no `redirect_uris`, no `client_secret` — only a client id.
 */
export const GOOGLE_OAUTH_CONTRACT = Object.freeze({
  provider: GOOGLE_OAUTH_PROVIDER,
  type: GOOGLE_OAUTH_TYPE,
  scope: Object.freeze([GMAIL_SCOPE]),
  pkce: PKCE_METHOD,
  access_type: ACCESS_TYPE
});

/** A structured refusal. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/**
 * Google's `error_description`, made safe to show and to log.
 *
 * It is the ONLY part of a token failure that says what is actually wrong ("client_secret is missing"),
 * and discarding it turned a one-line fix into an opaque `invalid_request`. It never contains a code, a
 * verifier or a token — Google describes the PARAMETER, not the credential — so it is forwarded with
 * control characters stripped, whitespace collapsed and the length bounded.
 */
export function safeDescription(value) {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

/**
 * Turns Google's error code into OUR error id, with a message that says what to DO.
 *
 * `code` stays Google's own value on the refusal (the controller keys `reauthorize` off `invalid_grant`),
 * while `error` names the situation for the panel.
 */
export function classifyTokenFailure({ code, description } = {}) {
  const text = `${code ?? ''} ${description ?? ''}`.toLowerCase();

  if (/client[_ ]?secret/.test(text)) {
    return {
      error: 'gmail_client_secret_required',
      message:
        'Google requires this OAuth client\'s secret at the token endpoint. Save the Client secret of the Desktop app ' +
        'client on Account > Agency (it is in the client\'s downloaded JSON), then connect the profile again.',
      hint: 'client_secret'
    };
  }
  if (code === 'invalid_client') {
    return {
      error: 'gmail_client_rejected',
      message: 'Google does not recognise this OAuth client. Check the Desktop client id and secret on Account > Agency.',
      hint: 'client'
    };
  }
  if (code === 'redirect_uri_mismatch') {
    return {
      error: 'gmail_redirect_mismatch',
      message: 'Google matched the callback against a different address. Start the connection again from the panel.',
      hint: 'redirect_uri'
    };
  }
  if (code === 'invalid_grant') {
    return {
      error: 'gmail_grant_rejected',
      message: description ?? 'Google refused the authorization code or refresh token. Reconnect the profile.',
      hint: 'reconnect'
    };
  }
  if (code === 'invalid_scope' || code === 'access_denied') {
    return {
      error: 'gmail_scope_refused',
      message: description ?? 'Google refused the Gmail read-only scope. Allow it on the consent screen to connect.',
      hint: 'scope'
    };
  }
  return {
    error: 'gmail_token_failed',
    message: description ? `Google refused the token request (${code}): ${description}` : `the token endpoint refused the request (${code})`,
    hint: null
  };
}

/** base64url, unpadded — what PKCE and Google both use. */
const base64url = (buffer) => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A PKCE verifier/challenge pair (RFC 7636, `S256`). */
export function createPkce(random = (size) => randomBytes(size)) {
  const verifier = base64url(random(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge, method: PKCE_METHOD };
}

/** An unguessable `state`, compared in constant time by the controller. */
export function createState(random = (size) => randomBytes(size)) {
  return base64url(random(32));
}

/** Constant-time comparison of two strings of equal length, and a false for unequal ones. */
export function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ''), 'utf8');
  const b = Buffer.from(String(right ?? ''), 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Whether a value is exactly the loopback callback this flow uses:
 * `http://127.0.0.1:<port>/callback`, with an explicit port, no query and no fragment.
 *
 * It is enforced on the way INTO the authorization URL and on the way OUT of the token exchange, so a
 * callback can never be pointed at another interface, another path or another application's route.
 */
export function isLoopbackRedirect(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  let url = null;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.hostname !== LOOPBACK_HOST) return false;
  if (url.pathname !== CALLBACK_PATH) return false;
  if (url.search !== '' || url.hash !== '') return false;
  if (!/^\d{1,5}$/.test(url.port)) return false;
  const port = Number(url.port);
  return Number.isInteger(port) && port > 0 && port <= 65535;
}


/**
 * Builds the OAuth client.
 *
 * @param {object} options
 * @param {string|null} [options.clientId] - a fixed client id (tests, and the simple case).
 * @param {string|null} [options.clientSecret] - a fixed Desktop client secret (tests).
 * @param {() => ({ clientId: string|null, clientSecret?: string|null }|null)} [options.credentials] - the
 *   AGENCY configuration, read at CALL time. This is what production uses: the operator may change the
 *   Desktop client on Account -> Agency while the process runs, and the next authorization must use the
 *   new values without a restart. `null` means "not configured".
 * @param {string} [options.scope] - `gmail.readonly`.
 * @param {typeof fetch} [options.fetchImpl]
 */
export function createGoogleOAuth({
  clientId = null,
  clientSecret = null,
  credentials = null,
  scope = GMAIL_SCOPE,
  authorizationUrl = GOOGLE_ENDPOINTS.authorization,
  tokenUrl = GOOGLE_ENDPOINTS.token,
  revokeUrl = GOOGLE_ENDPOINTS.revoke,
  fetchImpl = (...args) => fetch(...args),
  now = () => new Date()
} = {}) {
  /**
   * The client id and secret in force RIGHT NOW.
   *
   * A provider that throws (a settings row that cannot be read, a sealed secret whose key is gone) is
   * treated as "not configured": the caller gets a structured refusal instead of an exception, and no
   * value from the failure is ever echoed.
   */
  function currentCredentials() {
    if (typeof credentials === 'function') {
      let provided = null;
      try {
        provided = credentials();
      } catch {
        provided = null;
      }
      return {
        clientId: typeof provided?.clientId === 'string' && provided.clientId.trim() ? provided.clientId.trim() : null,
        clientSecret: typeof provided?.clientSecret === 'string' && provided.clientSecret ? provided.clientSecret : null
      };
    }
    return {
      clientId: typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null,
      clientSecret: typeof clientSecret === 'string' && clientSecret ? clientSecret : null
    };
  }

  /** Whether an authorization can be started at all, as of this call. A client id is the whole answer. */
  const isConfigured = () => currentCredentials().clientId !== null;

  /**
   * The authorization URL for ONE pending attempt, bound to THAT attempt's loopback redirect URI.
   *
   * @param {object} options
   * @param {string} options.state - the attempt's unguessable state.
   * @param {string} options.codeChallenge - the S256 challenge of the attempt's verifier.
   * @param {string} options.redirectUri - `http://127.0.0.1:<port>/callback`, read from the running listener.
   * @param {string|null} [options.loginHint]
   */
  function buildAuthorizationUrl({ state, codeChallenge, redirectUri, loginHint = null } = {}) {
    const current = currentCredentials();
    if (current.clientId === null) {
      return refusal('gmail_not_configured', 'a Google Desktop client id is required');
    }
    if (typeof state !== 'string' || !state) return refusal('invalid_state', 'an authorization needs a state');
    if (typeof codeChallenge !== 'string' || !codeChallenge) {
      return refusal('invalid_pkce', 'an authorization needs a PKCE challenge');
    }
    if (!isLoopbackRedirect(redirectUri)) {
      return refusal(
        'invalid_redirect_uri',
        'an authorization needs the loopback callback of the running listener (http://127.0.0.1:<port>/callback)'
      );
    }

    const url = new URL(authorizationUrl);
    url.searchParams.set('client_id', current.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', scope);
    url.searchParams.set('access_type', ACCESS_TYPE);
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('include_granted_scopes', 'true');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', PKCE_METHOD);
    if (typeof loginHint === 'string' && loginHint) url.searchParams.set('login_hint', loginHint);

    return { ok: true, url: url.toString() };
  }

  /** One POST to the token endpoint. Never throws; a transport failure is a structured refusal. */
  async function postToken(body) {
    let response = null;
    try {
      response = await fetchImpl(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams(body).toString()
      });
    } catch (error) {
      return refusal('gmail_unreachable', error?.message ?? 'the token endpoint could not be reached');
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (!response.ok || !payload || typeof payload.access_token !== 'string') {
      // `error` names the situation for the panel; `code` stays Google's own value, because the
      // controller keys its "reconnect this profile" rule off `invalid_grant`. The DESCRIPTION is what
      // makes a failure actionable, so it is forwarded — sanitised, and never the request body.
      const code = typeof payload?.error === 'string' ? payload.error : 'token_request_failed';
      const description = safeDescription(payload?.error_description);
      const failure = classifyTokenFailure({ code, description });
      return refusal(failure.error, failure.message, {
        status: response.status,
        code,
        description,
        hint: failure.hint
      });
    }

    return {
      ok: true,
      tokens: {
        accessToken: payload.access_token,
        refreshToken: typeof payload.refresh_token === 'string' ? payload.refresh_token : null,
        scope: typeof payload.scope === 'string' ? payload.scope : scope,
        tokenType: typeof payload.token_type === 'string' ? payload.token_type : 'Bearer',
        expiresAt:
          Number.isFinite(payload.expires_in) && payload.expires_in > 0
            ? new Date(now().getTime() + payload.expires_in * 1000).toISOString()
            : null
      }
    };
  }

  /**
   * Exchanges an authorization code (with its PKCE verifier) for tokens.
   *
   * `redirect_uri` is the URI the authorization request carried — the SAME value, because Google
   * compares them. `client_secret` is sent when the Desktop client has one, because Google's token
   * endpoint requires it on this grant; PKCE is used as well, and neither replaces the other.
   */
  async function exchangeCode({ code, codeVerifier, redirectUri } = {}) {
    const current = currentCredentials();
    if (current.clientId === null) return refusal('gmail_not_configured', 'the OAuth client is not configured');
    if (typeof code !== 'string' || !code) return refusal('invalid_code', 'an authorization code is required');
    if (typeof codeVerifier !== 'string' || !codeVerifier) {
      return refusal('invalid_pkce', 'the PKCE verifier is required');
    }
    if (!isLoopbackRedirect(redirectUri)) {
      return refusal('invalid_redirect_uri', 'the token exchange needs the same loopback callback the request used');
    }

    return postToken({
      client_id: current.clientId,
      ...(current.clientSecret ? { client_secret: current.clientSecret } : {}),
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri
    });
  }

  /** Exchanges a refresh token for a fresh access token, with the same client credentials. */
  async function refresh({ refreshToken } = {}) {
    const current = currentCredentials();
    if (current.clientId === null) return refusal('gmail_not_configured', 'the OAuth client is not configured');
    if (typeof refreshToken !== 'string' || !refreshToken) {
      return refusal('gmail_no_refresh_token', 'no refresh token is stored');
    }

    return postToken({
      client_id: current.clientId,
      ...(current.clientSecret ? { client_secret: current.clientSecret } : {}),
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    });
  }

  /** Revokes one token at Google. A refusal is reported; the local record is dropped either way. */
  async function revoke({ token } = {}) {
    if (typeof token !== 'string' || !token) return refusal('invalid_token', 'a token is required');
    try {
      const response = await fetchImpl(revokeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString()
      });
      return { ok: response.ok === true, status: response.status };
    } catch (error) {
      return refusal('gmail_unreachable', error?.message ?? 'the revocation endpoint could not be reached');
    }
  }

  return {
    isConfigured,
    scope,
    contract: GOOGLE_OAUTH_CONTRACT,
    buildAuthorizationUrl,
    exchangeCode,
    refresh,
    revoke
  };
}
