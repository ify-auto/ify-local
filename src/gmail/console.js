/**
 * THE GOOGLE CLOUD CONSOLE BOUNDARY — one seam, and the honest default behind it.
 *
 * WHAT THIS FILE IS: the ONE place the rest of the application asks for privileged Google Cloud
 * operations — creating a project, configuring the OAuth application (branding + audience), creating the
 * Desktop client, reading the consent screen's test-user audience ("Audience Management"), and writing it
 * back. Those operations are NOT part of the public Google APIs; the console performs them with the
 * operator's own authenticated session.
 *
 * WHY THE DEFAULT REFUSES (and does not pretend). No such authenticated session exists in this process:
 * the console's privileged calls need a Google-signed request (the `SAPISIDHASH` scheme) derived from the
 * operator's own Google cookies. There is no safe way to synthesise that from a client id, a client
 * secret or a browser profile this process does not own, so this module ships exactly one default
 * transport — `createUnavailableTransport()` — which REFUSES every operation with `console_unavailable`
 * and one sentence a person can act on. A real transport (a signed-in helper, a local bridge, a
 * first-party API) is INJECTED where the services are built; nothing else in the codebase changes when
 * one arrives, which is the whole point of putting the seam here.
 *
 * WHAT A TRANSPORT MUST PROVIDE (all async, all structured, never a cookie or a token in a return value):
 *   available                          boolean — whether the console can be used at all
 *   reason                             string|null — why not, in words, when `available` is false
 *   getAudience()                      -> { ok, emails: string[] } | refusal
 *   setAudience({ emails })            -> { ok, emails: string[] } | refusal  (the WHOLE list, read back)
 *   runSetupStage(stage, context)      -> { ok, ...facts } | refusal
 *
 * A refusal is `{ ok: false, error, message }` — the same shape the rest of the backend uses.
 */

import { GMAIL_SCOPE } from './oauth.js';

/** The audience a Desktop OAuth consent screen in Testing status allows: Google caps it at 100. */
export const AUDIENCE_LIMIT = 100;

/** The internal name for "this installation has no usable Google console session". */
export const CONSOLE_UNAVAILABLE = 'console_unavailable';

/** The four stages of the one-time OAuth setup, in order. The key is what a transport receives. */
export const SETUP_STAGES = Object.freeze([
  { id: 'project', label: 'Creating Google Cloud project' },
  { id: 'gmail', label: 'Enabling the Gmail API' },
  { id: 'branding', label: 'Configuring OAuth application' },
  { id: 'client', label: 'Creating OAuth client' },
  { id: 'verify', label: 'Verifying credentials' }
]);

/** A structured refusal in the shape the rest of the backend uses. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

/** The default and only shipped sentence for a missing console session. */
export const CONSOLE_REASON =
  'IFY is not signed in to Google Cloud Console, so it cannot configure the project or its test-user audience ' +
  'from here. Connect a Google account to IFY (a signed-in console session) to let it manage these for you.';

/**
 * The default transport: honest, inert, and the reason the UI can explain itself.
 *
 * Every operation refuses with the same code and the same actionable sentence. It is deliberately not a
 * mock that pretends to succeed — a fabricated project or audience would be worse than a clear refusal,
 * because an operator would trust it.
 */
export function createUnavailableTransport({ reason = CONSOLE_REASON } = {}) {
  return {
    available: false,
    reason,
    async getAudience() {
      return refusal(CONSOLE_UNAVAILABLE, reason);
    },
    async setAudience() {
      return refusal(CONSOLE_UNAVAILABLE, reason);
    },
    async runSetupStage() {
      return refusal(CONSOLE_UNAVAILABLE, reason);
    }
  };
}

/** The scope the created OAuth client asks for — stated once, so a transport and the panel agree. */
export const CONSOLE_SCOPE = GMAIL_SCOPE;

// ---------------------------------------------------------------------------------------------
// THE REAL TRANSPORT — an authenticated browser session, one request at a time.
//
// MECHANISM (implemented, unit-tested): the request is made BY THE CONSOLE PAGE ITSELF, inside its own
// Origin, so it carries the operator's Google session and the `SAPISIDHASH` Google requires. IFY never
// reads, copies or stores the `SAPISID` cookie (or any other): the hash is computed IN the page, and only
// the RESPONSE BODY is returned to Node. That is the difference between driving an authenticated console
// and stealing a session.
//
// REQUEST DEFINITIONS — extracted from the standalone OAuth workspace (`/oauth`), which captured every
// endpoint and payload from the real Console and reproduced them against the live API. The evidence is
// `oauth/reports/development-report.md` §3, `oauth/reports/test-report.md`, and the raw captures in
// `oauth/.state/` (`pipeline-1.txt`, `ops-brand.txt`, `tu-test.txt`, `client-req.txt`, `acceptance.txt`).
//
// `GOOGLE_CONSOLE_ENDPOINTS` is that verified registry: the three `clients6`/`cloudconsole-pa` hosts, the
// public Console API key, the Console client version, and the six persisted GraphQL `querySignature`
// values. Operations that the standalone source did NOT verify are refused with `operation_unverified`
// rather than invented. See `docs/google-console-api-extraction.md` for the full report.
//
// STABILITY: the `querySignature` values are build-time constants of the Console. Google changing them is
// surfaced as `QUERY_SIGNATURE_NOT_FOUND` (the standalone source's own classification), never silent
// corruption.
// ---------------------------------------------------------------------------------------------

/**
 * THE VERIFIED GOOGLE CONSOLE REGISTRY (copied verbatim from the standalone workspace).
 *
 * `oauth/output/oauth-setup.js` CONFIG, corroborated by `oauth/.state/` captures.
 */
export const GOOGLE_CONSOLE_ENDPOINTS = Object.freeze({
  // The public Console API key embedded in the Cloud Console front-end (not a secret, but required).
  apiKey: 'AIzaSyCI-zsRP85UVOi0DjtiCwWBwQ1djDy741g',
  crmHost: 'https://cloudresourcemanager.clients6.google.com/v3',
  clientHost: 'https://clientauthconfig.clients6.google.com/v1',
  serviceusageHost: 'https://serviceusage.clients6.google.com/v1',
  gqlHost: 'https://cloudconsole-pa.clients6.google.com/v3/entityServices',
  clientVersion: 'boq_cloud-boq-console-web_20261203.07_p1',
  pagePath: '/auth/overview',
  authUser: '0',
  oauthSchema: 'OauthEntityService/schemas/OAUTH_GRAPHQL:batchGraphql',
  operationsSchema: 'OperationsEntityService/schemas/OPERATIONS_GRAPHQL:batchGraphql',
  // The persisted-query signatures. A Google release may change them (→ QUERY_SIGNATURE_NOT_FOUND).
  signatures: Object.freeze({
    CreateBrandInfo: '2/Dw5FvjddGnbXz7Cf+AjErbKQIFNnr3XSYhR1UzkvRFA=',
    GetBrandInfo: '2/xSoJGnOUwNDx+ZUIk0tSYLFHOQA0/IiIuV9yrXv4rW4=',
    GetOperation: '2/Ckt9dpgk/IIsXFYcEEDY7Uxc0OpjWlswYg9/L6Tunxs=',
    GetTrustedUserList: '2/MOTEiszs0jB3+r4gNdOqOHc6zxU1rHoLGwOZgzGJWNo=',
    SetTrustedUserList: '2/7gA8JWHyqFx3hPWBgvLvbsZAwIBEI2HTpajRUpYPVZM=',
    GetUserStats: '2/4eUSKdy2D5JnFTzTkRhhmKwQIm5qk6hZchUMkm1jJEU='
  }),
  // The verified client-creation body (oauth/.state/client-req.txt).
  desktopClient: Object.freeze({ type: 'NATIVE_DESKTOP', authType: 'SHARED_SECRET' }),
  // The standard installed-app credentials envelope (oauth/.state/ui-wire.js).
  credentialsTemplate: Object.freeze({
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
    auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
    redirect_uris: Object.freeze(['http://localhost'])
  }),
  polling: Object.freeze({ intervalMs: 2500, maxAttempts: 40 }),
  requestTimeoutMs: 45000
});

/** The refusal a console operation gets when its request definition is not known. Never a guess. */
export const OPERATION_UNVERIFIED = 'operation_unverified';

/**
 * THE IN-PAGE REQUEST. Serialised into the authenticated console origin and run there.
 *
 * It reads the `SAPISID` cookie, builds Google's `SAPISIDHASH` authorization (SHA-1 of
 * `<seconds> <sapisid> <origin>`, UPPERCASE hex), sends the request with the page's own credentials, and
 * returns the STATUS and the BODY TEXT — and nothing else. It is a self-contained function: it closes over
 * nothing, so it can be serialised into the page.
 */
export async function consoleRequest({ url, method = 'GET', origin = null, headers = null, body = null } = {}) {
  let cookieText = '';
  try {
    cookieText = document.cookie;
  } catch {
    // An opaque-origin document (about:blank / data:) denies `document.cookie`. Report it, never throw.
    return { status: 0, ok: false, text: '', error: 'cookie_unreadable' };
  }
  const match = /(?:^|;\s*)SAPISID=([^;]*)/.exec(cookieText);
  const sapisid = match ? match[1] : null;
  // THE ORIGIN IS THIS PAGE'S. The Console signs with `location.origin`; a caller passes one only to
  // reproduce a value it was given, never to point the hash somewhere else.
  const authOrigin = typeof origin === 'string' && origin ? origin : location.origin;
  const outHeaders = { Accept: '*/*', 'X-Goog-AuthUser': '0', ...(headers ?? {}) };

  if (sapisid && authOrigin) {
    const seconds = Math.floor(Date.now() / 1000);
    const bytes = new TextEncoder().encode(`${seconds} ${sapisid} ${authOrigin}`);
    const digest = await crypto.subtle.digest('SHA-1', bytes);
    const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    outHeaders.Authorization = `SAPISIDHASH ${seconds}_${hex}`;
  }

  const response = await fetch(url, {
    method,
    credentials: 'include',
    headers: outHeaders,
    ...(body === null || body === undefined ? {} : { body })
  });
  const text = await response.text();
  return { status: response.status, ok: response.ok, text };
}

/** The one sentence a caller shows when the browser session is not signed in. */
const consoleReason = (session) => {
  const status = session.status();
  return status.reason ?? status.message ?? 'Google is not signed in.';
};

/**
 * Builds the REAL console transport over an authenticated browser session.
 *
 * Every operation here was EXTRACTED from the standalone OAuth workspace (`/oauth`) and is performed
 * INSIDE the authenticated Console page via `session.evaluateInPage(consoleRequest, …)`, so it carries the
 * operator's Google session and the `SAPISIDHASH` Google requires; only the response body returns to Node.
 * The verified endpoints, signatures and payloads live in `GOOGLE_CONSOLE_ENDPOINTS`; see
 * `docs/google-console-api-extraction.md` for the evidence trail.
 *
 * It satisfies the SAME interface the services already consume — `available`, `reason`, `getAudience()`,
 * `setAudience({ emails })`, `runSetupStage(stage, context)` — so `setup.js` and `audience.js` are
 * UNCHANGED. `available` is a LIVE getter: true only while the session is signed in.
 *
 * @param {object} options
 * @param {object} options.session - the console session (`./console-session.js`).
 * @param {() => (string|null)} [options.projectNumber] - the project the audience belongs to (from the
 *   setup record); `null` when none is configured.
 * @param {object} [options.endpoints] - the verified registry (default `GOOGLE_CONSOLE_ENDPOINTS`).
 * @param {object} [options.log]
 */
export function createBrowserConsoleTransport({
  session,
  projectNumber = () => null,
  endpoints = GOOGLE_CONSOLE_ENDPOINTS,
  log = { info() {}, warn() {}, problem() {} }
} = {}) {
  if (!session) throw new Error('the browser console transport needs a session');

  const signedIn = () => session.isAuthenticated() === true;
  const key = endpoints.apiKey;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** ONE in-page request. Requires the session, and classifies what Google answered. */
  async function request({ url, method = 'GET', body = null, headers = null } = {}) {
    const ensured = await session.ensureAuthenticated();
    if (ensured.ok !== true) {
      return refusal(CONSOLE_UNAVAILABLE, ensured.message ?? consoleReason(session), { state: ensured.state ?? null });
    }

    const descriptor = { url, method, headers };
    if (body !== null && body !== undefined) {
      descriptor.body = typeof body === 'string' ? body : JSON.stringify(body);
      descriptor.headers = { 'Content-Type': 'application/json', ...(headers ?? {}) };
    }

    const answer = await session.evaluateInPage(consoleRequest, descriptor);
    if (answer.ok !== true) return answer;

    const { status, ok, text } = answer.result ?? {};
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (ok !== true) {
      // SURFACE GOOGLE'S OWN REASON. A bare "400" hides the one sentence that says what to fix
      // ("The request is missing a parent organization", "quota exceeded", …). The body is not a
      // credential — it is the error document — so its message is safe to show and to log.
      const detail = data && data.error && (data.error.message || data.error.status);
      log.warn('gmail', { step: 'console-request-refused', status, message: typeof detail === 'string' ? detail.slice(0, 200) : null });
      return refusal('google_request_failed', typeof detail === 'string' && detail ? detail : `Google refused the request (${status}).`, {
        status,
        data
      });
    }
    return { ok: true, data, text, status };
  }

  /**
   * The Console's registered-GraphQL transport: a persisted query, addressed by its `querySignature`.
   * An invented or changed signature is reported as `query_signature_not_found`, never silently retried.
   */
  async function gql(schemaPath, signature, operationName, variables) {
    const url = `${endpoints.gqlHost}/${schemaPath}?key=${key}&prettyPrint=false`;
    const payload = {
      requestContext: {
        platformMetadata: { platformType: 'RIF' },
        clientVersion: endpoints.clientVersion,
        pagePath: endpoints.pagePath,
        jurisdiction: 'global',
        localizationData: { locale: 'en_US', timezone: 'UTC' }
      },
      querySignature: signature,
      operationName,
      variables
    };

    const answer = await request({ url, method: 'POST', body: payload });
    if (answer.ok !== true) return answer;

    const first = Array.isArray(answer.data) ? answer.data[0] : answer.data;
    const node = first && first.results && first.results[0];
    if (node && Array.isArray(node.errors) && node.errors.length) {
      const errors = JSON.stringify(node.errors);
      if (/QUERY_SIGNATURE_NOT_FOUND/i.test(errors)) {
        return refusal(
          'query_signature_not_found',
          'IFY is out of date with the current Cloud Console release: a persisted-query signature changed.',
          { errors: errors.slice(0, 300) }
        );
      }
      return refusal('google_graphql_error', node.errors[0]?.message ?? 'GraphQL operation failed.', {
        errors: errors.slice(0, 300)
      });
    }
    return { ok: true, data: (node && node.data) || null };
  }


  // ---- the extracted operations (endpoints/payloads verbatim from the standalone workspace) -----

  /** Poll a Cloud Resource Manager operation until it reports done. */
  async function pollCrmOperation(name) {
    for (let attempt = 0; attempt < endpoints.polling.maxAttempts; attempt += 1) {
      const op = await request({ url: `${endpoints.crmHost}/${name}?key=${key}` });
      if (op.ok !== true) return op;
      if (op.data && op.data.done) {
        if (op.data.error) return refusal('operation_failed', op.data.error.message ?? 'Operation failed.', { error: op.data.error });
        return { ok: true, response: op.data.response ?? {} };
      }
      await sleep(endpoints.polling.intervalMs);
    }
    return refusal('operation_timeout', 'Google did not finish the operation in time.');
  }

  /** Poll a Console flow operation (brand creation) until it reports done. */
  async function pollFlowOperation(name) {
    for (let attempt = 0; attempt < endpoints.polling.maxAttempts; attempt += 1) {
      const answer = await gql(endpoints.operationsSchema, endpoints.signatures.GetOperation, 'GetOperation', { name });
      if (answer.ok !== true) return answer;
      const node = answer.data && answer.data.getOperation;
      if (node && node.done) {
        if (node.error && node.error.code) {
          return refusal('operation_failed', node.error.message ?? 'Brand operation failed.', { error: node.error });
        }
        return { ok: true, node };
      }
      await sleep(endpoints.polling.intervalMs);
    }
    return refusal('operation_timeout', 'Google did not finish creating the OAuth configuration in time.');
  }

  /** Name the project (the create response carries no `displayName`). */
  async function setDisplayName(projectId, displayName) {
    return request({
      url: `${endpoints.crmHost}/projects/${projectId}?updateMask=displayName&key=${key}`,
      method: 'PATCH',
      body: { displayName }
    });
  }

  /** Read one project back (the RPC uses the id; verification never trusts the create response). */
  async function getProject(projectId) {
    return request({ url: `${endpoints.crmHost}/projects/${projectId}?key=${key}` });
  }

  /**
   * The signed-in Google account, read from the project's IAM policy where the creator is bound as an
   * owner (`{ roles/owner: ["user:<email>"] }`). Google only accepts this address (or a Google Group it
   * manages) as the OAuth support email, so this is resolved rather than trusted from input.
   */
  async function getAccountEmail(projectId) {
    if (!projectId) return null;
    const policy = await request({ url: `${endpoints.crmHost}/projects/${projectId}:getIamPolicy?key=${key}`, method: 'POST', body: {} });
    if (policy.ok !== true) return null;
    const members = [];
    for (const binding of (policy.data && policy.data.bindings) || []) {
      for (const member of binding.members || []) members.push(String(member));
    }
    const user = members.find((member) => member.startsWith('user:'));
    return user ? user.slice('user:'.length) : null;
  }

  async function getBrandInfo(projectNumber) {
    const answer = await gql(endpoints.oauthSchema, endpoints.signatures.GetBrandInfo, 'GetBrandInfo', { projectNumber });
    if (answer.ok !== true) return answer;
    return { ok: true, brand: (answer.data && answer.data.getBrandInfo) || null };
  }

  async function createBrandInfo(projectNumber, { displayName, supportEmail, developerEmails }) {
    return gql(endpoints.oauthSchema, endpoints.signatures.CreateBrandInfo, 'CreateBrandInfo', {
      request: {
        projectNumber,
        displayName,
        supportEmail,
        developerEmails,
        visibility: 'EXTERNAL',
        publishState: 'TESTING'
      }
    });
  }

  async function getTrustedUserList(projectNumber) {
    const answer = await gql(endpoints.oauthSchema, endpoints.signatures.GetTrustedUserList, 'GetTrustedUserList', { projectNumber });
    if (answer.ok !== true) return answer;
    const node = answer.data && answer.data.getTrustedUserList;
    const list = (node && node.userAccount) || [];
    return { ok: true, emails: list.map((email) => String(email).trim().toLowerCase()).filter(Boolean) };
  }

  async function setTrustedUserList(projectNumber, emails) {
    return gql(endpoints.oauthSchema, endpoints.signatures.SetTrustedUserList, 'SetTrustedUserList', {
      projectNumber,
      trustedUserList: emails
    });
  }

  async function getUserStats(projectNumber) {
    const answer = await gql(endpoints.oauthSchema, endpoints.signatures.GetUserStats, 'GetUserStats', { projectNumber });
    if (answer.ok !== true) return answer;
    return { ok: true, stats: (answer.data && answer.data.getUserStats) || null };
  }

  /**
   * ENSURES THE GMAIL API IS ENABLED for the project (idempotent). Without it every mailbox read is a
   * `403 accessNotConfigured` — "Gmail API has not been used in project … before or it is disabled".
   *
   * Read the service state first, enable it only when needed, then read back until Google reports ENABLED
   * (the enable is a long-running operation). The `clients6` host is CORS-open to the console origin; the
   * public `serviceusage.googleapis.com` host refuses the cookie-signed request (401).
   */
  async function ensureGmailApi(projectNumber) {
    const url = `${endpoints.serviceusageHost}/projects/${projectNumber}/services/gmail.googleapis.com`;
    const isEnabled = (answer) => answer.ok === true && String(answer.data?.state || '').toUpperCase() === 'ENABLED';

    const before = await request({ url: `${url}?key=${key}` });
    if (isEnabled(before)) return { ok: true, alreadyEnabled: true };

    const enabled = await request({ url: `${url}:enable?key=${key}`, method: 'POST' });
    // A 409 means it was already enabled (a race with another run): not a failure.
    if (enabled.ok !== true && Number(enabled.status) !== 409) return enabled;

    for (let attempt = 0; attempt < 20; attempt += 1) {
      const check = await request({ url: `${url}?key=${key}` });
      if (isEnabled(check)) return { ok: true, enabled: true };
      await sleep(1500);
    }
    return refusal('gmail_api_enable_pending', 'The Gmail API was enabled but Google has not reported it ready yet; try again in a minute.');
  }

  async function createClient(projectNumber, displayName, brandId) {
    return request({
      url: `${endpoints.clientHost}/clients?key=${key}`,
      method: 'POST',
      body: {
        type: endpoints.desktopClient.type,
        displayName,
        authType: endpoints.desktopClient.authType,
        brandId: brandId || projectNumber,
        projectNumber
      }
    });
  }

  /** The project the audience belongs to, from the setup record. `null` when none is configured. */
  const project = () => {
    const value = projectNumber();
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };

  /** A refusal when the browser session is not signed in — the FIRST thing an audience read says. */
  const notSignedIn = () =>
    signedIn() ? null : refusal(CONSOLE_UNAVAILABLE, consoleReason(session), { state: session.status().state ?? null });

  /** Reads the consent screen's audience (the brand's trusted-user list) from Google. */
  async function getAudience() {
    const closed = notSignedIn();
    if (closed) return closed;
    const number = project();
    if (!number) return refusal('project_not_configured', 'No Google Cloud project is configured yet. Run Configure OAuth first.');
    const listed = await getTrustedUserList(number);
    if (listed.ok !== true) return listed;
    return { ok: true, emails: listed.emails };
  }

  /**
   * Writes the WHOLE audience and then READS IT BACK, so a `200` is never mistaken for a change. The
   * caller (the audience service) has already merged, de-duplicated and capacity-checked the list.
   */
  async function setAudience({ emails } = {}) {
    const closed = notSignedIn();
    if (closed) return closed;
    const number = project();
    if (!number) return refusal('project_not_configured', 'No Google Cloud project is configured yet. Run Configure OAuth first.');
    const list = Array.isArray(emails) ? emails.map((email) => String(email).trim().toLowerCase()).filter(Boolean) : [];
    const written = await setTrustedUserList(number, list);
    if (written.ok !== true) return written;
    return getAudience();
  }

  // ---- the one-time setup stages (project → branding → client → verify) -------------------------

  /** A generated project id: a prefix and eight digits, lower-case, dashed, at most 30 chars. */
  function randomProjectId(prefix) {
    const digits = Array.from({ length: 8 }, () => Math.floor(Math.random() * 10)).join('');
    return `${prefix}-${digits}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 30);
  }

  /** STAGE 1 — create the project (or REUSE the recorded one), name it, verify it. Never a duplicate. */
  async function setupProject(facts, name) {
    // GOOGLE REQUIRES A PROJECT DISPLAY NAME OF AT LEAST 4 CHARACTERS ("IFY" is 3 → a 400 on the PATCH).
    const projectName = typeof name === 'string' && name.trim().length >= 4 ? name.trim() : `${String(name || 'IFY').trim()} OAuth`;

    if (facts.projectId) {
      const existing = await getProject(facts.projectId);
      if (existing.ok === true && existing.data && existing.data.projectId) {
        const number = String(existing.data.name || '').replace('projects/', '') || facts.projectNumber || null;
        if (existing.data.displayName !== projectName) await setDisplayName(facts.projectId, projectName);
        return { ok: true, projectId: existing.data.projectId, projectNumber: number, displayName: projectName };
      }
    }

    const projectId = randomProjectId('ify-oauth');
    const created = await request({ url: `${endpoints.crmHost}/projects?key=${key}`, method: 'POST', body: { projectId } });
    if (created.ok !== true) return created;
    const operationName = created.data && created.data.name;
    if (!operationName) return refusal('incomplete', 'Google did not return a project operation.');

    const polled = await pollCrmOperation(operationName);
    if (polled.ok !== true) return polled;
    const project_ = polled.response || {};
    const id = project_.projectId || projectId;
    const number = String(project_.name || '').replace('projects/', '') || null;
    if (!number) return refusal('incomplete', 'Google did not return the project number.');
    // The project EXISTS from here on: record it, so a later failure can never orphan it.
    log.info('gmail', { step: 'project-created', projectId: id, projectNumber: number });

    const named = await setDisplayName(id, projectName);
    if (named.ok !== true) {
      // The project is the resource that matters; a cosmetic NAME is not worth failing the stage (a failed
      // stage would not persist the id, and the next run would create a SECOND project).
      log.warn('gmail', { step: 'project-name-failed', projectId: id, message: named.message });
    }

    const verified = await getProject(id);
    if (verified.ok !== true || !verified.data || verified.data.projectId !== id) {
      return refusal('validation', 'The project could not be verified after creation.');
    }
    return { ok: true, projectId: id, projectNumber: number, displayName: named.ok === true ? projectName : null };
  }

  /** STAGE 2 — branding AND the External/Testing audience, in ONE verified operation, read back after. */
  async function setupBranding(facts, name) {
    const number = facts.projectNumber;
    if (!number) return refusal('incomplete', 'The project number is missing; run the project stage first.');

    const before = await getBrandInfo(number);
    if (before.ok === true && before.brand && before.brand.isBrandConfigured) {
      return { ok: true, applicationName: (before.brand.brand && before.brand.brand.displayName) || name };
    }

    // Google only accepts the signed-in account (or a Google Group it manages) as the support email.
    const supportEmail = await getAccountEmail(facts.projectId);
    if (!supportEmail) return refusal('validation', 'The signed-in Google account could not be resolved for the OAuth support email.');

    const started = await createBrandInfo(number, { displayName: name, supportEmail, developerEmails: [supportEmail] });
    if (started.ok !== true) return started;
    const operationName = started.data && started.data.createBrandInfo && started.data.createBrandInfo.name;
    if (!operationName) return refusal('incomplete', 'Google did not return an OAuth configuration operation.');

    const polled = await pollFlowOperation(operationName);
    if (polled.ok !== true) return polled;

    const after = await getBrandInfo(number);
    if (after.ok !== true || !after.brand || !after.brand.isBrandConfigured) {
      return refusal('validation', 'The OAuth branding could not be verified after saving.');
    }
    return {
      ok: true,
      applicationName: (after.brand.brand && after.brand.brand.displayName) || name,
      visibility: (after.brand.brandPolicy && after.brand.brandPolicy.visibility) || 'EXTERNAL',
      publishState: (after.brand.brandPolicy && after.brand.brandPolicy.publishState) || 'TESTING'
    };
  }

  /** STAGE 3 — the Desktop OAuth client; the id and secret are returned ONCE, at creation. */
  async function setupClient(facts, name) {
    const number = facts.projectNumber;
    if (!number) return refusal('incomplete', 'The project number is missing; run the project stage first.');

    const created = await createClient(number, `${name} Desktop Client`, facts.brandId || number);
    if (created.ok !== true) return created;
    const clientId = created.data && created.data.clientId;
    if (!clientId) return refusal('incomplete', 'Google did not return a client id.');
    const secret = (created.data.clientSecrets && created.data.clientSecrets[0] && created.data.clientSecrets[0].clientSecret) || null;
    return { ok: true, clientId, clientSecret: secret };
  }

  /** STAGE 4 — read the brand back, so "configured" means what Google says it means. */
  async function verifySetup(facts) {
    const number = facts.projectNumber;
    if (!number) return refusal('incomplete', 'The project number is missing; run the project stage first.');
    const brand = await getBrandInfo(number);
    if (brand.ok !== true || !brand.brand || !brand.brand.isBrandConfigured) {
      return refusal('validation', 'The OAuth configuration could not be verified.');
    }
    return { ok: true, verified: true };
  }

  /** STAGE — enable the Gmail API for the project; every mailbox read depends on it. */
  async function setupGmail(facts) {
    const number = facts.projectNumber;
    if (!number) return refusal('incomplete', 'The project number is missing; run the project stage first.');
    const result = await ensureGmailApi(number);
    if (result.ok !== true) return result;
    return { ok: true, gmailApiEnabled: true };
  }

  /** Runs one stage of the one-time setup (`project` / `gmail` / `branding` / `client` / `verify`). */
  async function runSetupStage(stage, context = {}) {
    const facts = (context && context.facts) || {};
    const name = typeof context.displayName === 'string' && context.displayName ? context.displayName : 'IFY';
    if (stage === 'project') return setupProject(facts, name);
    if (stage === 'gmail') return setupGmail(facts);
    if (stage === 'branding') return setupBranding(facts, name);
    if (stage === 'client') return setupClient(facts, name);
    if (stage === 'verify') return verifySetup(facts);
    return refusal(OPERATION_UNVERIFIED, `"${stage}" is not a verified Google operation.`);
  }

  return {
    /** TRUE only while the browser session is signed in — read live by the services. */
    get available() {
      return signedIn();
    },
    get reason() {
      return signedIn() ? null : consoleReason(session);
    },
    getAudience,
    setAudience,
    runSetupStage,
    /** The raw mechanism, for a test or a future verified operation. */
    request: (descriptor) => session.evaluateInPage(consoleRequest, descriptor),
    /** The session's own state (never a cookie or a token). */
    session: () => session.status()
  };
}
