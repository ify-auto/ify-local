# The Account page — content contract

The local cPanel's Account page (`/account`, `public/js/pages/account.js`) is **two tabs**, and each one
owns a different question. This is the specification the page and its tests hold to.

```
ACCOUNT  (public/js/pages/account.js)
│
├── Status   (default)   "is my IFY account healthy?"
│    ├── THE CHAIN          this machine → main server → Google, as one drawn pipeline (the rail)
│    ├── Authentication     the IFY account this client signed in as (a ledger)
│    └── Account Status     the authorization as a whole (a ledger)
│
└── OAuth                "is Google set up, and who is allowed in?"
     ├── Audience Management  capacity band · add composer · roster of accounts · activity log
     ├── Google Account       the Google sign-in state + Connect / Reconnect / Disconnect / Sign out
     └── OAuth Configuration  the one-time setup (Configure OAuth) + the manual fallback
```

There is **no third tab**. The old top-level `Authentication` / `Agency` / `Status` sections are gone, and so
is the **Gmail Connections** panel: a mailbox is connected **per profile, on the Profiles page**, where the
profile lives. The Account page never reads, connects or disconnects a Gmail account.

## The composition (and why it is not a card grid)

Every other page in this panel is a collection of records. This one is the record of ONE authorization, so it
reads as a document:

- **The chain** is the page's one bright element and the reason it does not look like a dashboard. Three hops,
  in the order the authorization travels, each with a lamp; the connector between two hops is live only when
  both ends are, so the first break in the chain is visible without reading a word. On a wide window the chain
  is the **rail** down the left of the Status tab and the facts sit beside it; below `921px` the same markup
  becomes the horizontal chain again.
- **A ledger** — a label on the left, the fact on the right, one hairline between rows — states a panel's
  facts. It is denser and quieter than a card grid, and the values line up in one column.
- **The capacity band** states the audience's used/limit/remaining ONCE, over a hairline track that fills with
  the accent. The three oversized tiles it replaced said the same thing three times.
- **The roster** is a list of the accounts admitted to the OAuth application. Each row is the shared
  `components/select-row.js`: a real checkbox for the platform's keyboard and `aria-checked`, and a mark the
  stylesheet draws — never a browser-default checkbox. Rows reflow into columns on a wide panel.
- **The activity log** is one line per change (when · what · how many · the verdict), filtered with the shared
  dropdown.

## Motion

The page uses `core/motion.js` and nothing else: `enter()` stages the chain and the panels in reading order
(28ms apart, 360ms each, transform + opacity only), `flash()` marks the result of an audience operation, and
`afterExit()` gives the shared dialog and toast their exit. `prefers-reduced-motion: reduce` skips every one of
them — the content is already in its final state, and an exit happens at once.

## The two responsibilities stay apart

- **Status** is IFY ACCOUNT state only: the chain, Authentication + Account Status.
- **OAuth** owns the Google sign-in (the `Google Account` panel), the one-time configuration and the audience.
- Connecting/disconnecting a **mailbox** belongs to **Profiles**, on the profile's own card.

## Where the data comes from

| Panel | Source |
| --- | --- |
| The chain, Authentication, Account Status | `GET /api/auth` → `account` (via `core/state.js`), `GET /api/status` → the runtime, `GET /api/agency/oauth/session` → Google |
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

## Verified in a real browser

Captured from the real panel in Chrome (Playwright, the shipped `index.html` and stylesheets, the API answered
from a fixture with plausible values) at the three viewports this page is held to. They are here so the
composition can be reviewed without starting the runtime.

| File | What it shows |
| --- | --- |
| `docs/screenshots/account/status-1440x900.png` | the Status tab at the canonical width: the chain rail, Authentication and Account Status as ledgers |
| `docs/screenshots/account/status-1920x1080.png` | the same record at 1920 — the rail keeps its column, the ledgers take the room |
| `docs/screenshots/account/status-1280x800.png` | the same record at the narrowest supported width (still two ledger columns, a 240px rail) |
| `docs/screenshots/account/oauth-1440x900.png` | the OAuth tab: the audience workspace (capacity band, composer, roster, activity) above the two one-time Google panels |
| `docs/screenshots/account/oauth-1920x1080.png` | the roster reflowing into more columns as the panel widens |
| `docs/screenshots/account/oauth-1280x800.png` | the same workspace at 1280 |
| `docs/screenshots/account/dialog-1440x900.png` | the shared dialog opened from `OAuth Configuration → Update` (entrance, header, fields, footer) |
| `docs/screenshots/account/hover-1440x900.png` | the pointer resting on a ledger row: the hover tint, nothing moving |

Motion was measured in the same browser rather than judged from a still: the entrance runs `motion-enter` for
360 ms with a 28 ms stagger and clears its class; `flash()` marks a result; the dialog's layer leaves the stack
immediately while its surface fades over 180 ms; and with `prefers-reduced-motion: reduce` no class is applied,
the computed animation is `none`, and every exit happens at once.

## What is pinned, and where

- `test/unit/account-page.test.js` — the page's **shape** (exactly two tabs, Status first, the section
  titles, the endpoints, no secret rendered) **and its composition** (the dossier rail, the ledger, the
  capacity band, the roster built from the shared select row, the shared dropdown, the shared empty state,
  the shared motion helpers, and no raw button or native checkbox written by the page), as a source contract,
  no browser.
- `test/unit/motion.test.js` — the shared motion utilities: the stagger, the one-shot flash, the exit that
  runs exactly once, and the reduced-motion path that applies nothing.
- `test/unit/audience.test.js`, `test/unit/oauth-setup.test.js` — the two services' rules.
- `test/integration/cpanel-shell.test.js` §[4] — the two tabs **in real Chrome**: order, default, the
  sections inside each tab, the Profile ID in Authentication, and Owner Status under Account Status.
