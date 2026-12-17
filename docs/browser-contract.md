# The browser contract — how the local server drives Chrome

This document replaces `extension-contract.md`. **There is no Chrome extension any more.** The local
server launches the installed Google Chrome itself, through Playwright, and injects the payload into
the page at `document_start` in the page's **main world**. Everything the old document said about a
`chrome-extension://` page, a service worker, `hello`/`ready` frames, an instance id or a WebSocket
lane is gone; the guarantees it described are kept, and this is where they now live.

---

## 1. The shape of it

```
     payload (signed, from the main server)
                │
                ▼
   local/src/browser/inject.js   planFor() · initScript() → one <script> content string
                │  context.addInitScript({ content })   ← registered BEFORE the first goto
                ▼
        installed Google Chrome  (channel: 'chrome', launchPersistentContext)
                │
     page main world: window.IFY  (local/src/browser/facade.js)
                │  window.__ifyBridge({ token, use, payload, url, sessionId })
                ▼
   local/src/browser/bridge.js   → dataScope · mail · events · sessions · ops
                │
                ▼
   local/src/browser/runtime.js  → one CDP session, ops (cdp.*, dom.upload, browser.*)
```

| file | owns |
| --- | --- |
| `browser/chrome.js` | the launch: `channel: 'chrome'`, `ignoreDefaultArgs: ['--enable-automation']`, `--disable-blink-features=AutomationControlled`, `--accept-lang`/`--lang` (the language preference list), `timezoneId`, `geolocation`, `permissions`, `viewport: null`, the per-session profile directory |
| `browser/relay.js` | the session's EGRESS: a loopback HTTP proxy per launch, bound to a port the operating system assigns, whose upstream (`http`/`https`/`socks4`/`socks5`/direct) is swapped in place — which is what makes a rotation a swap instead of a relaunch |
| `browser/signals.js` | what the site answered: `site_region_refused`, `site_blocked`, `site_rate_limited`, `site_unavailable` — the refusal codes and their cooldowns |
| `browser/manager.js` | one **persistent context per session**, reuse, close-keeps-data, `removeProfile` refuses while running, `reconcile`, `status` |
| `browser/inject.js` | which script runs on which document (`planFor`), the document-start script, the probe, the stamp, the await |
| `browser/bridge.js` | what a document may ask for (`USES`), the token check, the closure-bound session, the manifest `page()` check, the delegation to the services |
| `browser/runtime.js` | navigation, execution, inspection, the CDP session and its subscriptions, cleanup |
| `browser/facade.js` | `window.IFY` — the API a payload script calls |

---

## 2. Why the server launches the browser

The extension could be replaced by a user, updated by Chrome, disabled by policy, or simply absent.
It also needed a WebSocket per instance, an identity handshake, a registry, a presence model and a
command queue — six moving parts whose only job was to reach a page.

Playwright removes all six. The server owns the browser, so it knows:

- **which profile** the browser is using (a directory named after the session, under the data root);
- **when** the browser is up (`manager.status()`), because it started it;
- **what** is injected, because it wrote the script;
- **which session** a call belongs to, because the binding is created per context and closed over it.

Nothing has to be trusted from a page: there is no page that can claim an identity.


---

## 3. Document start, main world, exactly once

`inject.js` builds ONE string. `runtime.open()` registers it with `context.addInitScript({ content })`
**before** the first `goto`, so it runs on the first document and on every navigation after it, before
any of the site's own scripts — the property the extension used to get from `run_at: document_start`.

The run's execution id is minted in that same `open()`, BEFORE the registration and before the first
navigation: the payload's first request needs a run to name, and this is the only place early enough
(§9, fact 3).

The script:

1. reads the document record `window.__ifyDocument` (what is already installed here);
2. if the plan for this URL is already `done`, returns immediately — a reload runs the payload once;
3. otherwise sets the probe, installs `window.IFY` (the facade), runs the declared scripts in manifest
   order, and stamps the record `done` with the page id;
4. installs the SPA hooks (`pushState`, `replaceState`, `popstate`, `hashchange`) that report a
   navigation to the server, so a single-page app needs no second injection model.

`inject.js` mirrors the manifest matching rules of `payload/pages.js`, and a unit test fails if the
two ever disagree: one definition of "which page am I on", used by the injector and by the runtime's
navigation guard alike.

---

## 4. The bridge

One binding per context, `__ifyBridge`, exposed by Playwright; its body runs in Node, in this process.
A request is

```js
{ token, use, payload, url, sessionId }
```

and an answer is `{ ok: true, data }` or `{ ok: false, code, message }`.

`use` is one of `variables.get`, `mailbox.get`, `event.send`, `proxy.set`, `proxy.clear`, `proxy.status`,
`navigation.report`, `cdp.command`, `cdp.subscribe`, `cdp.unsubscribe`, `cdp.enabled`, `dom.upload`,
`browser.open`, `browser.navigate`, `browser.reload`. Anything else is refused by name
(`unknown_request`) — including the retired `proxy.rotate`.

`proxy.status` is the ONE proxy request a document may make, and it is a READ: it answers the session's applied
proxy, the upstream the relay is really dialling, whether that is direct, and the relay's own address — an id and a
shape, never a credential. A payload needs it because an appointment created through one proxy belongs to that proxy:
it records the id beside the appointment (`appointmentProxy` on the progress stream), and a later rotation then KEEPS
that appointment instead of deleting and re-creating it. `proxy.set`/`proxy.clear` stay `not_supported`.

Refusals happen **before** a value is read:

| condition | answer |
| --- | --- |
| wrong token | `unauthorized` |
| a `sessionId` other than this bridge's | `unauthorized` |
| a `url` no manifest page matches | `no_page` |

---

## 5. The facade (`window.IFY`)

```js
IFY.events.emit(type, data)        // → the event dispatcher, with the server's own context
IFY.event.send(type, data)         //   the same function under its older name
IFY.events.on(type, handler)       // → { off() }: a server PUSH runs this handler in the page
IFY.variables.get(path)            // → dataScope, declared paths only
IFY.mail.get(filter)               // → the per-profile mailbox service
IFY.cdp.send(method, params)       // → the session's CDP session
IFY.cdp.subscribe(event)           // → one subscription, reported as an event
IFY.dom.upload(selector, file)     // → the lane's upload op
IFY.browser.open/navigate/reload() // → the runtime, which refuses off-manifest urls
IFY.context()                      // → { sessionId, executionId, pageId, url, payloadId, version }
```

There is no dedicated proxy call any more (`IFY.proxy.rotation()` was removed). A rotation, a button and
anything else a payload asks the client to DO travel as one `actions` event — the same declared type, the
same authorization, the same answer:

```js
// the manifest must declare it, like any other event type
// { "type": "actions", "delivery": "local" }

await IFY.events.emit('actions', { lan: 'proxy', action: 'rotation', data: { reason: 'portal_blocked' } });
await IFY.events.emit('actions', { lan: 'ui', action: 'render', data: { id: 'open_page', label: 'Photo' } });
```

`lan` names the ACTION CLASS, `action` the method under it, `data` its own payload. The dispatcher
registers one class per `lan` (`proxy`, `ui`); an unknown class or action is refused by name
(`unknown_action_class`, `unknown_action`), and the SESSION always comes from the bridge's trusted
context, never from the event.

### `lan: 'proxy'` — `rotation`

```js
const { proxyId, previous, restart, resume, live } = await IFY.events.emit('actions', {
  lan: 'proxy', action: 'rotation', data: { reason: 'portal_blocked' }
});
// restart: 'live'   the egress moved IMMEDIATELY — nothing was stopped and this document keeps running
// resume:  'none'   there is nothing to resume: the document that asked is the one that is still running
// restart: 'not_running' / appliesTo: 'next_start'   the session had no browser; the next start dials it
// restart: 'scheduled'          FALLBACK: the browser is being stopped and started again on the SAME profile
// resume:  'document_start'     ... so this document dies and the payload runs again once it is back
```

The local server picks the next proxy this session has NOT already run through (`nextFor` with the
session's spent ids — stored, enabled, not held by another profile), selects it on the session, and
**moves the egress of the running browser**: every launch is pointed at the session's own RELAY
(`browser/relay.js`, one loopback address), so a rotation is a swap of that relay's upstream and takes
effect on the browser's next connection. Nothing is stopped, restarted or relaunched, and a HEADFUL window
stays open exactly like a headless process stays up — the two modes take the same path, because the
rotation never touches the browser.

**A swap drains what was open on the old egress**, and that is what makes it real: a browser POOLS its
connections, so if the relay left them open Chrome would send the next request (and every HTTP/2 stream
after it) through the address that was just refused — a rotation that changed nothing on the wire. The
tunnels are closed instead: a response already in flight gets a short grace
(`RELAY_DRAIN_GRACE_MS`), nothing survives `RELAY_DRAIN_CAP_MS`, and the page's next request has to dial
again, through the new proxy.

The answer describes an egress that is ALREADY in effect, and the document that asked is still there — so a
payload may keep working after the `await` and does not need to write anything before it. A session that is
not open is rotated without being started (`restart: 'not_running'`, `appliesTo: 'next_start'`), and a
second rotation while one is in flight is refused (`rotation_in_progress`).

`restart: 'scheduled'` / `resume: 'document_start'` is the ONLY fallback, and it is a REAL relaunch:
Playwright applies a proxy when a context is created and never again, so a browser whose egress could not be
moved (a context from an older wiring, a relay that is gone) is **stopped and started again on the same
persistent profile** — same directory, so its cookies, storage and proxy reservation survive — with the new
proxy as a launch option, so the very first request leaves through it. The answer is written FIRST (the
caller is usually the document this destroys) and the relaunch runs after it; `appliedProxyId` stays the old
one until the browser is back, so no snapshot claims an egress that is not in effect.

**The pool is walked ONCE, and the session KEEPS RUNNING.** Each ask consumes an egress, so a run that keeps
being refused by the portal never returns to an address that already refused it. When nothing is left the ask
is refused — `proxy_exhausted` (every proxy spent) or `proxy_unavailable` (no proxy configured) — with
`restart: 'none'`: the session stays on its current egress, and only the operator (or the payload's own
choice) stops it. A payload reads it the same way: `ok: false` means no other egress could be used, and its
document keeps running.

### When a payload asks for one

Two refusals are the EGRESS, not the request, and a payload answers both by rotating the session rather
than retrying in place — a retry from the same address is what earned the block:

| the answer | what a payload does |
| --- | --- |
| `401` `403` `407` `429` `0` on the login or the consent check | `actions / proxy / rotation`, then carries on — the document survives |
| `401` `403` `429` on a slot check | deletes the ACTIVE appointments (`BlsBook.clear()`), then `actions / proxy / rotation` |

`407` and `0` matter as much as the named ones: a proxy that demands its own credentials, or one that has
died, answers exactly like a blocked address. A wrong password does not — the portal says so in the body
(`blocked: 'credentials'`), and no egress fixes a typo, so that fails the step instead of spending the pool.
A `5xx` is the portal's own trouble for the same reason.

A ROTATION NO LONGER DESTROYS THE DOCUMENT. The egress moves under the running browser, so the step that
was refused can simply try again on the new address with the state it already holds. `STEPS.js` keeps its
`Handoff` for the FALLBACK only (`restart: 'scheduled'`, i.e. a browser whose egress could not be moved):
there `run()` turns it into `{ ok: true, handoff: true, step, reason }`, the step is reported as **skipped**
(not failed), the progress is closed with the reason, and the same script runs again from `document_start`
on the new proxy. The pool is walked once either way, so neither path can cycle.


```js
// the payload asks for a button on its own session card
await IFY.events.emit('actions', {
  lan: 'ui', action: 'render',
  data: { id: 'open_page', label: 'Photo', disappear: 'off' }   // disappear: 'on' | 'off' (default 'off')
});

// and its handler runs when the operator clicks it
IFY.events.on('actions', async ({ lan, action, data }) => {
  if (lan === 'ui' && action === 'trigger' && data.id === 'open_page') { /* open the page */ }
  return { ok: true };
});
```

| field | meaning |
| --- | --- |
| `id` | required; the key within this session. Re-registering it UPDATES the button |
| `label` | required; the text on the button |
| `disappear` | `'on'` removes the button after its handler ran, `'off'` keeps it; omitted means `'off'` |

A registration belongs to the SESSION and the RUN that asked for it, is not persisted, and goes with the
document: a new document replaces the old one's buttons, a start clears them, a stop clears them, and
deleting the session deletes them. The card is told through the existing stream (`session.updated`), so
only the affected card is patched.

The click is `POST /api/sessions/:id/actions { id }` — an ID and nothing else. The server checks that
THIS session registered it (`action_not_found` otherwise), then dispatches the same
`actions / ui / trigger` event, whose local handler pushes the envelope into the session's own document
through the delivery hook the page already exposes. The payload's handler answers, and that answer is
returned to the caller (`result`). No code from a surface is ever evaluated.

### `lan: 'organizer'` — one main session routes its children, and (with a plan) coordinates them

**The full protocol is [`organizer-contract.md`](organizer-contract.md); this is the summary a payload session
needs.** A session created as one of a batch (`count > 1`) belongs to a **main session** — the parent
container the cPanel shows. A child reports to it, and only the main session's own children can have anything
delivered to them. None of it is a second transport: it is the same `actions` event, the same manifest
declaration and the same delivery hook as the button above.

Every Organizer event has exactly five fields — `{ id, from, step, status, target }`. `from` must be the
emitting document's own `IFY.context().sessionId` (the server cross-checks it and refuses a mismatch), and
`status` (what IS happening) and `target` (what this attempt is FOR) are separate questions answered with the
same five words: `running`, `success`, `fail`, `skip`, `stopped`.

| call | direction | answer |
| --- | --- | --- |
| `IFY.events.emit('actions', { lan: 'organizer', action: 'report', data: { id, from, step, status, target } })` | child → its main session | `{ ok, mainSessionId, position, duplicate, stale, step, children, auth, assignment, team }` — the roster is who the caller may address; `auth`/`assignment`/`team` are `null` in a group with no plan |
| `IFY.events.emit('actions', { lan: 'organizer', action: 'decision', data: { to, correlates?, event: { id, from, step, status, target } } })` | the team's coordinator → ONE child | `{ ok, delivered, handled, responses, duplicate, correlates }` — a recipient's own answers are never returned to a sibling |
| `IFY.events.emit('actions', { lan: 'organizer', action: 'plan', data: { plan: { id, auth, steps, targets?, target? } } })` | a member → its main session, ONCE | `{ ok, planId, coordinator, plan, team, assignment }` — the caller becomes the coordinator |
| `IFY.events.emit('actions', { lan: 'organizer', action: 'team', data: {} })` | any member → its main session | `{ ok, mainSessionId, coordinator, planId, auth, assignment, team }` (`team: null` when no plan was declared) |

**With a plan, the children are a TEAM.** The plan declares the shared workflow — the steps, their
dependencies, their exclusivity, the member targets, the one `auth` step and the final objective — and the
SERVER schedules it: it gives each authenticated member ONE member target, pushes it into that member's
document, and gives it the next one when it reports. A child never runs the whole workflow on its own, never
assigns work to a sibling, and never decides that the team is finished: only the objective does that.

Two actions arrive in a document, and the payload handles both where it already handles `ui.trigger`:

```js
IFY.events.on('actions', async (envelope) => {
  if (envelope.lan !== 'organizer') return { ok: true };

  if (envelope.action === 'assignment') {
    const { assignmentId, target, steps, teamTarget } = envelope.data;
    workThoseSteps(steps, { assignmentId, target, teamTarget });     // exactly these, nothing else
    return { ok: true, ack: assignmentId };
  }

  if (envelope.action === 'decision') {
    const { step, status, target } = envelope.data;                    // the five standard fields
    const { mainSessionId, routedBy, correlates } = envelope.context;  // routing metadata, outside the event
    if (status === 'stopped') stopMyStep(step);
    return { ok: true };
  }

  return { ok: true };
});
```

**The answer to `emit` is the WHOLE answer**, not its `event` field:

```js
const answer = await IFY.events.emit('actions', { lan: 'organizer', action: 'report', data: { … } });
answer.team.state;      // 'running' | 'waiting' | 'blocked' | 'failed' | 'completed' | 'awaiting_auth' | null
answer.team.target;     // the TEAM objective — never what this member was told to do
answer.assignment;      // THIS member's member target, or null
answer.auth;            // THIS member's own gate
answer.event;           // the five-field event
```

A `report` never broadcasts. The server validates that both ends belong to the SAME main session, and only
then routes. An id that names no session, a child of another main session, the caller itself, a child that is
not running, a decision id that was already delivered, and — in a team — a decision from a member that is not
the coordinator are all refused or answered by name (`unknown_recipient`, `cross_group_routing`,
`self_routing`, `session_not_open`, `not_coordinator`, and a `duplicate: true` answer that does not deliver
twice). A session created alone has no main session and is refused with `not_a_child_session`.


`IFY.variables` also accepts nested paths (`IFY.variables.schema.variables.visa.type`), and every call
returns the same `{ ok, data }` / `{ ok, code, message }` shape, so a payload never has to know which
surface it is talking to.

**A `type: "file"` variable arrives WITH ITS BYTES.** A script runs in the page and cannot open a local
path, and an upload is a `FormData` request the page itself sends — so the payload lane asks the data
controller for the bytes (`bytes: true`) and a file declaration's value is:

```js
{ kind: 'file', name: 'applicant.jpg', mime: 'image/jpeg', size: 184320,
  dataUrl: 'data:image/jpeg;base64,…', path: '<absolute local path>' }
```

`path` stays for a caller that can use it (the panel lists it); `dataUrl` is what a script turns into the
`File` the site's upload needs (`BlsPhoto.file` takes `{ dataUrl, name }` or `{ base64, type, name }`
directly). Reading it costs nothing unless asked: the panel's own reads never carry the bytes. `FILE_LIMITS`
caps a file at **1 MB** (1048576 bytes) for storage *and* delivery, so a photo the Profiles page accepted is
a photo the payload can actually send; anything larger is refused by name (`file_too_large`, with `size` and
`limit`) instead of being truncated or handed on as a path the script cannot open.

Because the reference already carries the file's `name` and `mime`, the payload needs **no second
variable** to describe the picture: `Settings.photo()` reads exactly one declared path (`media.photo`) and
takes the name and the type from the file it was handed. A hint path is not merely unnecessary — reading
one the manifest does not declare is a *refused* read, so it would fail the step that needed the photo.

**A `type: "datetime"` variable is a list of days, each with its own times.** One declaration holds
several independent dates, because an operator who will accept "the 20th, or the 21st at 09:00 or 10:30, or
any time on the 25th" has no way to say so in a single value:

```js
IFY.variables.get('watcher.slots')
// → { ok: true, data: [
//     { date: '2026-12-20', times: [] },
//     { date: '2026-12-21', times: ['09:00', '10:30'] },
//     { date: '2026-12-25', times: ['08:45'] }
//   ] }
```

`date` is a real calendar day written `YYYY-MM-DD`, `times` is a list of 24-hour `HH:MM` values, and an
EMPTY list is not an omission: it means the whole day is wanted. The value is always an array — never a
`Date`, a timestamp, a comma-separated string or JSON text — sorted by day and by time, with duplicates
removed, and a day is never moved through UTC, so the day the operator clicked is the day the payload
reads. `BlsSlot.plan()` consumes exactly this shape and nothing about it changes.

The panel's own control for this type is a calendar plus a time selector: every hour `00`–`23` and every
minute `00`–`59` is offered as a button (nothing is typed, and no interval is imposed, so `09:07` is as
available as `09:00`), and the exact `HH:MM` is shown before it is confirmed. A day with no times stays a
whole-day selection, and a time the day already holds is refused rather than added twice.

**A DAY IN THE PAST CANNOT BE STORED.** The window is TODAY and later, judged in the machine's own local
time; on today, a time the clock has already passed is refused too, and a day with no times (`times: []`)
is refused only when the whole DAY is past. The rule is stated once, in `public/js/core/datetime.js`
(`datetimeWindowProblems`, `isDateAllowed`, `isTimeAllowed`), and applied three times: the picker disables
what is gone, the form refuses it before sending, and the LOCAL SERVER refuses it on write — on its own
clock, at the moment of the request, because a browser's answer about the time is not evidence. Reading is
untouched: a value that was configured for a day that has since passed is still delivered exactly as it was
stored, so a payload's configuration is never broken by the calendar moving on.

**`IFY.mail.get(filter)` takes a Gmail query, and one token is translated.** `from:`, `subject:`, quotes,
`has:attachment` and the rest go to Gmail's `q` verbatim; an empty filter is refused rather than reading the
whole account. The exception is `after:<unix seconds>` — an *instant* a script naturally writes, but not
something Gmail can parse (`after:` takes `YYYY/MM/DD` only, and Gmail answers a query containing a
timestamp with **nothing at all**). The policy lifts that token out, asks Gmail a coarse but valid
`newer_than:<n>d`, and enforces the exact instant against each message's own `date`, so the window a script
asked for is honoured to the second. `before:` is not translated: use Gmail's date form there.

**Waiting for a mail that has not arrived yet is a POLL, not a date cut.** A code that has not been sent
cannot be excluded by a filter: ask the plain query (`from:… subject:code`), re-ask it for a minute —
the consent phase re-reads every 1.5 s — and take the code only from a message whose own `date` is newer
than the ask (the OTP step keeps a 10 s clock allowance for that comparison). That is what `BlsOtp` does;
the `after:` translation above exists for callers that name an instant anyway.

A message arrives normalized: `from` is `{ name, address }`, `subject` and `date` are strings, and
`body.text` / `body.html` are complete. A script that compares `message.from` to an address must read
`message.from.address` — `String(message.from)` is `"[object Object]"` and matches no sender at all.

### `progress` — the payload's own report, its sounds, and the group's total

`IFY.events.emit('progress', data)` (or `IFY.event.send`) is the one type a payload uses to say what its
workflow is doing. Every field is optional; `src/session/progress.js` is the ONE interpreter of what arrives,
and the merge it keeps is what a card renders.

| field | meaning |
| --- | --- |
| `status` | the payload's own word for the moment. One of `success`, `fail`, `skip`, `done` is a **step outcome** (recorded against `current`); `stop`/`stopped` ends the run and skips the rest; anything else is a banner |
| `message` | the step's name, or a longer description for a banner |
| `audio` | a **logical sound name** the payload asks for — one of the eleven below. Never a file, a path or a URL |
| `reason` | why a step was NOT attempted (the dependency that did not succeed, or the decision that forbade it) |
| `current` / `total` | the position and the declared size of the workflow. The aggregate's denominator comes from here, and a percentage is never drawn without one |
| `steps` | an optional explicit list of `{ name, status, message?, reason? }` |

**The four step outcomes, and what separates them.**

| the payload says | it means | what the card keeps |
| --- | --- | --- |
| `success` | the step RAN and worked | the row is `success`. Nothing ever replaces it |
| `done` | the step was ALREADY successful and was therefore not executed again (a retry, a resume, a repeated execution) | a row already `success` stays `success` (history is not rewritten); a position history had not seen becomes `done` |
| `skip` | the step was NOT attempted, and `reason` says why | the row is `skip`, with its reason. A step is never skipped merely because it already succeeded — that is `done` |
| `fail` | the attempt ended without working | the row is `fail` |

A `stop` turns the steps that were never reported into `skip` (with a reason), and leaves `success`/`fail`/
`done` rows exactly as they are. A `done` row counts as a completed step for the group's completion rule, but
a `done` *banner* is not a completion claim: the run's own last word must be `success`.

**The sound is the payload's decision, and the server only validates it.** The names are `success`,
`accept`, `done`, `next`, `in`, `out`, `deny`, `error`, `stuck`, `notice`, `notification` — plus `warning`,
which an older payload still asks for and whose file still ships. `src/media/audio.js` declares them once,
`GET /media/<name>.mp3` serves exactly that set, and `normalizeProgress` keeps an `audio` only when it names
one of them: an unknown word, a file name, a path or a URL is **dropped** (`audioRejected: true`) and the
progress update is still recorded. The server never maps a status, an action or an event type onto a sound —
an event that names none is silent, which is the right default.

**Playback belongs to the page** (`public/js/core/audio.js`): one element per sound, created on first use. A
frame the server marked `silent` (a reopen, a clear, a repaint) is never heard, and neither is a frame the
state layer answers `unchanged` for — a re-delivered or duplicated report is one event, not two. A sound that
names the one already playing *restarts* it (four skipped steps do not stack four refusals); a *different*
sound plays immediately, beside it, because delaying it would report the workflow later than it happened. A
refused autoplay is a result, never an interruption: the progress update has already been applied.

**The main session's total is the server's.** `groupStatus(id).progress` is the whole group's work, computed
by `src/session/progress.js` from the children the registry reports — and announced on `session.group`
whenever a child's report moves it (and when a child is removed, so a total never names a session that is
gone). The rules, in one line each: one unit is one step of one child; a retry replaces a row and never adds
one; a `done` is not a second unit; a child's declared `total` fills its unreported work once as `pending`
(`running` while that child is in flight); `current` counts decided rows, `total` counts all of them, and
`percent` is `null` until `total > 0`. The card draws exactly that, with the buckets that are not zero.

---

## 6. The session's browser

- **One persistent context per session.** The profile directory is
  `<data root>/chrome-profiles/<SESSION-ID>`; the manager creates it before the launch and refuses to
  remove it while the context is running.
- **Stop keeps the data.** `manager.close()` closes the context and leaves the directory: cookies,
  storage and the site's own state survive a stop and start — what an operator expects after signing
  in to a government portal.
- **Delete removes it.** Deleting a session removes its directory once nothing is running.
- **A stale lock is released** (`SingletonLock` and friends) before a launch, because a crash leaves
  one behind and Chrome then exits immediately.
- **The proxy is applied through the session's own RELAY.** Chrome takes a proxy only at launch, so the
  launch is pointed at a relay bound to `127.0.0.1` on a port the operating system assigns
  (`browser/relay.js`), and the session's real proxy is that relay's UPSTREAM — `http`, `https`, `socks4`,
  `socks5`, or direct. `runtime.applyProxy()` therefore MOVES the egress of a running context instead of
  recording it: the browser keeps its process, its window and its document, and the next connection leaves
  through the new upstream (the previous note, that a live context could not be changed, was a limitation
  of handing Chrome the proxy directly). A rotation is the same path (`session/manager.js` → `rotateProxy`),
  and an installed relay is closed with its browser, so a stopped session leaves no port bound and no tunnel
  open. Proxy credentials never reach Chrome: they are the relay's business.
- **A session that must use a proxy NEVER runs direct, and never claims it did.** The upstream is resolved
  from `proxy.connection(session.proxyId)`, which answers `null` for two very different facts — "this session
  has no proxy" (direct is what it is) and "this session's proxy no longer resolves" (a fault). The relay
  reads `null` as the deliberate decision to go direct, so the two are separated *before* it
  (`runtime.desiredEgress()`): a selected proxy that cannot be resolved refuses the launch
  (`proxy_unavailable`, `reason: 'proxy_unresolved'`, naming the proxy id and no credential) with no Chrome
  and no relay bound, refuses a live move instead of handing the relay `null`, and is never "recovered" by
  rotating to another egress — that would move the session somewhere the operator never chose. The same guard
  covers `reveal()` and `clearProxy()`: only a session with no proxy selected may be cleared to direct, so a
  stop, a re-apply or a failed rotation can never turn a proxy session into a direct one. This is the
  deletion rule the proxies page already documents (a session whose row was removed keeps the id and refuses
  to start until it is given another) — now enforced rather than assumed.
- **The snapshot separates what was SELECTED from what is APPLIED.** `session.status().browser.egress` is
  `{ proxyId, upstreamId, direct, healthy, relay: { port, url } | null }`, read from the relay itself
  (`browser.egressOf`) and never from the selection: `proxyId` is the operator's configured egress,
  `upstreamId` is what the relay is dialling right now, `direct` describes the relay (`null` when nothing is
  running, because nothing is claimed then), and `healthy` is `true` when the two agree (or when running
  direct is what this session is), `false` when a proxy is selected and the traffic is not going through it,
  `null` when there is no browser to judge. The pre-existing `proxy` field is unchanged for every reader.
- **The CARD's `proxy` is the egress IN FORCE, and `selectedProxy` is the one waiting.**
  `session.status().proxy` describes `appliedProxyId` when there is one (the address the browser/relay is
  really out through) and falls back to the selection only for a session that has not applied one yet — its
  next start dials it. `selectedProxy` is the record the operator chose while the browser still runs on the
  old egress (`null` when the two agree), and the card names it beside the address with "applies at the next
  start". A rotation therefore never makes a card claim an address the site has not seen: a **live** move
  updates `appliedProxyId` before the answer, and a move the relay REFUSES rolls the selection back to the
  egress in force (`selectProxy(previous)`, re-claiming it) and answers
  `{ ok: false, failedProxyId, previous, applied: <in force>, restored: true, restart: 'none' }` — the
  `proxy.changed` frame says `applied: false` and names the proxy that failed.
- **A BATCH's proxies are DRAWN AT RANDOM from the eligible set.** When a creation asks for one proxy per
  session (`includeProxy`), `proxy.reserveBatch` picks them by shuffling the SAME eligible list it always
  used — stored, enabled, reserved by nobody, `exclude` applied — and reserves them in the same synchronous
  pass, so a pool sorted by country or by latency no longer sends every batch out through its first entries
  and two concurrent creations can never be handed one proxy. Too few is still `insufficient_proxies`, with
  nothing reserved and no session built; a MANUAL pick and the rotation walk are untouched (they are not a
  draw).
- **Headless is per session** (`browser.headless` in `config/default.json`, overridable by the
  session's mode), and `viewport: null` keeps the real window size rather than a fixed one.
- **Chrome's sandbox stays ON.** Playwright disables it by default, which passes `--no-sandbox`: Chrome then
  shows *"You are using an unsupported command-line flag: --no-sandbox"*, the renderer loses its sandbox,
  and the browser runs in a configuration no visitor's browser has. The launch sets
  `chromiumSandbox: true` and lists `--no-sandbox` in `ignoreDefaultArgs`, so it can never be re-added —
  `test/integration/browser-live.test.js` reads the *operating system's* command line for the launched
  process and asserts the flag is absent.
- **`navigator.webdriver` is cleared IN THE ENGINE, and nothing is patched in the page.** A CDP-driven
  Chrome reports `true`; the client used to answer `false` from a document-start script, which is exactly
  what a bot guard looks for — `Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver').get`
  was a JAVASCRIPT function where every real Chrome has a native accessor, i.e. a value that is right and
  a fingerprint that is still a confession. Two corrections replaced it, both outside JavaScript:
  `--disable-blink-features=AutomationControlled` in the launch (the engine reports `false`, the accessor
  stays native — measured) and `Emulation.setUserAgentOverride` on the page's CDP session for a headless
  user agent. `browser/fingerprint.js` now holds no patch at all.
- **The bridge is a NATIVE binding, not Playwright's.** `context.exposeBinding()` publishes
  `__playwright__binding__` and `__playwright__binding__controller__` in the page's main world (measured),
  a driver signature any serious guard reads. The manager installs the same function with
  `Runtime.addBinding` on a per-page CDP session — the page sees one native `__ifyBridge` — and each call
  comes back as a `Runtime.bindingCalled` event whose answer is pushed through the delivery hook the page
  already exposes (`__ifyDeliver`, reserved channel `RSP`), addressed by the request id.
- **A headless window is a real window, not a smaller one.** Chrome's headless default window is 800×600,
  so the site renders its smallest layout and a login form that fits a window does not fit it; headless
  therefore launches with `--window-size=1280,900`. Chrome also announces `HeadlessChrome/<version>` in
  that mode — a string no browser a person uses ever sends — so the manager reads the **real** user agent
  from the browser over CDP, drops that token, and overrides it in the **browser**
  (`Emulation.setUserAgentOverride`) plus the `User-Agent` header, so the page and the wire agree and the
  accessor stays native.
- **The fingerprint is measured, not assumed: `tools/probe-guard.mjs`.** It launches the session's browser
  exactly as production does and, beside it, the same Chrome the way a person starts it (plus two controls:
  launch options only, and the launch options with Playwright's own binding), then diffs what a guard can
  read: `navigator.webdriver` and whether its accessor is still NATIVE, the CDP console-getter leak, driver
  globals, plugins, `userAgentData`, WebGL, screen, and the request headers. It prints only what DIFFERS, so
  a regression shows up as one line. It is what found the three leaks above.
- **The portal's guard is Cloudflare, and it refuses CLIENTS THAT ARE NOT BROWSERS — measured, not assumed.**
  `tools/probe-target.mjs` loads the manifest's own target three ways: this client, the same Chrome a person
  starts, and a plain HTTP request with no browser at all. On `morocco.blsinternational.com` (manifest
  `blsify@4.0.0` → `MAR-SPN`) the two browsers get `200 · "Login"`; the bare request gets
  `403 · "Unusual activity detected · Reference: BLS-SEC-014"` — a Cloudflare block page (`server:
  cloudflare`, a `cf-ray`, a `__cf_bm` cookie). So the rule is not a Playwright detector: it wants a real
  TLS/HTTP/JS shape. A refusal during a run is therefore the ADDRESS or the RATE, not the driver — pass
  `--proxy` to the tool to compare the session's own egress, and remember that a stale `cf_clearance` (IP- and
  UA-bound) is dropped and retried once by `runtime.openDocument()`.
- **The browser presents Morocco on four signals, because the portal gates on region.** It launches with
  `timezoneId: 'Africa/Casablanca'` (the clock), a **language preference list** (`navigator.language`,
  `navigator.languages`, `Accept-Language` — `en-US` announced the **United States**, which a region gate
  reads), a granted `geolocation` permission, and `geolocation: { latitude: 33.5731, longitude: -7.5898 }` so
  `getCurrentPosition()` answers with Casablanca instead of timing out. `browser.timezoneId`,
  `browser.locale` and `browser.geolocation` override them; a value is used only when it is valid — a time
  zone ICU rejects or a coordinate outside Morocco falls back to the Moroccan default rather than failing the
  launch, and the zone a session actually got is written to its `launched` log line.

  **The language must be a shape a browser produces.** `browser.locale: 'en-MA'` is one *entry* of a
  preference list, not a whole profile: the launch passes Chrome's own `--accept-lang=en-MA,en`, so a request
  carries `Accept-Language: en-MA,en;q=0.9` and the page reports `navigator.languages = ['en-MA','en']`.
  Playwright's `locale` option is deliberately **not** used: it sends `Accept-Language: en-MA` with a
  single-entry `navigator.languages` and no quality value — a browser that does not exist. That header went
  out on **every request**, and the portal's fraud check answered it after a few of them (see §6.1). `Intl`
  follows the UI language (`en-US` for English Chrome), which is what a real English-Chrome user in Morocco
  reports.

  The site's own words when the region gate fails are *"We're unable to initialize the application for your
  region"*. With these options the portal routes to its Morocco application (`/MAR/…`), which
  `test/integration/site-region.test.js` checks against the real site (opt-in: `IFY_LIVE_SITE=1`). One
  signal Playwright cannot change is the **IP**: if the portal still refuses, the remaining lever is a
  Moroccan proxy assigned to the session (`session.proxyId`), not another launch flag.

### 6.1 When the site refuses the browser

`goto()` resolves for a 403 exactly as it does for a 200, so "the page loaded" and "the portal refused this
browser" look identical unless the document is read. `browser/signals.js` reads it, once per navigation,
before the payload is allowed to run:

| the site says | code | cooldown | recoverable |
| --- | --- | --- | --- |
| "unable to initialize the application for your region" | `site_region_refused` | 10 min | no — the launch options have to change |
| "Unusual activity detected" / `BLS-SEC-…` / `*fraudcheck*` page | `site_blocked` | 15 min | no — it is a decision about the account/browser |
| CDN "Request blocked", challenge, bare 403 | `site_blocked` | 15 min | **yes, once**: the STALE CHALLENGE ARTIFACT (`cf_clearance`) is dropped, the retry waits, and `__cf_bm` is never touched |
| HTTP 429 | `site_rate_limited` | 5 min | no |
| 5xx | `site_unavailable` | none | n/a — an outage is not a refusal |

What the client does with a refusal, and each of these is a test:

1. the navigation returns `{ ok: false, error, status, quote, message }` — never a completed run;
2. the payload is **not** run in that document (`payload-refused`), so a refused browser does not send the
   site more requests;
3. `session/session.js` records `blockedUntil` (persisted, migration 19) and the next start is refused with
   `site_cooldown` **without launching anything** — a click cannot hammer a site that is counting requests;
4. the hold expires on its own and a successful start clears it; a failure that is *not* the site speaking
   (a missing Chrome, a refused proxy) sets no hold at all.

The live evidence for this section: the real portal answered the client's own `navigate()` with
`{"ok":false,"error":"site_blocked","status":403,"quote":"the portal says it detected unusual activity"}`,
where before the fix the same call reported success.

---

## 7. What replaced the removed operations

| removed | replaced by |
| --- | --- |
| `/extension` routes, `isExtensionRoute`, the WS upgrade lane | nothing — one in-process binding per context |
| extension registry, identity, presence, command bus | the browser manager (`status()`, `reconcile`) |
| `profile_extensions`, `extension_commands`, `extensions`, `automation_sessions.extension_id`, `chrome_profile_dir` | migration v18 drops all of them |
| `POST /api/profiles/:id` with `extensions`, `GET /api/extensions` | refused as `extensions_removed` / `404` |
| the Extensions tab, the assignment picker | the session's own `browser` snapshot on its card |

The single guarantee those surfaces provided — *one instance, one browser, one profile, no crossing* —
is now structural: a session is created with its own profile directory, its own context and its own
closure-bound bridge, so there is no shared object to cross.

---

## 8. The cPanel surfaces this architecture has

The panel is the operator's side of the same contract, and it holds no browser logic of its own: every
value it shows comes from a session snapshot, and every action is one of the routes above.

### Sessions

A card is one session, built by `public/js/components/session-card.js` from the shared shell:

| region | what it says |
| --- | --- |
| header | the session's label (the id when there is none) |
| badges | the lifecycle state verbatim (`IDLE` / `OPEN` / `STOP`), and whether **its** browser is up |
| body | `Browser` (Google Chrome · Headed/Headless · own profile), `Profile`, `Proxy`, and `Message` on failure |
| progress | the payload's own report, patched in place — with the sound the payload attached, played by the page (see §5) |
| footer | **Proxy** · **Start/Stop** · **Delete** |

`BrowserStatus` (`public/js/components/browser-status.js`) is the ONE reading of the snapshot: it maps
the API's `headful` to **Headed**, never claims "closed" for a snapshot the server did not send, and
returns nodes — so a badge can never arrive as an object.

The create dialog asks for exactly the three things the backend accepts: a profile, a **visibility**
(a two-segment choice, HEADED by default) and a **proxy** (none by default). It posts
`{ label, localProfileId, mode, proxyId? }` to `POST /api/sessions/from-profile`.

The card's **Proxy** dialog `PATCH`es `{ proxyId }` on the session. The server answers
`appliesTo: 'restart'` when the browser is running, and the page repeats that: the new egress is
recorded now, the running browser keeps the old one until the session is restarted.

**The egress can be COPIED as one row.** The `Proxy` field shows a label and `host:port` — a snapshot
never carries more — and beside it a small **Copy** control asks `GET /api/sessions/:id/proxy` for the
row to paste elsewhere: `host:port:user:pass`. That one route is the only place a proxy password leaves
the client; the id is the route's own (a session can only be asked about itself), the answer is
`no-store`, nothing is logged, and the page writes it straight to the clipboard — keeping it in a toast
only when the browser refuses the clipboard, so it can still be selected by hand. A session that runs
direct has no row and says so.

**The APPOINTMENT'S proxy is a different row, and it is a different fact.** `Proxy` is where the browser
goes out NOW — a rotation changes it. `Appointment proxy` is the egress a CONFIRMED booking went out
through, and the local server keeps it as its own record (`src/session/appointment.js`, migration 23,
`session.appointment`), not as a progress field:

- **Written only by a confirmed booking.** `progress.appointmentResult` decides what a report may do:
  `created` establishes the successful proxy, `existing` only corroborates one already held, and
  `failed`/`pending` touch the ATTEMPT and nothing else — so a failed attempt (or a freshly rotated
  candidate) never replaces the value, and a delayed report cannot move the card backwards.
- **Per authenticated account.** The record names the main session, the member session, the profile and
  the account the payload reported; the main session aggregates one entry PER ACCOUNT
  (`groupStatus(id).appointments`), and names the one the card's headline describes (a member being
  processed now, else the group's own profile, else the most recent). A member that reported more
  recently never displaces another account's record.
- **Masked in every snapshot, exact on one route.** The snapshot carries `appointment.proxy` with the
  credentials masked (`http://user:•••@host:8080`), the id, the appointment reference, the account, the
  usage instant and the attempt. The EXACT string is `GET /api/sessions/:id/appointment-proxy` —
  `no-store`, owner-authenticated, about that session's own booking, and (with `/proxy` above) the only
  other route that answers a credential. It stays answerable after the proxy record is edited or
  deleted, because the string was resolved and stored when the payload reported the booking.
- **Updated in place.** The value rides the `session.progress` frame (`appointment` beside `progress`),
  and the cards re-fill that one cell — the field list is rebuilt only when the row appears or
  disappears, so a copy control and a focused button survive a rotation.
- **A success is a success in either form.** The payload may name the egress by id (`PRX-…`) or by its
  address (`scheme://user:pass@host:port`, from an older or third-party payload). Both are stored with
  `hasSuccess: true` and BOTH qualify the aggregate's headline — requiring an id dropped the address form,
  which is what made a main session print `not reported` for an appointment that really existed.
- **Nothing is invented.** A session with no confirmed booking answers `no_appointment_proxy` (409) and
  shows `not reported` (parent card) or no row at all (session card).

### Parent cards (one batch, many children)

A parent card is `public/js/components/session-group.js`, driven by `POST /api/session-groups/:id/start`,
`…/stop`, `…/open` and `DELETE /api/session-groups/:id`. Its state is DERIVED from its children, never
stored, so it can never show a status the children contradict.

**A parent carries the GROUP's progress, computed by the server.** `groupStatus(id).progress` aggregates
every child's own step rows (the rules are stated in §5 and implemented in `src/session/progress.js`), and
the card draws it with `groupProgressRegion` — the same `.session-progress` region a session card uses, with
the status word, the honest `current / total`, a bar, and one pill per non-zero bucket (`success`, `done`,
`running`, `pending`, `skip`, `fail`, `blocked`, `stopped`). The page never sums the cards itself: the
aggregate is announced on `session.group` whenever a child reports progress or leaves the group, and the
region is only re-rendered when those numbers actually moved (so the bar keeps its node and its transition).

**One operation per parent at a time** (`group_busy`) — **except a Stop, which always wins.** A Stop issued
while a Start is still opening children is ACCEPTED, not refused: it cancels every child whose start has not
finished (`force`), stops the rest, and **re-reads the group while it sweeps** so a child that only reaches
its `starting` checkpoint a moment later is caught too. Any start asked for in that window is refused by name
(`group_stopping`), so nothing comes up behind the operator's "not now". The panel implements the same rule on
its side (a Stop supersedes an in-flight Start), because a browser that outlives the click is exactly what an
operator reads as "the stop did nothing".

### The successful member session (the application step's own record)

`Open` shows a *completed* child's browser. The main card also answers a different, narrower question:
**which member session actually completed the application step and created the authenticated account's
appointment, through which egress, and when.** It is a fact about an ACCOUNT, so it is kept per account:

- **Written when it happens.** The member's own appointment record (above) is the source; the registry
  writes the reference onto the parent the moment a success is established (`store.recordGroupSuccess`,
  migration 24, `session_groups.success_by_profile`, keyed by `session/appointment.js#successKeyOf` —
  the account's address, else its profile). It is re-written for every child when the main session reaches
  its final target, so it is complete even if a notification raced the completion.
- **Exposed as `groupStatus(id).success`** — `{ current, byProfile, sessionId }` — plus the flat
  `successSessionId` / `successfulSession`. The aggregate (derived from the children) fills in what is
  live; the persisted map keeps a profile whose member row is no longer loaded. `current` follows the
  appointment the card headlines: the aggregate's current success, else the persisted primary, else the
  most recent success. It is never "the last active member", "the most recently updated one" or "the first
  available one" — a session that did not complete a successful application is not a candidate.
- **Preserved per account.** A later success through another egress moves THAT account's entry; a failed
  attempt or a rotation moves nothing; two profiles never overwrite each other.
- **Opened by name.** `GET /api/session-groups/:id/successful-session` answers the reference;
  `POST /api/session-groups/:id/successful-session/open` (`{ sessionId? }`) opens it — the same controlled
  handoff `Open` performs when the member's workflow finished and its browser is up, otherwise the answer
  carries `revealed: false` and the panel opens that member's card in Manage (`focusSessionId`), with the
  card marked `.is-focus`. A named session that is not one of the successes is refused
  (`not_successful_session`), never resolved to another.
- **The card states it.** The `Appointment proxy` cell prints the masked egress, its Copy control, the
  successful MEMBER (`Session: …` with `Open successful session`), the account and the last successful use
  — or an honest pending/unavailable state. `not reported` appears only when nothing is known.

### What the panel refuses to pretend

- It never changes a proxy on a live context, and it says so instead of showing a success.
- It never shows a browser state the snapshot does not carry ("not reported", not "closed").
- It never decides which proxy is *eligible* — the server does, and a refusal is shown by name
  (`proxy_reserved`, `proxy_not_found`, `proxies_insufficient`).

### Backend gaps (reported, not worked around)

1. **No route changes a session's visibility after creation.** `mode` is accepted by
   `POST /api/sessions` and `POST /api/sessions/from-profile` only; `PATCH /api/sessions/:id` accepts
   `proxyId` alone. The card therefore shows the visibility and the dialog sets it at creation; there
   is no "switch to headless" control, because inventing one would require a capability that does not
   exist.
2. **No route reports the browser's profile directory or its cookies**, by design: the card says
   "own profile", never a path.

---

## 9. Tests that pin this document


```
node test/run-all.js unit          # launch options, injection plan, bridge refusals, browser options
node test/run-all.js contract      # main-server boundary + two-session isolation through the bridge
node test/run-all.js integration   # real Chrome: the cPanel pages, browser-live, sessions-browser-ui
```

`test/integration/sessions-browser-ui.test.js` renders the Sessions page in Chrome against fixtures and
asserts what an operator sees: the browser badge and summary, the headed/headless words, "runs direct",
the exact body the create dialog posts, the `PATCH` a proxy change sends, the restart advice, and the
deletion copy that names the Chrome profile. `test/unit/session-browser-options.test.js` pins the same
contract at the API level, including the default visibility (HEADED) and the profile directory's removal.

`test/unit/organizer-actions.test.js` pins the Organizer contract of §5 (`lan: 'organizer'`) without Chrome:
the class and its four methods, the five standard fields and every refusal around them, the trusted `from`,
the main session resolved from the child's own `groupId` (never from the event), duplicates and stale
arrivals, `cross_group_routing` against a second main session, and the exact envelope a decision delivers —
five fields in `data`, routing metadata in `context`.

`test/unit/organizer-team.test.js` pins Part II of [`organizer-contract.md`](organizer-contract.md) without
Chrome (or with none but the `node:vm` document the facade is evaluated in): the plan and every way it can be
impossible, the per-member authentication gate, different members receiving different member targets and being
re-assigned, dependency/exclusivity/seat scheduling, the five distinct completion facts, duplicates,
out-of-order and stale-execution reports, a retry after a failed attempt, a member that disappears
mid-assignment, cross-team isolation, the answer `IFY.events.emit` really resolves with, and the unchanged
behaviour of a group that never declared a plan.


`test/unit/session-progress.test.js`, `test/unit/progress-group.test.js` and `test/unit/audio.test.js` pin §5's
progress contract: the four step outcomes and the `done`/`skip` distinction (`done` never rewrites a success,
a `skip` always carries its reason), the `audio` attribute (the eleven names accepted, `warning` accepted as
legacy, a file name/path/URL/unknown word dropped without refusing the event, and never inferred by the
server), the group aggregate's rules (one unit per step per child, a retry replaces a row, a `done` is not a
second unit, an in-flight child's unreported work is `running`, `percent` is `null` with no denominator, a
removed child takes its work with it), and the page's playback policy (the same sound restarts rather than
layers, a different one plays immediately, a refused autoplay is a result). `test/unit/session-group-progress.test.js`
pins the WIRING: a child's report produces exactly one `session.group` frame carrying the recomputed
aggregate, a duplicate produces none, and a removal re-announces the parent.
`test/unit/session-rotation-card.test.js` pins §6's card: `proxy` is the egress in force, `selectedProxy` is
the one waiting, a refused rotation rolls the selection back (the refusal, the re-claimed reservation and the
`proxy.changed` frame), and a successful one is visible at once. `test/unit/proxy-random.test.js` pins the
random draw: only eligible proxies, not the pool's first N, no duplicate under concurrent reservations, an
`insufficient_proxies` refusal that reserves nothing, and a manual pick/rotation walk that uses no randomness.

`test/unit/browser-relay.test.js` pins the egress relay of §5: `set()` is the rotation — the next connection
leaves through the new upstream, and **the tunnels opened on the old one are drained**, because a browser pools
its connections and would otherwise keep leaving through the address it was just refused on (a connection
opened after the swap is untouched, and the drain reports itself as finished).
`test/unit/proxy-rotation.test.js` pins both halves of the rotation's answer: a running session rotates
**live** — nothing scheduled, no launch — and a running browser whose egress cannot be moved is answered
`restart: 'scheduled'` / `resume: 'document_start'` with exactly one relaunch scheduled **after** the answer,
the lock held until it is done, and the same session (same id, same persistent profile) coming back.
`test/unit/session-groups.test.js` pins the parent Stop of §8: it **preempts** a group start that is still
opening children (never `group_busy`), cancels a child that only reaches `starting` during the sweep, and
refuses any start asked for in that window (`group_stopping`).

`test/unit/session-egress-guard.test.js` pins §6's fail-closed egress rule — the suite that would have caught
the silent direct fallback: a resolvable proxy is measured carrying the traffic through the upstream (a request
through the relay the launch was given arrives at the target stamped by the proxy), a session with no proxy
still runs direct, a session whose proxy record was deleted **refuses the launch** (`proxy_unavailable`,
`proxy_unresolved`, no Chrome, no relay bound, no rotation to another egress), a live apply that would go direct
is refused instead of handing the relay `null`, a clear never turns a proxy session direct, and the snapshot
reports the selected proxy and the applied upstream separately (`healthy: false` when they disagree).

The refusal contract of §6.1 is pinned by three suites, and they fail if the client goes back to reporting
a block page as a completed run:

| suite | what it proves |
| --- | --- |
| `unit/browser-signals.test.js` | every wording the portal uses is classified, the words alone are never enough, and the launch sends a language **list** |
| `unit/session-cooldown.test.js` | a refusal records a durable cooldown, the next start is refused **without launching**, it expires, and a non-site failure sets none |
| `integration/site-block.test.js` | real Chrome against a local server serving the portal's own pages: `site_blocked` / `site_region_refused` / `site_rate_limited`, the payload is not run on a block page, and a stale clearance cookie is dropped **once** |

`integration/browser-live.test.js` measures the language profile **on the wire** (`Accept-Language:
en-MA,en;q=0.9`, `navigator.languages = ['en-MA','en']`) rather than trusting the launch options, because
the defect these tests exist for was visible only in what the browser actually sent.


`test/integration/browser-live.test.js` is the one that cannot be faked: it launches the installed
Chrome through the real manager, serves a page whose FIRST statement is a site script, and asserts the
payload ran **before** it, in the main world, with the documented locale, time zone, window and
`navigator.webdriver === false` — and that a cookie written before a stop is still there after the next
start on the same profile.

| the session's profile was deleted | `profile_missing` |
| the local authorization lapsed | `unauthorized` (from the gate) |
| `proxy.set` / `proxy.clear` | `not_supported` — the egress is the session's relay, and a payload asks with `actions / proxy / rotation` |
| `proxy.status` | the proxy this document leaves by: `{ proxyId, upstreamId, direct, relay }` — a READ, so a payload can remember which proxy created the appointment it holds |
| an `actions` event with no `lan` | `action_class_required` |
| a `lan` this server has no class for | `unknown_action_class` |
| an `action` that class does not serve | `unknown_action` |
| `ui.render` without an `id` / `label` | `action_id_required` / `action_label_required` |
| `ui.render` with a `disappear` that is not `on`/`off` | `invalid_disappear` |
| `ui.trigger` for an id this session never registered | `action_not_found` |
| `ui.trigger` while the session is not running | `session_not_open` |
| `ui.trigger` for an id already being handled | `action_in_progress` |
| a payload with no handler for the action | `action_unhandled` |
| a document that never answered | `action_undelivered` |
| an `actions` event the manifest does not declare | `invalid_delivery` |

The bridge never resolves a value itself: it calls `dataScope.forSession(sessionId)`, the same resolver
the panel's `/api/variables` routes use, so a payload and the panel can never disagree about whose
values they are looking at.

### The ordering facts the code depends on

1. **The binding may arrive AFTER the payload's first call.** Playwright installs an exposed binding with
   its *own* document-start script, and that script can run after the one that installs `window.IFY`.
   The facade therefore never reads the binding once: it waits for it briefly (`BRIDGE_WAIT_MS`, always
   inside the request's own budget) and only then reports `bridge_unavailable`. Without this, a payload
   that reports at `document_start` — which is the whole point of injecting there — was answered
   *"the IFY runtime is not attached to this document"* on its very first call.
   `test/integration/browser-live.test.js` proves both halves: the binding really is absent at
   document_start, and the first report still reaches Node.

2. **Playwright's binding source has no `tabId`.** It calls the handler with `{ context, page, frame }`,
   while every authorization check asks for the LOCAL page key the session's runs are recorded under. So
   `createSessionBridge({ frame: () => ({ tabId, frameId }) })` supplies it (`runtime.js` passes its own
   `localTabId`), and a source that ever *does* name a tab still wins.

3. **THE RUN IS NAMED BEFORE THE DOCUMENT EXISTS.** The payload starts at document-start, so its *first*
   request is already on the wire before the server could call `inject()` — which is why the execution id
   is minted in `runtime.open()`, reported through `onExecution` **before** the first `goto`, and adopted
   (never re-minted) by `inject()`. `session/controller.js#start()` claims the run's frame *before* it
   opens the browser for the same reason: the shared authorizer resolves a request through the frame's
   owner, and a run created after the navigation is a run the payload cannot name. Getting this wrong
   produces exactly

   ```
   unauthorized / execution_required — "the request does not name the run it belongs to"
   ```

   and, because the payload's first line is uncaught, a failed run.
   `test/integration/session-first-request.test.js` pins it: the document answers *before* the record is
   stamped (`String(__ifyDocument.executionId) === 'null'` at that instant), the run id the server records
   equals the one stamped afterwards, and reverting the mint reproduces the refusal above.

   A document's record is still born WITHOUT a stamp — `inspect().ran` means "this document has been
   injected", and `decide()` depends on it to tell a fresh document from a reused one.

4. **A forwarded event carries its sender's frame.** `event.send` hands the dispatcher
   `{ sessionId, executionId, url, pageId, tabId, frameId }`. The dispatcher passes that context to the
   forward path, which authorizes with the same rule — so without the frame every `server`/`both` event was
   refused with *"the request has no tab context"* before the main server was ever asked.
   `test/unit/browser-bridge.test.js` pins the context, and
   `test/integration/session-first-request.test.js` drives a `delivery: server` event through the real
   dispatcher, the real authorizer and a real browser.
