# The client panel — UI/UX contract

The local server's control panel is a **vanilla, hash-routed, single-page surface over the local API**,
served from `public/` at `http://127.0.0.1:4319` (`LOCAL_PORT`). This document is the contract it holds
to: what the shell guarantees, what a page may say, and what no surface may do. Every rule below is
enforced by a named module — nothing here is aspirational.

Two sentences hold the whole thing up:

- **The runtime is the only authority.** The panel renders what the local API answers. It never invents a
  state, a count, a sentence or a number the runtime did not produce; where the runtime published nothing,
  the panel says `Unavailable` instead of guessing.
- **One implementation per idea.** One gate, one router, one dialog stack, one card shell, one tab strip,
  one gallery, one toast, one status badge, one focus ring. A page supplies *content*, never a colour, a
  size, a second wording or a second interaction pattern.

## 0. What owns what

| Concern | Module |
| --- | --- |
| The gate between sign-in and the shell | `public/index.html` (two roots) + `js/app.js` |
| The seven routes and the navigation | `js/core/router.js` (`ROUTES`), `js/components/nav.js` |
| The design system (the only source of colour, size, spacing, motion) | `css/tokens.css` |
| The shared vocabulary (elements, buttons, badges, fields) | `js/core/ui.js` |
| Status wording and headline numbers | `js/core/format.js` |
| Loading / empty / unavailable / error wording | `js/components/states.js` |
| Dialogs (all of them, including the stacking rule) | `js/core/dialog.js` |
| Page containers, record cards, metric rows | `js/components/card.js`, `js/components/card-shell.js` |
| Selectable rows (multi-select lists) | `js/components/select-row.js` |
| Galleries, capacity and pagination | `js/components/gallery.js`, `js/components/pagination.js` |
| Tabs | `js/components/tabs.js` |
| Motion (entrance, stagger, flash, exit) | `js/core/motion.js` (+ `.motion-*` in `css/components.css`) |
| Toasts | `js/core/notify.js` |
| Notification sound, unread count | `js/core/notifications.js`, `js/core/audio.js` |
| Session state (the one frontend copy) | `js/core/session-state.js` |

---

## 1. The gate: two roots, and one switch

`index.html` holds **two roots, and only one is ever visible**:

```
#app    the authenticated shell (starts hidden)
#login  outside it — Login, the restore spinner, or the connection-error screen
```

`js/app.js` is the only thing that switches between them, from the one snapshot `core/auth.js` reports:

| Auth state | Screen |
| --- | --- |
| `initializing` | the login card with **Restoring your session** and a spinner — never the shell |
| `unauthenticated` / `authenticating` | the form: the BLS key field, **Show/Hide**, **Sign in** (busy while signing in) |
| `offline` | **Cannot reach the server** — the reason in the server's own words, **Retry**, **Use a different key** |
| `authenticated` | `#app`, and the login root is hidden |

The rules that make the gate real:

- **No frame shows both.** The shell is hidden *before* the login screen appears and shown only after
  `authenticated`; there is no paint in which a protected page or the navigation is visible to a visitor.
- **A typed hash cannot paint a page.** `router.setGuard()` reads the same auth state; a blocked render
  clears the view and returns — no page, no title, no breadcrumb.
- **A device-identification failure is its own sentence** ("This device could not be identified", *no
  request was sent*), never the generic connection error.
- **The key is never rendered, logged or put in a URL.** The input keeps what the user typed across a
  failed attempt, is refocused and selected for the correction, and **Show/Hide** is a real toggle
  (`aria-pressed`, label `Show`/`Hide`).
- **Signing out is explicit and complete.** **Sign out** (top bar) removes the saved key, stops the shell,
  stops both streams, resets the store and clears the view: nothing of that session survives.

---

## 2. Shell anatomy

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ topbar 60px  [logo] IFY · Client Panel │ Dashboard   [runtime] [account] [Sign out] │
├──────────────┬───────────────────────────────────────────────────────────────┤
│ sidebar 240  │ content (#view, aria-live=polite)                             │
│  "Client"    │   page header → status strip → panels / galleries             │
│  7 nav items │                                                               │
│  footer:     │                                                               │
│  runtime id  │                                                               │
└──────────────┴───────────────────────────────────────────────────────────────┘
                                  toasts (bottom)   modal-root (above everything)
```

- **Top bar** — the shipped IFY logo tile plus the wordmark in type (`IFY` / `Client Panel`), the current
  route's title as the breadcrumb, and exactly two pills and one action:
  - `runtime <version>`, or **runtime offline** (tone changes; `title` carries the reason);
  - `account signed in` / `account <state>` / **account unknown** (`title` carries the profile id);
  - **Sign out** — the only action in the top bar. There is **no Refresh button** in the shell.
- The two pills are **two different facts** (the local runtime answered / the main server accepted the
  account), and the top bar reads **only** those two documents: a session or proxy write cannot reach it.
- **Sidebar** — rendered *from* `ROUTES`, so the navigation **is** the route table: seven entries, in
  order, nothing added. The active entry carries `.active` **and** `aria-current="page"`; each entry's
  `desc` is its tooltip. Notifications carries the unread badge (removed at zero; `aria-label` states the
  count).
- **Sidebar footer** states what the local process *is*: `Local runtime`, `<service> · <version>` and the
  **local** base URL. It never shows the main server's address — that named the wrong process.
  `<service>` and `<version>` come from `/api/status`, which reads `local/package.json` once
  (`src/version.js`): the version **is** the manifest ENGINE version a payload declares, so no surface
  writes one of its own.
- **Content** (`#view`) is the only scroller, starts at the top on every navigation, and is
  `aria-live="polite"` so a page swap is announced.
- **Toasts** and **`#modal-root`** live outside the shell layout. The layer scale is fixed
  (`--z-sticky: 20`, `--z-dropdown: 50`, `--z-modal: 60`, `--z-toast: 80`) so nothing guesses a z-index.

---

## 3. The route table is the navigation

Seven routes, one path each, no full reload. Order is part of the contract:

| # | Path | Title | Navigation group |
| --- | --- | --- | --- |
| 1 | `/dashboard` | Dashboard | Client |
| 2 | `/account` | Account | Client |
| 3 | `/profiles` | Profiles | Client |
| 4 | `/sessions` | Sessions | Client |
| 5 | `/proxies` | Proxies | Client |
| 6 | `/payload` | Payload | Client |
| 7 | `/notifications` | Notifications | Client |

- **A page cannot appear in the sidebar without being routable**, and cannot be routable without
  appearing there: `nav.js` iterates `ROUTES`.
- **A missing registration is loud, not blank**: a route with no page logs
  `[client] no page is registered for <path>` and renders *Page unavailable*.
- **Obsolete paths redirect to their new owner**, resolved *before* the guard and the render:
  `/variables` → `/profiles`, `/gmail` → `/profiles` (both are tabs of Profiles, not destinations). Any
  other unknown hash lands on `/dashboard`.
- **A navigation supersedes a slow render.** Every render takes a token; a page that finishes after a
  newer navigation is discarded instead of painting into a view it no longer owns.
- **A page that throws is a friendly state**, never a stack trace: `<Page> is unavailable` with
  **Try again**; the exception goes to the console for a developer.
- `#/dashboard` is the default hash; the router starts on load and on every `hashchange`.

---

## 4. Page anatomy

A page is **a header, then panels**. A panel holds **one subject**, so a page never repeats the same fact
in two panels, and an action lives in the header of the panel it acts on.

```
page-header   eyebrow · h1 title · one-sentence description · page actions
status-strip  (optional) the few numbers the page is about
panel(s)      panel-head (title · desc · actions) / panel-content / panel-footer
```

- `pageHeader()` — eyebrow (`Client`, `Runtime`, `Network`, `Delivery`), `h1`, a one-sentence `desc` that
  says what the page *is*, and the page-level actions.
- `panel()` — title, description, actions in its head; content; optional footer.
- `pageColumns()` / `column()` — the two-column body (`1fr 1fr`), collapsing to one column at `≤920px`.
  The header and the status strip stay outside the grid.
- `recordCard()` — **one record is one card**: icon, title, subtitle, status badge, labelled fields,
  actions. **A record never becomes a table row** on Dashboard, Profiles, Sessions, Proxies or
  Notifications. (The Payload page's stored-release list is a diagnostic table — `components/table.js` —
  because its rows are build artefacts, not records.)
- `metricRow()` — the headline numbers: label, value, sub-line, optional tone (`accent`/`alert`).
- Every page header carries an `eyebrow`, and the **page description is never a marketing sentence**: it
  states what the surface reads and what the buttons do.

---

## 5. Cards, galleries, pagination

### 5.1 The shared card shell

`components/card-shell.js` gives **Profiles, Sessions, Proxies and the Notifications inbox** one visual
identity:

```
HEADER   icon? · title · subtitle              badge(s)?
BADGES   the state words for this record
BODY     label over value, one divider per field
PROGRESS (Sessions) the payload's own progress
FOOTER   the record's actions, aligned to the end
```

Each region is optional and is a **slot**. A page supplies content; the shell supplies the rhythm — the
padding, the divider, the type hierarchy (title → subtitle → label → value), the hover border and the
focus ring — all from tokens (`--card-shell-*`). A page that invents its own card padding is a bug.

### 5.2 The gallery

`createCardGallery()` owns **the collection, the page, the capacity, the rendered column count, the pager,
clamping and the empty state** — and knows nothing about profiles, sessions or proxies.

| Rule | Behaviour |
| --- | --- |
| Capacity is **measured** | `columns × ROWS_PER_PAGE (2)`; columns come from the browser's resolved `grid-template-columns` |
| Never assumed | until the grid can be measured the capacity is **one column**, not a guess of six |
| Re-measured on layout change | a `ResizeObserver` on the grid — **never a timer** |
| Pager outside the grid | a sibling host; it never occupies a card slot |
| Targeted updates | `{ type: 'update', id }` / `{ type: 'add', id }` patch (or append) exactly one card |
| Stable rendering | a page may supply `signature(item)`: an unchanged signature keeps the existing node, so focus, scroll and open controls survive a re-read |
| Placeholders are not cards | a loading/empty placeholder is removed before cards are placed |
| Invalid pages are clamped | a shrinking collection or a narrower grid never leaves the gallery on a page that does not exist |
| `reveal(index)` | turns to the page holding a record and returns that card, so a page can point at one record |

### 5.3 Pagination

- Rendered only when `pages > 1`; otherwise the control is `null` and nothing is shown.
- **Previous / Next** are `disabled` at the ends, the middle is
  `Page <n> of <m> · <total> <label>` with `role="status"` and `aria-current="page"`, and the group is a
  `nav` labelled `Pages of <label>`.
- A list that is not a gallery uses `pageOf(items, page, PAGE_SIZE = 4)`; Dashboard's Recent Runs uses 3.
- **A page never grows an unbounded list.** Long collections are paged, not scrolled into infinity.

### 5.4 The tab strip is a section switch

`components/tabs.js` renders a **full-width strip on a hairline baseline**, not a floating pill box: the
selected tab is marked by a 2px accent rule under its label, by a heavier weight and by `aria-selected`.
Wide screens are canonical, so the strip scrolls horizontally instead of collapsing into a menu.
A page whose content is a single tab still renders one, so the structure of every tabbed page is the same.

---

## 6. Dialogs

**Every dialog in the panel goes through `core/dialog.js`** — `openModal`, `confirmModal`,
`confirmDelete`, `formModal`. No page builds its own overlay, its own close button or its own action row.

### 6.1 Structure and sizes

```
optional icon · h2 title · optional one-sentence desc            [close]
body — scrolls when it has to
footer — never scrolls: Cancel  [secondary]  Primary
```

- The **header and footer stay reachable** whatever the body contains; that is why the scroll is on the
  body.
- Sizes: default `460px`, `wide` `620px`, `auto` (measured by content, clamped — for a calendar),
  `full` (a **full-screen frame overlay**, still the same dialog with one close control and Escape).
- Focus moves to the **first real control** (or the dialog itself when it has none) — never to the page
  behind it.

### 6.2 The stack

- Dialogs are **layers, newest on top**. Opening a confirmation from inside the full-screen Manage view
  puts a small dialog **on top of** it; the Manage view stays mounted underneath with its category, page
  and scroll intact.
- A covered layer is made unreachable (`is-covered` + `aria-hidden`), not closed.
- **Escape, the backdrop and the close control dismiss only the topmost layer.** Every layer listens, and
  a lower one that is not on top does nothing — one key press never closes the stack.
- Closing a layer **restores focus** to the control that opened it, or into the layer beneath when that
  control is gone.

### 6.3 Forms

- `validate()` returning a string shows that sentence inline, focuses the first field and **sends
  nothing**.
- `run()` returning `false` is the documented *"nothing happened"*: the dialog stays open, keeps what the
  user typed, and **no error is invented** for a step that was simply not taken.
- A thrown failure keeps the dialog **open with the typed values** and shows a friendly sentence in the
  dialog's own error slot. The dialog closes only after the work succeeded.
- While a request is in flight the footer is **locked** (submit, cancel and the secondary action) and the
  submit label gains `…`: no duplicate submissions.
- A **secondary action** (e.g. *Clear*) shares the footer with the submit and can rename itself and post
  an inline message — so a two-step confirmation happens *inside* one dialog.
- `confirmDelete({ what })` states the consequence and what does **not** happen:
  *"<what> will be deleted. <detail> Nothing else is affected."*

**Native `alert()` / `confirm()` / `prompt()` are forbidden** — pinned by `test/unit/frontend.test.js`.

---

## 7. Wording and states

Nothing technical reaches the screen: **no endpoint paths, no HTTP verbs, no status codes, no exception
text**. That detail already exists in the runtime's log; the person in front of the panel gets a sentence
and a way forward.

| State | Component | Wording |
| --- | --- | --- |
| Loading | `loadingState(label)` | a spinner and one sentence (`Reading proxies…`) |
| Loading a list | `skeletonCards(n)` | placeholder cards, `aria-hidden` |
| Nothing exists yet | `emptyState({ title, message, action })` | what would create something |
| Not available now | `unavailableState({ … onRetry })` | *Unavailable* + **Try again** |
| Failure | `errorState({ title, message, onRetry })` | `role="alert"` + a sentence |

`errorFor(error, what)` keeps the failures apart, because *"try again"* is wrong advice for some of them:

| Cause | Sentence |
| --- | --- |
| `NetworkError` (temporary) | **Connection unavailable** — "Could not reach <what>. Check the connection, then try again." + **Try again** |
| `401` / `403` | **Not allowed** — "<what> is not available to this account." |
| `404` | **Not found** — "<what> does not exist any more." |
| anything else | **Unavailable** — "<what> could not be loaded. Try again." |

The **temporary** case is the only one whose *sentence* says a retry will help; the others offer the same
control, but they describe a condition that clicking cannot change.

A message that *looks* like a programming error (`is not defined`, `Cannot read…`, `TypeError`, a stack
frame) is **replaced**, never shown.

### 7.1 Status vocabulary

- A badge **always carries its word** (`badge()` / `statusBadge()`): a tone, a dot and text. **State is
  never conveyed by colour alone.**
- Identifiers are translated once, in `core/format.js`: `signed_in` → *Signed in*, `no_payload` →
  *No payload*, `delete` → *Delete when done*, `selected` → *Default*. An unknown identifier is made
  readable (`some_state` → *Some state*) rather than shown raw, so a new server value degrades into words
  instead of underscore soup. The one browser-specific translation lives in `components/browser-status.js`:
  the backend's `headful` is shown as **Headed**.
- Tone is a table (`ok/ready/completed → success`, `running/open → running`, `starting/pending → warning`,
  `failed/error/blocked → error`, `stopped/closed/signed_out → idle`); an unknown label falls back to
  `idle`, never to a tone a page chose.

### 7.2 Missing values

- A field the server did not publish says **`Unavailable`**; a key/value cell with nothing shows a muted
  **—**; a count that could not be read is `null`, **never `0`**.
- A browser the server did not report reads **"not reported"** — *closed* would be a claim the server did
  not make.
- Counts and lists use `plural()`: "1 session", "3 sessions".

---

## 8. Feedback: toasts, inline errors, sound, unread

- **A toast is the result of an ACTION**, never of a page load (`6000 ms`, click to dismiss,
  `role="status"`, `role="alert"` for errors). A page states its own loading / empty / error condition
  **inline**; a failure is never reported by a toast alone.
- `failed(action, error)` keeps the two cases apart: **"the local runtime did not answer"** versus the
  server's own refusal sentence.
- **Sounds are five logical names** — `notification`, `notice`, `error`, `warning`, `success`
  (`core/audio.js`). The payload names a *sound*, never a file or a URL; there is no sixth, and an unknown
  name plays nothing (it is not an error and never blocks the update it arrived with).
  - Every progress event that names a shipped sound is heard — a repeated status is a second event, not a
    duplicate.
  - Bookkeeping frames (`silent: true`) update the card and play nothing. **Rendering never plays
    anything.**
  - Blocked autoplay is **queued once** and primed by the first gesture; a second blocked attempt never
    starts a retry loop.
- **The unread count is shared** between the sidebar, the Notifications page and every API answer
  (`setUnread`), and is patched in place. One receipt = one sound, tracked by notification id.

---

## 9. The design system

`css/tokens.css` is the **single source of truth** for the visual identity: "a brand change is a change to
this file alone". A component reads a token; it never invents a hex, a radius or a gap.

- **Brand.** IFY is the parent brand; BLSIFY is one product inside the family (beside TLSIFY and VFSIFY).
  The console is branded **IFY** — navy dominant, waypoint teal the restrained accent, dark surfaces
  navy-tinted rather than neutral grey, so the shell reads as IFY rather than a generic console. Product
  accents exist as tokens (`--product-blsiy`, `--product-tlsify`, `--product-vfsify`); the platform is
  never renamed to a product. The palette is `assets/brand/KIT.md`, byte-for-byte.
- **Type.** `Inter` for UI, `JetBrains Mono` for machine-generated values (`.mono`). One scale —
  `10 / 11 / 12 / 13 / 14 / 15 / 18 / 20 / 24px` — one set of weights (400 / 500 / 600, and no heavier)
  and three line heights (tight 1.25 / normal 1.5 / loose 1.65). No component invents a size, and
  **hierarchy comes from size and colour, not from weight**.
- **The label role.** `--label-size` / `--label-weight` / `--label-tracking` / `--label-color` are stated
  once and used by every micro-label: a field label, a metric caption, a table header, a nav section, a
  card's field name, a page eyebrow. Sentence case, 11px, 500, no tracking, the muted step. **Uppercase is
  reserved for the status badge** (a chip whose word is a state) — never for a label, and never with wide
  tracking.
- **Space.** A 4px grid (`--space-1 … --space-16`). Page gap 20px, section gap 24px, content padding 32px.
- **Radius.** 6 / 8 / 12 / 16 / pill / circle — controlled rounding, not SaaS pills.
- **Semantic states.** Each state answers three questions, so nothing mixes them up: `--<state>` (the
  readable text colour), `--<state>-soft` (a translucent surface) and `--<state>-line` (a translucent
  border). Soft and line are **derived** from the text tone with `color-mix`, never a second hex that could
  drift. `danger` is an alias of `error`.
- **Elevation.** Four navy-tinted levels (0 → 3) plus a shadow ladder; `--glow` means **activity**, not
  decoration.
- **Motion.** `120 / 180 / 240 / 360 ms` on one easing pair, one spin cadence (`720 ms`) and one shimmer
  (`1.4s`), so two indicators never beat at different speeds. Motion signals activity and nothing else;
  `prefers-reduced-motion: reduce` stills every animation and transition.
- **Motion is a shared behaviour, not a page's own CSS.** `js/core/motion.js` is the only place an
  entrance, a stagger, a state flash or an exit is described: `enter()` stages the sections of one paint in
  reading order (`--motion-delay`, one class, cleared when the animation ends), `flash()` marks a change in
  the tone of what changed, and `afterExit()` runs a removal after the exit — or at once under reduced motion,
  so nothing is ever left hidden. The keyframes live in `css/components.css`; **no page writes an animation of
  its own**, and every effect is transform/opacity (a flash tints a background). The dialog uses it for its
  exit (the layer leaves the stack *immediately*, the surface leaves the screen over one breath) and the toast
  uses it for both ends.
- **Focus.** **One ring, everywhere**: 2px accent, 2px offset, applied from the focus tokens on
  `:focus-visible`.
- **Controls.** Every control is at least 30px tall (36px default) so it stays a comfortable target in a
  dense panel; sizes are `sm` / default / `lg`, never ad hoc.

---

## 10. Layout and responsiveness

- **Shell metrics.** Top bar `60px`; rail `240px`, `212px` at `≤1180px`, `72px` icon-only at `≤720px`
  (labels, section title and footer hidden); content padding `24px 32px 56px`, `20px` inline at
  `≤1180px`; navigation rows `36px`, 2–4px apart, one icon column, the section label 20px above its own
  items and 8px below; panels pad `20px`.
- **Two columns become one** at `≤920px`, and the breadcrumb is dropped there.
- **Galleries reflow, they do not shrink.** `repeat(auto-fill, minmax(var(--card-gallery-min), 1fr))` with
  a `248px` minimum (`336px` on Profiles); the capacity arithmetic follows the columns the browser
  actually laid out, so a narrow window shows fewer cards per page — never squashed cards.
- **One scroller.** The content region scrolls; the shell does not. A page is bounded by its panels and
  its pagination, so a page fits one viewport's worth of structure.
- **A hidden tab does not poll** (`document.visibilityState === 'hidden'` skips the shell's refresh).
- Card galleries re-measure when a panel becomes visible again (a hidden panel is *not* one column wide).

---

## 11. Accessibility

| Requirement | How it is met |
| --- | --- |
| Landmarks and labels | `<nav aria-label="Primary">`, `<main id="view">`, `aria-label` on every tablist, pager and icon-only button |
| Live regions | `#view` (`aria-live="polite"`), `role="status"` on loading/pager/toast, `role="alert"` on errors and error toasts |
| Current location | `aria-current="page"` on the active nav entry and the pager's page |
| Tabs | `role="tablist" / tab / tabpanel`, `aria-controls`, `aria-labelledby`, roving `tabindex`, **Left/Right/Home/End** with selection following focus (automatic activation) |
| Dialogs | `role="dialog"`, `aria-modal="true"`, `aria-labelledby` the title, focus into the dialog, focus restored on close, Escape on the topmost layer only |
| Busy controls | `aria-busy="true"` **and** `disabled` while a request is in flight; the label gains `…` |
| No colour-only meaning | every badge carries its word; the selected tab is marked by border **and** weight, not colour alone |
| Hidden means hidden | `[hidden] { display: none !important }`, so a hidden root can never stay in the layout |
| Labels | `field()` generates the id, so every `<label for>` points at its control |
| Motion | `prefers-reduced-motion` honoured globally |
| Text safety | everything is inserted with `textContent`; there is deliberately no `html` prop |

---

## 12. Data, refresh and repaint

- **One timer for the whole panel.** The shell polls the runtime into the shared store every `6000 ms`
  (skipped while the tab is hidden); **no page starts a timer of its own** — pinned by
  `test/integration/cpanel-shell.test.js` §[5].
- **Two streams start with the shell and stop at sign-out**: the session stream (`core/session-stream.js`)
  and the notification stream (`core/notifications.js`). A session keeps changing while the operator is on
  another page, and those frames are **not replayed**, so the shell reads them into shared state and the
  Sessions page renders what happened while it was away.
- **Subscriptions carry `changed` keys** (`status`, `auth`, `sessions`, `proxies`, `gmail`, `payloads`…). A
  surface ignores a write it does not render — the top bar and the sidebar footer read one or two
  documents each, so a progress frame cannot repaint them.
- **Nothing flashes.** A page computes a *mark* of exactly what it renders and skips the subtree when the
  mark is unchanged; the Dashboard's live clock is **one text node** updated in place. A poll that changed
  nothing touches nothing.
- **Cards are patched, not rebuilt.** `session-card.update()` changes the fields that changed; the gallery
  replaces exactly one node for a targeted change, and keeps a node whose signature did not move.
- **State has one owner** (`core/session-state.js`): the initial read, the stream, an API answer and a
  deletion all write there; every surface reads there. Newer wins (`seq` + `updatedAt`), a re-delivered
  frame is dropped by identity, and an in-flight action's loading state belongs to that action and its
  request token (released by `PENDING_TIMEOUT_MS = 20000`, never left spinning).

---

## 13. What the surface must not leak

- **No secret is ever rendered.** The access key is never displayed (not in the panel, not in a URL, not in
  a log); a proxy password exists only as `(credential stored)` (`hasPassword`); the Google client secret
  reads `Stored on this machine` / `Not stored`.
- **A refusal is rendered in the server's own words.** Structured answers (`ok` / `error` / `message`)
  still answer `200`, so the page renders the refusal instead of unwrapping an HTTP failure; the panel
  never substitutes its own theory for the server's reason.
- **No markup is built from data.** `innerHTML` appears in exactly **one** module (`components/icon.js`,
  from a static literal it owns) — pinned by `test/unit/frontend.test.js`.
- **Loopback by default** (`LOCAL_HOST=127.0.0.1`), `robots: noindex, nofollow`, and every asset served
  locally except the Inter / JetBrains Mono stylesheet.

---

## 14. The seven surfaces

| Page | The question it answers | Structure | Actions | Sources |
| --- | --- | --- | --- | --- |
| **Dashboard** | what is this client doing right now? | five-number strip · Runtime ‖ Recent Runs (3 per page) · Connections band of three | **Sessions**, **Open** (to the owning page) | `/api/status`, `/api/sessions`, `/api/payloads`, `/api/proxies`, gmail status |
| **Account** | is the IFY account healthy, and is Google set up? | **two tabs**: Status (the chain · Authentication · Account Status) · OAuth (Audience Management · Google Account · OAuth Configuration) | Check again; Configure OAuth; Connect / Reconnect / Disconnect / Sign out; audience Add / Remove | see `account-page-contract.md` |
| **Profiles** | which identities exist, and what are their values? | **two tabs**: Profiles · Variables | **New profile**, select, connect/disconnect a mailbox, edit variables | `/api/profiles`, variables API |
| **Sessions** | what is running, and what can it do? | one tab strip over one paginated gallery (+ a compact group card) | **New session**, Start, Stop, Delete, Proxy, Manage, Open | `/api/sessions`, session stream |
| **Proxies** | what egress may a session use? | **the composer** (format + textarea) · **the rack** (one slot per stored proxy · four counts · the schemes present · the shared pager, three rows a page) · **the register** (one row per proxy, 6 per page) | **Paste a new pool** (to the composer), **Replace proxy pool**, Details, Remove, **Remove all** | `/api/proxies` |
| **Payload** | is the automation component installed, current and safe to run? | **restricted**: one panel — the seal (condition · version · integrity · last update) over the update band (four real stages, or availability + the one action). No inventory, no scripts, no manifest, no download | **Install component / Update to x.y.z / Check for updates** | `GET /api/payloads` (curated), `POST /api/payloads/refresh`; see `payload-page-contract.md` |
| **Notifications** | what did the main server say, and where else may this client alert me? | **two tabs**: Notifications (the inbox: card-shell cards, newest first, the shared pager) · Telegram (Bot Configuration · Connection Status · Event Subscriptions · Notification Status, and the paginated Delivery Activity ledger below) | Inbox: **Refresh**, **Remove**, view `data`, **Clear notifications**. Telegram: **Save configuration**, **Test connection**, **Enable/Disable**, **Save subscriptions** | notifications API + stream; `/api/telegram`, `/api/telegram/test`, `/api/telegram/events`, `/api/telegram/deliveries` |

Page-level rules that hold across all seven:

- **The Payload is a restricted built-in component.** Its page may show only its operational state and its
  installation/update lifecycle (installed · active version · ready · integrity verdict · last update · an announced
  update · the stage of a running one · a safe sentence). Scripts, manifests, page mappings, hashes, keys,
  verification detail and raw error text exist in neither the page nor the API document it reads; there is no
  inventory, no download and no inspection route. Local storage keeps **one** version — the active one. See
  `payload-page-contract.md`.

- **Dashboard** reports the mailbox as **authentication only** — `Access` or `Denied` — with no address, no
  connection state and no polling detail; the per-profile reason lives on Profiles, where it can be acted
  on.
- **Profiles** owns the profile's own mailbox button; **Account → OAuth** owns the Google *application*.
  Connecting a mailbox is never on the Account page.
- **Proxies** offers the **formats the server says it can read** (`formats` on the list document), shows an
  example of the selected one, and refuses a line written differently — with its **number and a reason** —
  before anything is written. A password never reaches the page.
- **Proxies reads as an instrument, not a form**: the pool is drawn ONCE as a **rack** (one slot per stored
  proxy, lit while a session is out through it, dim while switched off, a bar under the default), paginated by the
  shared control **three rows to a page**, counted once as four figures, and distributed once by the schemes the
  records actually carry. It says nothing about health, because the API publishes none — `inUse` is a
  reservation, not a verdict. The records are a **register** of rows (one record, one card), and the destructive
  write path opens the page as a two-column **composer**. See `proxies-page-contract.md`.
- **Notifications** marks what it displays as read; one that arrives while the tab is hidden stays unread
  until the tab is visible again; the page itself plays no sound (the centre does, once).

### 14.1 Sessions, in detail

- **The state is the browser, and it is the backend's**: `IDLE` (exists, browser closed), `OPEN` (browser
  up, payload running), `STOP` (operator stopped it; record and data kept). **Starting / Stopping / Error
  are shown beside that state** — operational facts about a request, not lifecycle states — so a card can
  say *Starting…* while the persisted state is still `IDLE`, and a failure never silently becomes `IDLE`.
- **The card** carries the label, the profile, the lifecycle badge, the **Browser** row
  (`Google Chrome · Headed · own profile` / `browser up` / `browser closed` / `not reported`), the proxy
  (or `no proxy (runs direct)`), the payload's progress and message, and its own actions.
- **New session** opens on the batch defaults — **proxy included**, **headless**, count `1` — and both are
  defaults, not rules. **There is no maximum**; a non-whole count is refused before any request is made.
  `insufficient_proxies` is the one refusal the pool can cause, and it carries *requested / available*.
- **More than one session is ONE group**: a compact parent card above the gallery (Sessions · Running ·
  Idle · Stopped · Failed · Profile · Proxy) with **Start**, **Stop**, **Delete**, **Manage**, **Open**.
  The parent owns no browser, no proxy and no run — it is a grouping, and its numbers are derived from its
  children, so it cannot claim a state they contradict. It survives a refresh, a navigation and a restart.
- **Start / Stop act on every child at once** (the request answers immediately; each child reports
  itself). **Delete stops the children first**, then removes them and the parent — a child that cannot be
  stopped aborts the delete, so no orphan is left behind.
- **Manage** opens a **full-screen** view of the children by the state their run reached — **Running ·
  Idle · Stopped · Failed · Completed** — paginated with the same gallery. Its categories are about the
  run, not the browser: `Completed` is the server's verdict and survives a later stop. Dialogs opened from
  inside it stack **on top** of it.
- **Open shows the completed child's browser.** Chromium cannot grow a window on a running headless
  browser, so this is a **controlled handoff** — close, then relaunch the *same* profile visibly: never two
  browsers on one profile, and never recorded as a stop, a restart or a new session.
- **A rotation does not interrupt anything.** The payload asks (`actions / proxy / rotation`) and the
  egress moves under it; a headed window stays open, and a session with no browser records the choice for
  its next start.
- **A proxy used by one child is never handed to another child of the group** (the spent list survives a
  restart); when nothing is left the rotation is refused with `no_available_proxy`.

---

## 15. The non-negotiables

A change that breaks any of these breaks the contract, whatever it looks like:

1. An unauthenticated visitor never sees the shell, a page, a page title or a breadcrumb — not for one
   frame, and not by typing a hash.
2. The access key, a proxy password and the Google client secret are never rendered, logged or put in a URL.
3. No page invents a state, a count or a number. Nothing published reads `Unavailable` / `—` / `null`, never
   `0` and never "fine".
4. No technical text on screen: no path, method, status code or stack frame.
5. State is never colour alone — every badge carries its word.
6. One dialog implementation, one stack; Escape closes the topmost layer only.
7. A destructive action asks first, names what disappears, and says what does not.
8. A failure keeps the user's input and offers the right advice (`Try again` only when trying again helps).
9. No page starts a timer; the shell polls once, the streams carry the changes, the observer measures.
10. Nothing is built from data as markup: `textContent` only (`innerHTML` lives in `icon.js` alone).
11. Tokens only: no raw hex, no off-grid spacing or radius, no fourth font size.
12. Every interactive element is reachable, focusable and labelled; one focus ring; reduced motion honoured.
13. A page holds one subject per panel, one record per card, one action per intention.
14. The sidebar is the route table, in the route order — seven entries, no extra destination.
15. The panel is a client: it renders and it asks. It never authorizes, never selects a payload and never
    decides what a browser did.

---

## 16. What is pinned, and where

| Contract | Pinned by |
| --- | --- |
| Seven routes, route order, a page module per route, no `innerHTML` outside `icon.js`, no `alert`/`confirm`, every `/api/…` path is a registered route | `test/unit/frontend.test.js` |
| The shell in real Chrome: no Refresh in the top bar, the sidebar footer names the **local** address, the Dashboard's mailbox card, Account's exactly-two tabs, **no timer started by rendering** | `test/integration/cpanel-shell.test.js` |
| Account = two tabs, Status first, the section titles, no secret rendered | `test/unit/account-page.test.js` |
| Notifications → Telegram: exactly two tabs, shared pagination, the inbox unchanged | `test/unit/telegram-page.test.js` |
| First-time Telegram setup: username (8 digits), BotFather link, token proof, sealed storage, per-step branding retry, private Start capture, final test, no token in browser storage | `test/unit/telegram-onboarding.test.js` |
| The seven-screen wizard in real Chrome: auto-open without a bot, invalid token refused, branding failure retried alone, deep link, Start, Connected | `test/integration/telegram-onboarding.test.js` |
| The Account page's composition (dossier rail, ledger, capacity band, shared select rows, shared motion, no raw button/checkbox) | `test/unit/account-page.test.js` §[7] |
| The shared motion utilities: stagger, one-shot flash, one exit, reduced motion | `test/unit/motion.test.js` |
| Card shell = HEADER → BADGES → BODY → PROGRESS → FOOTER; columns × two rows; no polling; one stylesheet loaded last | `test/unit/card-shell.test.js`, `test/integration/card-shell.test.js` |
| Sessions: one initial read then the stream, one gallery, the card's browser/state/error, the shipped sounds only | `test/unit/sessions-page.test.js`, `test/integration/cpanel-sessions.test.js` |
| Dialog rows/footer/close, and the "no rows" case | `test/unit/status-dialog.test.js` |
| Sounds: five logical names, `play()` reports refusal as a value, `prime()` silent and idempotent | `test/unit/audio.test.js` |
| Status behaviour: one entry per id, 24h expiry, unread/removal/clearing, one announcement per first save | `test/unit/notifications.test.js`, `test/integration/notifications-page.test.js` |
| The Notifications page's two tabs, the shared pagination both use, and the Telegram configuration/selection/delivery path | `test/unit/telegram.test.js`, `test/unit/telegram-page.test.js`, `test/integration/notifications-telegram.test.js` |
| Proxies: every advertised format parses as labelled, the selected format is the only interpretation, a submission replaces the pool, and there is no probe/test action | `test/unit/proxy-paste.test.js`, `test/unit/proxy-import.test.js` |

**Changing the contract means changing the module *and* its test together.** A page that needs a new
surface asks the shared component for it first; a component that needs a new colour asks `tokens.css`.

---

## 17. The visual refinement pass

The direction, taken from what this product is — a desktop operations console that runs real browsers on
the operator's own machine — is **instrument-like, exact, quiet**: navy-black surfaces, hairlines, mono
readouts, and one teal light that means *this is live right now*. Nothing glows; the chrome stays quiet so
the live numbers carry the colour. What changed, and why:

| Pass | What was wrong | What it is now |
| --- | --- | --- |
| **Labels** | 21 rules shouted micro-labels in capitals at `0.08–0.2em` tracking (metric captions, table headers, card fields, nav section, page eyebrow, dialog labels); `.field-hint` had no base rule, so page hints rendered as body text and read like headings | One **label role** (sentence case, 11px, 500, no tracking) used everywhere; `.field-hint` defined once; uppercase left to the status badge |
| **Type** | weights 550/650/700 and a 26px page title outside the scale | 400/500/600 only; page title `--text-2xl`; panel/card titles 600; figures 500 with tabular numbers |
| **Surfaces** | hue gradients on the sidebar, panels, primary button and progress fill; a radial wash behind the accent panel; a teal-glow logo, halo'd status dots, shadowed cards | Flat surfaces plus hairlines; the accent panel carries a 2px top rule; the primary button is one flat fill |
| **Rhythm** | four competing spacing scales (`18px`, `14px`, `7px`, ad-hoc `11.5px` type); duplicated declarations for the same selectors | One 4px scale; the duplicated `.panel-head` / `.panel-content` / `.page-header` / `.metric` declarations are gone |
| **Density** | a 6-row textarea and a wall of prose pushed the Proxies pool below the fold | 4-row textarea, quiet hints, 20px panel padding — the composer now opens the page, and the pool follows it with a paginated strip (three rows a page) instead of an unbounded wall of marks |
| **Composition** | eight pages of records, and the two that are not a collection (Account, Proxies) still read as one | Account is a **dossier** (`account-page-contract.md`), Proxies is an **egress rack** (`proxies-page-contract.md`): each page states its subject once, in a shape no other page uses |
| **Data** | five equal metric cards, and a word (`Connected`) set at 24px like a count | One **instrument band** with hairline-separated readouts; a value that is a word is set as text (`format.js#metric`) |
| **Hierarchy** | the Profiles page said "Profiles" four times (nav, title, tab, panel); cards carried a tinted icon tile per row | The page's one action moved to the page header; the duplicate panel head is gone; card icons take the muted text role and no tile |
| **Details** | tab strip was a bordered box; group facts were a two-column table with its middle lines missing; a card hover moved | Underline tab strip; the group card is one continuous two-column table; hover changes colour only |

Two behaviours were fixed because they showed on screen, not because they were restyled: an **empty
message slot** (`div.state-msg`) reserved a row of space on every page that had one, and a **metric whose
value is a word** was sized like a figure. Both live in `format.js` / `app.css` and neither changes what
the server is asked for.

---

## 18. The Account page pass

The Account page was the one surface that read like a generic settings screen: two equal rounded panels of
`dt`/`dd` rows on the Status tab, and — on the OAuth tab — three oversized metric tiles beside a browser-default
checkbox list. The product's own idea gave the direction instead: **this page is the record of one
authorization**, so it is composed as a dossier, not as a collection of cards.

| Pass | What was wrong | What it is now |
| --- | --- | --- |
| **Composition** | a band of three boxes above two equal panels, and an audience tab that was a form | **The chain**: this machine → main server → Google, three hops with lamps, drawn as the **rail** down the left of the record (horizontal again below 921px), the facts beside it |
| **Facts** | `dt`/`dd` rows in a card, values left-aligned beside their labels | **A ledger**: label left, fact right, one hairline per row, right-aligned values, hover tint — the densest thing in the panel and the easiest to scan |
| **Numbers** | `Current audience / Limit / Remaining` as three tiles that said the same thing three times | **One capacity band**: the figure, what it is measured against, the room left, and a hairline track that fills with the accent (scaled, never resized) |
| **The account list** | native checkboxes in a scroll box; the toolbar wrapped under the search | **The roster**: shared selectable rows (`select-row.js`) with a drawn mark, the address in mono, its domain beneath, reflowing into columns; search on its own line; the bulk actions and their count together |
| **Adding** | a raw textarea and a button that stayed enabled when empty | **A composer**: mono textarea, a button that is disabled until there is something to add, a busy state while the server does the read-modify-write |
| **Controls** | the page built its own `<button class="btn …">` elements | every control is `ui.button()` / `statusBadge()` / `createDropdown()` / `selectRow()`; **no raw button and no native checkbox** is written by the page (pinned by its unit test) |
| **Motion** | none: a tab switch was an instant swap, dialogs vanished on close | `core/motion.js`: the chain and the panels arrive in reading order, an operation's result flashes, the dialog and the toast leave over one breath — all transform/opacity, all stilled by `prefers-reduced-motion` |
| **Observability** | the page could not be re-read without a reload | **Check again** in the page header re-issues the same reads (no new endpoint) and stages the paint again |

Two rules were kept exactly: **no secret is rendered** (the key, the client secret) and **every field is the
server's** (`Unavailable` where nothing was published). The tab structure, the section titles and every endpoint
are unchanged, so `test/integration/cpanel-shell.test.js` still asserts the same page.

