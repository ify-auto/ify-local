/**
 * Unit test: THE BROWSER CONSOLE TRANSPORT — the REAL Google operations, with the page stubbed.
 *
 * The authenticated PAGE is faked (a `session.evaluateInPage` that records every descriptor and answers as
 * Google does); the transport's own work is what is under test: the exact endpoints, methods, query
 * parameters, GraphQL envelopes, `querySignature` values and payloads EXTRACTED from the standalone OAuth
 * workspace, the polling, and the read-back verification. No browser and no network.
 *
 * Run with: node test/unit/console-transport.test.js
 */

import { createHash } from 'node:crypto';

import {
  createBrowserConsoleTransport,
  consoleRequest,
  GOOGLE_CONSOLE_ENDPOINTS,
  CONSOLE_UNAVAILABLE,
  OPERATION_UNVERIFIED
} from '../../src/gmail/console.js';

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

const quiet = { info() {}, warn() {}, problem() {} };
const PROJECT_NUMBER = '999888777';
const PROJECT_ID = 'ify-oauth-12345678';

/** A stub of the authenticated Console page: it records descriptors and answers as Google does. */
function googlePage({ configured = true, rejectSignature = false, gmailDisabled = false } = {}) {
  const calls = [];
  let trusted = [];
  let brandConfigured = configured;
  let serviceEnabled = !gmailDisabled;
  const ok = (data) => ({ ok: true, result: { status: 200, ok: true, text: JSON.stringify(data) } });

  const evaluate = async (fn, descriptor) => {
    calls.push(descriptor);
    const url = descriptor.url;
    const body = descriptor.body ? JSON.parse(descriptor.body) : null;

    if (url.includes('batchGraphql')) {
      if (rejectSignature) {
        return ok([{ results: [{ errors: [{ message: 'QUERY_SIGNATURE_NOT_FOUND' }] }] }]);
      }
      const op = body.operationName;
      if (op === 'GetBrandInfo') {
        return ok([{ results: [{ data: { getBrandInfo: { isBrandConfigured: brandConfigured, brand: { brandId: PROJECT_NUMBER, displayName: 'IFY' }, brandPolicy: { visibility: 'EXTERNAL', publishState: 'TESTING' } } } }] }]);
      }
      if (op === 'CreateBrandInfo') {
        brandConfigured = true;
        return ok([{ results: [{ data: { createBrandInfo: { name: 'operations/flow/abc', done: false } } }] }]);
      }
      if (op === 'GetOperation') return ok([{ results: [{ data: { getOperation: { name: 'operations/flow/abc', done: true } } }] }]);
      if (op === 'GetTrustedUserList') return ok([{ results: [{ data: { getTrustedUserList: { userAccount: [...trusted] } } }] }]);
      if (op === 'SetTrustedUserList') {
        trusted = [...body.variables.trustedUserList];
        return ok([{ results: [{ data: { setTrustedUserList: { trustedUserList: { userAccount: [...trusted] } } } }] }]);
      }
      if (op === 'GetUserStats') return ok([{ results: [{ data: { getUserStats: { userCount: trusted.length, userLimit: 100 } } }] }]);
    }

    if (url.includes('serviceusage')) {
      if (descriptor.method === 'POST') {
        serviceEnabled = true;
        return ok({ name: 'operations/acat.1' });
      }
      return ok({ state: serviceEnabled ? 'ENABLED' : 'DISABLED' });
    }
    if (url.includes('/projects?key=')) return ok({ name: 'operations/create_project.global.1' });
    if (url.includes('/operations/')) return ok({ done: true, response: { name: `projects/${PROJECT_NUMBER}`, projectId: PROJECT_ID, state: 'ACTIVE' } });
    if (url.includes(':getIamPolicy')) return ok({ bindings: [{ role: 'roles/owner', members: ['user:admin@example.test'] }] });
    if (url.includes('/clients?key=')) return ok({ clientId: 'abc.apps.googleusercontent.com', clientSecrets: [{ clientSecret: 'GOCSPX-secret' }] });
    if (url.includes(`/projects/${PROJECT_ID}`)) {
      if (descriptor.method === 'PATCH') return ok({ projectId: PROJECT_ID, displayName: 'IFY' });
      return ok({ projectId: PROJECT_ID, name: `projects/${PROJECT_NUMBER}`, displayName: 'IFY' });
    }
    return ok({});
  };

  return { evaluate, calls, trusted: () => trusted };
}

/** A fake session with exactly the surface the transport uses. */
function fakeSession({ authenticated, evaluate, message = 'Sign in to Google to continue.' } = {}) {
  return {
    isAuthenticated: () => authenticated === true,
    async ensureAuthenticated() {
      return authenticated === true
        ? { ok: true, state: 'authenticated' }
        : { ok: false, error: 'console_not_authenticated', message, state: 'none' };
    },
    evaluateInPage: (fn, arg) => (evaluate ? evaluate(fn, arg) : Promise.resolve({ ok: true, result: { status: 200, ok: true, text: '{}' } })),
    status: () => ({ state: authenticated === true ? 'authenticated' : 'none', message })
  };
}

// ------------------------------------------------------------------ [1] the live interface
section(1, 'available and reason follow the session, live');

const offline = createBrowserConsoleTransport({ session: fakeSession({ authenticated: false, message: 'Sign in to Google to continue.' }), log: quiet });
check(offline.available === false, 'an unsigned session is not available');
check(offline.reason === 'Sign in to Google to continue.', 'and its reason is the session sentence', String(offline.reason));

const page = googlePage();
const transport = createBrowserConsoleTransport({ session: fakeSession({ authenticated: true, evaluate: page.evaluate }), projectNumber: () => PROJECT_NUMBER, log: quiet });
check(transport.available === true, 'a signed-in session IS available');
check(transport.reason === null, 'with no reason');

// ------------------------------------------------------------------ [2] unauthenticated
section(2, 'an unauthenticated session refuses with the session sentence');

const refusal = await offline.getAudience();
check(refusal.ok === false && refusal.error === CONSOLE_UNAVAILABLE, 'getAudience refuses console_unavailable', JSON.stringify(refusal.error));
check(String(refusal.message).includes('Sign in'), 'and carries the sentence the page shows', String(refusal.message));

/** The recorded descriptor whose JSON body carries a given GraphQL operation. */
const forOperationOn = (pg, op) => pg.calls.find((call) => call.body && call.body.includes(`"operationName":"${op}"`));

// ------------------------------------------------------------------ [3] the audience, read
section(3, 'the audience is read through the verified GraphQL GetTrustedUserList envelope');

const noProject = createBrowserConsoleTransport({ session: fakeSession({ authenticated: true, evaluate: page.evaluate }), projectNumber: () => null, log: quiet });
check((await noProject.getAudience()).error === 'project_not_configured', 'with no project, the audience is refused (never a guessed project)');

const readOne = await transport.getAudience();
check(readOne.ok === true && Array.isArray(readOne.emails), 'with a project, the list is read');
const listCall = forOperationOn(page, 'GetTrustedUserList');
check(Boolean(listCall), 'the call used operationName GetTrustedUserList');
check(listCall.url === `${GOOGLE_CONSOLE_ENDPOINTS.gqlHost}/${GOOGLE_CONSOLE_ENDPOINTS.oauthSchema}?key=${GOOGLE_CONSOLE_ENDPOINTS.apiKey}&prettyPrint=false`, 'at the verified endpoint', listCall.url);
const listBody = JSON.parse(listCall.body);
check(listBody.querySignature === GOOGLE_CONSOLE_ENDPOINTS.signatures.GetTrustedUserList, 'with the EXACT persisted signature');
check(listBody.variables.projectNumber === PROJECT_NUMBER, 'and the project number');
check(listBody.requestContext.clientVersion === GOOGLE_CONSOLE_ENDPOINTS.clientVersion, 'and the Console client version in the request context');
check(listCall.headers['Content-Type'] === 'application/json', 'and a JSON content type');

// ------------------------------------------------------------------ [4] the audience, written
section(4, 'the audience is written as a whole list, then READ BACK');

const written = await transport.setAudience({ emails: ['a@x.com', 'b@x.com'] });
check(written.ok === true, 'the write succeeds');
const setCall = forOperationOn(page, 'SetTrustedUserList');
check(Boolean(setCall) && JSON.parse(setCall.body).variables.trustedUserList.join(',') === 'a@x.com,b@x.com', 'the WHOLE list is submitted', setCall && String(setCall.body));
check(page.trusted().join(',') === 'a@x.com,b@x.com', 'and Google holds it');
check(written.emails.join(',') === 'a@x.com,b@x.com', 'and the return is the READ-BACK list', JSON.stringify(written.emails));

// ------------------------------------------------------------------ [5] the project stage
section(5, 'the project stage creates, polls, names and verifies (and REUSES when one is recorded)');

const project = await transport.runSetupStage('project', { facts: {} });
check(project.ok === true && project.projectId === PROJECT_ID, 'the project is created and read back', JSON.stringify(project));
check(project.projectNumber === PROJECT_NUMBER, 'with its number');
const createCall = page.calls.find((call) => call.url.includes('/projects?key=') && call.method === 'POST');
check(Boolean(createCall), 'a POST to /v3/projects was made');
check(JSON.parse(createCall.body).projectId.startsWith('ify-oauth-'), 'with a generated project id', createCall.body);
check(Boolean(page.calls.find((call) => call.url.includes('/operations/'))), 'the operation was polled');
const patchCall = page.calls.find((call) => call.method === 'PATCH');
check(Boolean(patchCall) && patchCall.url.includes('updateMask=displayName'), 'and the display name was set with updateMask=displayName', patchCall && patchCall.url);

const reused = await transport.runSetupStage('project', { facts: { projectId: PROJECT_ID, projectNumber: PROJECT_NUMBER } });
check(reused.ok === true && reused.projectId === PROJECT_ID, 'a recorded project is REUSED (no new create)');
const creates = page.calls.filter((call) => call.url.includes('/projects?key=') && call.method === 'POST').length;
check(creates === 1, 'and no second project was ever created', String(creates));

// ------------------------------------------------------------------ [6] the branding stage
section(6, 'the branding stage resolves the support email, creates the brand, polls, then reads it back');

const brandPage = googlePage({ configured: false });
const brandTransport = createBrowserConsoleTransport({ session: fakeSession({ authenticated: true, evaluate: brandPage.evaluate }), projectNumber: () => PROJECT_NUMBER, log: quiet });
const brand = await brandTransport.runSetupStage('branding', { facts: { projectId: PROJECT_ID, projectNumber: PROJECT_NUMBER } });
check(brand.ok === true && brand.applicationName === 'IFY', 'the brand is created and verified', JSON.stringify(brand));
check(brand.visibility === 'EXTERNAL' && brand.publishState === 'TESTING', 'EXTERNAL / TESTING, read back');
const iam = brandPage.calls.find((call) => call.url.includes(':getIamPolicy'));
check(Boolean(iam) && iam.method === 'POST', 'the support email came from the project IAM policy');
const createBrand = forOperationOn(brandPage, 'CreateBrandInfo');
const brandVars = JSON.parse(createBrand.body).variables.request;
check(brandVars.visibility === 'EXTERNAL' && brandVars.publishState === 'TESTING', 'CreateBrandInfo asked for EXTERNAL / TESTING', String(createBrand.body));
check(brandVars.supportEmail === 'admin@example.test', 'with the resolved support email');
check(brandVars.projectNumber === PROJECT_NUMBER, 'and the project number');
check(Boolean(forOperationOn(brandPage, 'GetOperation')), 'and the flow operation was polled');

// ------------------------------------------------------------------ [7] the client stage
section(7, 'the client stage creates the Desktop client and returns the id + secret once');

const client = await transport.runSetupStage('client', { facts: { projectId: PROJECT_ID, projectNumber: PROJECT_NUMBER } });
check(client.ok === true && client.clientId === 'abc.apps.googleusercontent.com', 'the client id is returned', JSON.stringify(client));
check(client.clientSecret === 'GOCSPX-secret', 'and the secret from clientSecrets[0]');
const clientCall = page.calls.find((call) => call.url.includes('/clients?key='));
check(clientCall.url === `${GOOGLE_CONSOLE_ENDPOINTS.clientHost}/clients?key=${GOOGLE_CONSOLE_ENDPOINTS.apiKey}`, 'at the verified client endpoint', clientCall.url);
const clientBody = JSON.parse(clientCall.body);
check(clientBody.type === 'NATIVE_DESKTOP' && clientBody.authType === 'SHARED_SECRET', 'with NATIVE_DESKTOP / SHARED_SECRET', String(clientCall.body));
check(clientBody.brandId === PROJECT_NUMBER && clientBody.projectNumber === PROJECT_NUMBER, 'and the brand + project numbers');

// ------------------------------------------------------------------ [8] verify + failure modes
section(8, 'verify reads the brand back, and failures are classified, never faked');

check((await transport.runSetupStage('verify', { facts: { projectNumber: PROJECT_NUMBER } })).ok === true, 'verify passes when the brand is configured');

const unconfigured = createBrowserConsoleTransport({ session: fakeSession({ authenticated: true, evaluate: googlePage({ configured: false }).evaluate }), log: quiet });
const notReady = await unconfigured.runSetupStage('verify', { facts: { projectNumber: PROJECT_NUMBER } });
check(notReady.ok === false, 'and REFUSES when the brand is not configured', JSON.stringify(notReady));

const stale = createBrowserConsoleTransport({ session: fakeSession({ authenticated: true, evaluate: googlePage({ rejectSignature: true }).evaluate }), projectNumber: () => PROJECT_NUMBER, log: quiet });
const signature = await stale.getAudience();
check(signature.ok === false && signature.error === 'query_signature_not_found', 'a changed signature is reported, not retried', JSON.stringify(signature.error));

const nowhere = createBrowserConsoleTransport({ session: fakeSession({ authenticated: true, evaluate: page.evaluate }), log: quiet });
check((await nowhere.runSetupStage('teleport', {})).error === OPERATION_UNVERIFIED, 'an unknown stage refuses operation_unverified');

// ------------------------------------------------------------------ [9] the registry matches the source
section(9, 'the registry is byte-for-byte the standalone source (endpoints, signatures, payloads)');

check(GOOGLE_CONSOLE_ENDPOINTS.apiKey === 'AIzaSyCI-zsRP85UVOi0DjtiCwWBwQ1djDy741g', 'the public Console API key');
check(GOOGLE_CONSOLE_ENDPOINTS.crmHost === 'https://cloudresourcemanager.clients6.google.com/v3', 'the CRM host');
check(GOOGLE_CONSOLE_ENDPOINTS.clientHost === 'https://clientauthconfig.clients6.google.com/v1', 'the client host');
check(GOOGLE_CONSOLE_ENDPOINTS.gqlHost === 'https://cloudconsole-pa.clients6.google.com/v3/entityServices', 'the GraphQL host');
check(GOOGLE_CONSOLE_ENDPOINTS.clientVersion === 'boq_cloud-boq-console-web_20261203.07_p1', 'the Console client version');
check(GOOGLE_CONSOLE_ENDPOINTS.oauthSchema === 'OauthEntityService/schemas/OAUTH_GRAPHQL:batchGraphql', 'the OAuth schema path');
check(GOOGLE_CONSOLE_ENDPOINTS.operationsSchema === 'OperationsEntityService/schemas/OPERATIONS_GRAPHQL:batchGraphql', 'the operations schema path');
check(
  GOOGLE_CONSOLE_ENDPOINTS.signatures.CreateBrandInfo === '2/Dw5FvjddGnbXz7Cf+AjErbKQIFNnr3XSYhR1UzkvRFA=',
  'the CreateBrandInfo signature'
);
check(GOOGLE_CONSOLE_ENDPOINTS.signatures.GetBrandInfo === '2/xSoJGnOUwNDx+ZUIk0tSYLFHOQA0/IiIuV9yrXv4rW4=', 'the GetBrandInfo signature');
check(GOOGLE_CONSOLE_ENDPOINTS.signatures.GetOperation === '2/Ckt9dpgk/IIsXFYcEEDY7Uxc0OpjWlswYg9/L6Tunxs=', 'the GetOperation signature');
check(
  GOOGLE_CONSOLE_ENDPOINTS.signatures.GetTrustedUserList === '2/MOTEiszs0jB3+r4gNdOqOHc6zxU1rHoLGwOZgzGJWNo=',
  'the GetTrustedUserList signature'
);
check(
  GOOGLE_CONSOLE_ENDPOINTS.signatures.SetTrustedUserList === '2/7gA8JWHyqFx3hPWBgvLvbsZAwIBEI2HTpajRUpYPVZM=',
  'the SetTrustedUserList signature'
);
check(GOOGLE_CONSOLE_ENDPOINTS.signatures.GetUserStats === '2/4eUSKdy2D5JnFTzTkRhhmKwQIm5qk6hZchUMkm1jJEU=', 'the GetUserStats signature');
check(GOOGLE_CONSOLE_ENDPOINTS.desktopClient.type === 'NATIVE_DESKTOP', 'the Desktop client type');
check(GOOGLE_CONSOLE_ENDPOINTS.desktopClient.authType === 'SHARED_SECRET', 'and its auth type');
check(GOOGLE_CONSOLE_ENDPOINTS.credentialsTemplate.redirect_uris.join(',') === 'http://localhost', 'the installed-app credentials envelope');

// ------------------------------------------------------------------ [10] the hash mechanism
section(10, 'consoleRequest builds SAPISIDHASH from a cookie it NEVER returns');

const realDocument = globalThis.document;
const realFetch = globalThis.fetch;
const realLocation = globalThis.location;
globalThis.location = { origin: 'https://console.cloud.google.com' };
globalThis.document = { cookie: 'OTHER=1; SAPISID=THE-SECRET; TAIL=2' };
let captured = null;
globalThis.fetch = async (url, init) => {
  captured = { url, init };
  return { ok: true, status: 200, text: async () => '{"ok":true}' };
};

try {
  const answer = await consoleRequest({ url: 'https://console.cloud.google.com/x' });
  const authorization = captured.init.headers.Authorization ?? '';
  const parsed = /^SAPISIDHASH (\d+)_([0-9a-f]{40})$/.exec(authorization);
  check(parsed !== null, "the Authorization header has Google's shape", authorization);
  const seconds = parsed?.[1];
  const expected = createHash('sha1').update(`${seconds} THE-SECRET https://console.cloud.google.com`).digest('hex');
  check(parsed?.[2] === expected, 'and the hash is SHA-1 of "<seconds> <sapisid> <origin>", lower-case');
  check(captured.init.headers['X-Goog-AuthUser'] === '0', 'and the X-Goog-AuthUser header the Console sends');
  check(captured.init.credentials === 'include', 'the request carries the page session');
  check(!JSON.stringify(answer).includes('THE-SECRET'), 'the cookie value is NOT returned to Node', JSON.stringify(answer));

  globalThis.document = { cookie: 'OTHER=1; TAIL=2' };
  await consoleRequest({ url: 'https://console.cloud.google.com/y' });
  check(captured.init.headers.Authorization === undefined, 'with no SAPISID cookie, no Authorization is invented');
} finally {
  globalThis.document = realDocument;
  globalThis.fetch = realFetch;
  globalThis.location = realLocation;
}

// ------------------------------------------------------------------ [11] the gmail stage
section(11, 'the gmail stage ENABLES the Gmail API for the project (and is a no-op when enabled)');

const gmailStage = await transport.runSetupStage('gmail', { facts: { projectNumber: PROJECT_NUMBER } });
check(gmailStage.ok === true && gmailStage.gmailApiEnabled === true, 'the stage reports the API enabled');
const serviceCall = page.calls.find((call) => call.url.includes('serviceusage'));
check(serviceCall.url.includes(`/projects/${PROJECT_NUMBER}/services/gmail.googleapis.com`), 'at the verified serviceusage endpoint', serviceCall.url);
check(serviceCall.method === 'GET', 'it read the service state first');
check(!page.calls.some((call) => call.url.includes(':enable')), 'and did NOT need to enable it');

const disabledPage = googlePage({ gmailDisabled: true });
const disabledTransport = createBrowserConsoleTransport({ session: fakeSession({ authenticated: true, evaluate: disabledPage.evaluate }), log: quiet });
const enabledNow = await disabledTransport.runSetupStage('gmail', { facts: { projectNumber: PROJECT_NUMBER } });
check(enabledNow.ok === true && enabledNow.gmailApiEnabled === true, 'a DISABLED API is enabled');
check(
  disabledPage.calls.some((call) => call.url.includes(':enable') && call.method === 'POST'),
  'via the :enable call',
  JSON.stringify(disabledPage.calls.map((c) => `${c.method} ${c.url}`))
);

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
