# The Account page — content contract

The local cPanel's Account page (`/account`, `public/js/pages/account.js`) is **two tabs**, and each one
owns a different question. This is the specification the page and its tests hold to.

```
ACCOUNT  (public/js/pages/account.js)
│
├── Status   (default)   "is my IFY account healthy?"
│    ├── Authentication    the IFY account this client signed in as
│    └── Account Status    the authorization as a whole
│
└── OAuth                "is Google set up, and who is allowed in?"
     ├── Google Account        the Google sign-in state + Connect / Reconnect / Disconnect / Sign out
     ├── OAuth Configuration   the one-time setup (Configure OAuth) + the manual fallback
     └── Audience Management   the repeatable test-user list (Add / Current / Results / Activity)
```

There is **no third tab**. The old top-level `Authentication` / `Agency` / `Status` sections are gone, and so
is the **Gmail Connections** panel: a mailbox is connected **per profile, on the Profiles page**, where the
profile lives. The Account page never reads, connects or disconnects a Gmail account.

## The two responsibilities stay apart

- **Status** is IFY ACCOUNT state only: Authentication + Account Status.
- **OAuth** owns the Google sign-in (the `Google Account` panel), the one-time configuration and the audience.
- Connecting/disconnecting a **mailbox** belongs to **Profiles**, on the profile's own card.

## Where the data comes from

| Panel | Source |
| --- | --- |
| Authentication, Account Status | `GET /api/auth` → `account` (via `core/state.js`) |
| Google Account | `GET /api/agency/oauth/session`; Connect = `POST …/session/connect`, `…/session/verify`, `…/session/disconnect` |
| OAuth Configuration | `GET /api/agency/oauth`; Configure = `POST /api/agency/oauth/configure`; progress = `GET /api/agency/oauth/configure/status`; Update = `PUT /api/agency/oauth`, Remove = `DELETE /api/agency/oauth` |
| Audience Management | `GET /api/agency/oauth/audience`, `…/audience/add`, `…/audience/remove`, `GET /api/agency/oauth/activity` |

The audience and setup responses are **structured** (`ok`/`error`/`message`) and always answer 200, so the
page renders a refusal instead of unwrapping an HTTP failure.

## Rules

- Every field is one the server actually returns. Where nothing is published, the panel says
  `Unavailable` — it never invents a number (a count is `null`, not `0`, when the console is unreachable).
- **No secret is ever rendered.** The access key is never displayed, and the Google client secret is shown
  only as `Stored on this machine` / `Not stored`.
- The page starts **no timer**; the tab it shows is re-read only when it becomes active.
- `Status` is the tab that opens first.
- **There is no "account unavailable" screen.** Every field says `Unavailable` when the server published
  nothing, so the page renders its sections regardless of a missing account document.
- **`OAuth Configuration` is synchronised with the Google Account**: while the session is not authenticated
  the primary action is **Connect Google Account** (not Configure), and the section states the session.
- **Disconnecting the Google account resets everything it authorized**: the audience test users are emptied
  and every profile's Gmail connection is disconnected (confirmed explicitly), so a reconnect starts fresh.
  `Sign out and forget` additionally removes the saved sign-in.

## The console boundary (a real browser session)

Audience management and the automatic setup both need a **signed-in Google Cloud Console session** — the
privileged operations are not public Google APIs. IFY now provides one: the operator signs in to Google
**once** in a headed Chrome window IFY opens (`google-console-session.md`), and the transport
(`src/gmail/console.js` → `createBrowserConsoleTransport`) makes each request **inside that authenticated
page** (SAPISIDHASH + `fetch` in the console's own Origin), returning only the response body to Node.

The per-operation request definitions are **verified**: they were extracted from the standalone OAuth
workspace (`/oauth`) and are in `GOOGLE_CONSOLE_ENDPOINTS` (see `docs/google-console-api-extraction.md`). The
session, the browser, the hash and the read-back verification are real, and the operations now drive them.
The OAuth tab shows the session state (`Google Account` panel) with Connect / Reconnect / Disconnect and a
full sign-out.

- `src/gmail/setup.js` — the four stages (`project → branding → client → verify`), persisted and resumable;
  the client secret goes straight to the existing sealed agency store and appears in no record or status.
- `src/gmail/audience.js` — the whole-list read-modify-write, de-duplication, the 100-account cap,
  serialised operations, and read-back verification (a `200` is never trusted).

## What is pinned, and where

- `test/unit/account-page.test.js` — the page's **shape** (exactly two tabs, Status first, the section
  titles, the endpoints, no secret rendered) as a source contract, no browser.
- `test/unit/audience.test.js`, `test/unit/oauth-setup.test.js` — the two services' rules.
- `test/integration/cpanel-shell.test.js` §[4] — the two tabs **in real Chrome**: order, default, the
  sections inside each tab, the Profile ID in Authentication, and Owner Status under Account Status.
