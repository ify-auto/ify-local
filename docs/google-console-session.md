# The Google Console browser session

IFY performs Google Cloud OAuth configuration and audience management through an **authenticated browser
session** — the operator signs in to Google **once**, in a Chrome window IFY opens, and later operations
reuse that sign-in. IFY never sees a Google password, and no cookie or token ever reaches Node.

```
operator clicks Connect / Configure OAuth
        |
        v
createConsoleSession.connect()
        |-- verify()  -->  Playwright on the profile: navigate, classify
        |                  authenticated -> done (NO sign-in window at all)
        v
   not signed in
        |
        v
console-browser.signIn()  -->  PLAIN Chrome (spawn): no CDP, no automation switch
        |                     --user-data-dir=data/google-console/profile/ --new-window <console>
        |                     the operator signs in; Google accepts an UNCONTROLLED browser
        v
"I've signed in" -> verify()  -->  closeSignIn() (free the profile) -> Playwright on the SAME profile
        |                           the session cookies are already there -> no sign-in page -> authenticated
        v
createBrowserConsoleTransport -->  request made BY THE PAGE (SAPISIDHASH + fetch, in the page's Origin)
        |                         only the RESPONSE BODY returns to Node
        v
setup.js / audience.js       -->  consumed UNCHANGED (same transport interface)
```

> **Why two phases?** Google's sign-in refuses a software-controlled browser (*"Couldn't sign you in. This
> browser or app may not be secure"*). The API endpoints are not subject to that check, so only the SIGN-IN
> must be a plain browser. See `../../docs/google-console-auth-architecture.md`.

## The pieces

| File | Responsibility |
| --- | --- |
| `src/gmail/console-browser.js` | **Two phases.** `signIn()` — a PLAIN Chrome (`spawn`, no CDP/automation) for the operator to sign in; `open()` — a Playwright persistent context on the SAME profile for the operations. One owner of the profile at a time; external-closure detection, `close` (keeps the profile) and `reset` (removes it, ends both). |
| `src/gmail/console-session.js` | The state machine: `none` / `authenticating` / `authenticated` / `expired`. Probes first, opens the plain sign-in window only when needed, and exposes the one door to the page (`evaluateInPage`). |
| `src/gmail/console.js` | The transport for `setup.js`/`audience.js`: `available`/`reason`, `getAudience`, `setAudience`, `runSetupStage`; and the in-page request mechanism (`consoleRequest`) with SAPISIDHASH. |

## The login experience

`Connect Google Account` (or `Configure OAuth` with no session) first **probes** the profile with Playwright
— if it already holds a Google session, there is no sign-in at all. Otherwise IFY opens a **plain** Chrome
window (nothing controlling it) on the dedicated profile, navigates to the console, and shows:
*"Complete Google sign-in in the Chrome window opened by IFY."*

The operator signs in directly — password, MFA, security checks, any challenge are Google's, handled in
Google's own page, in a browser that is not software-controlled. IFY **does not** ask for a password and
**does not** automate MFA or a CAPTCHA. When the operator presses **I've signed in**, IFY closes that window,
re-opens the SAME profile under Playwright (**headless** — the operator never sees it, so Configure OAuth
opens no window) and reads where the page landed.

## Security

- The profile lives under IFY's private data directory (`data/google-console/profile/`), never the
  operator's own Chrome profile, and nothing is copied from it.
- The `SAPISIDHASH` is computed **inside the console page**; only the response body returns to Node. No
  cookie, token or header is stored in the database, returned by an API, or written to a log.
- There is no CDP endpoint to expose: IFY launches the browser itself and never accepts a debugging URL from
  a caller. (Attaching to an already-running automation Chrome over CDP is not enabled in this build.)
- Every operation is authorised through the existing IFY account and serialised against the single context.

## The verified API layer

`GOOGLE_CONSOLE_ENDPOINTS` is now **populated** with the registry extracted from the standalone OAuth
workspace (`/oauth`): the three `clients6` / `cloudconsole-pa` hosts, the public Console API key, the Console
client version, and the six persisted `querySignature` values. `console.js` performs the real operations —
create project → poll → name → verify, `CreateBrandInfo` → poll → read back, create the Desktop client, and
the trusted-user-list read/write. The extraction and its evidence are in
[`../../docs/google-console-api-extraction.md`](../../docs/google-console-api-extraction.md).

## Lifecycle

- **First use:** launch → sign in → verify → operate.
- **Later use:** reuse the profile → verify → operate (no second sign-in).
- **Expired:** a sign-in page after a confirmed sign-in is reported as `expired`; the operator reconnects and
  the resumable setup state is untouched.
- **Closure:** IFY may close Chrome after an operation (the profile keeps the sign-in) or leave it open. A
  browser the operator closes is detected; the next operation reopens the same profile.
- **Disconnect** closes the browser; **Sign out and forget** also removes the profile. Neither touches stored
  OAuth credentials or audience membership.

## Where it is verified

- `test/unit/console-session.test.js` — the state machine (mock browser).
- `test/unit/console-transport.test.js` — the transport interface + the real SAPISIDHASH (no browser).
- `test/integration/console-browser.test.js` — **real Chrome**: discovery, launch, reuse, no duplicate
  launches, the mutex, external closure, `close` vs `reset`, and the session states (against a local server,
  never Google).
- No test claims a real Google Cloud operation passed — none was performed.
