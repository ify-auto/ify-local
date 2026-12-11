# The Organizer contract — one main session routes its children

**This document is canonical.** Two codebases implement it: the local server (this workspace, `local/`) and
the payload (the other workspace, `spawner/`). Neither side may change a field, an action name or a refusal
code without changing this file first — the payload's Organizer is written against exactly what is below.

## 1. What it is, and what it is not

The Organizer is an **action class on the existing `actions` event**, exactly like `proxy` and `ui`. There is
**no second transport**: no WebSocket, no command queue, no second event type, no direct session-to-session
channel, and no new manifest declaration. A child payload emits the `actions` event it already declares; the
local server validates it, routes it through the child's **owning main session**, and answers on the same
round trip. A decision travels back on the same delivery hook the operator's buttons already use
(`window.__ifyDeliver`, on the reserved actions channel).

```
sub-session (child)                      local server                       sub-session (child)
        |                                     |                                    |
        |  IFY.events.emit('actions',         |                                    |
        |    { lan:'organizer', action:'report', data:{…} })                      |
        |-----------------------------------> |                                    |
        |                                     |  ActionsHandler → OrganizerHandler  |
        |                                     |  → session manager: the MAIN        |
        |                                     |    SESSION owns the relationship    |
        |  <--------------------------------- |  answer: recorded / duplicate / …   |
        |                                     |                                    |
   (a member of the main session)            |                                    |
        |  … action:'decision', to:'<child>'  |                                    |
        |-----------------------------------> |  validated against the SAME main    |
        |                                     |  session, then delivered            |
        |                                     |  ----------------------------------> |  IFY.events.on('actions', …)
```

**Vocabulary, mapped onto what the server already has.** The main session is the **parent container** the
session manager already keeps (`groupId`: one row per batch creation, read through `groups()`,
`groupStatus()` and `childrenOf()`). A sub-session is a **child of that container** — an ordinary
`AutomationSession` carrying `groupId`. Nothing here creates a second registry: the handler resolves and
authorizes through the session manager, which remains the only authority on which sessions exist and who
belongs to whom.

| the contract's word | in this codebase |
| --- | --- |
| main session | the parent container (`GROUP-…`), as `sessions.group(id)` reports it |
| sub-session (child) | a session whose `groupId` is that container |
| the child's own id | `IFY.context().sessionId` in that child's document (its local session id) |
| the main session id | the container id — a child learns it from the first accepted report's `mainSessionId` |

A session created **alone** has no main session (`groupId === null`) and may not use the Organizer: it is
refused with `not_a_child_session`. That is deliberate — the Organizer is about one main session's children,
and a standalone session has nobody to route to.

## 2. The event envelope

An Organizer event is an ordinary `actions` event, so the envelope is the one the manifest declares and the
dispatcher delivers:

```js
// payload → server  (the child's own declaration must include: { "type": "actions", "delivery": "local" })
await IFY.events.emit('actions', {
  lan: 'organizer',
  action: '<report | decision>',
  data: { id, from, step, status, target }
});
```

`lan` names the action class, `action` the method under it, `data` the action's own argument — the same three
fields every action class reads. **Routing metadata never enters the standard event**: the one action that
needs it (`decision`) carries its recipient beside the five-field event, never inside it (see §5).

## 3. The five standard fields

Every Organizer event has **exactly** these five fields. Nothing else is accepted inside the standard event:
an extra key is refused with `unknown_event_field`, naming it, because a field neither side documented is a
field one side invented.

| field | meaning | rules |
| --- | --- | --- |
| `id` | unique event identity | non-empty string, at most 64 characters, `[A-Za-z0-9._-]` only. Unique **per originating session** (§6) |
| `from` | originating sub-session id | non-empty string. It must equal the emitting document's own session id (`IFY.context().sessionId`) — the server cross-checks it against the trusted bridge identity and refuses a mismatch (§7) |
| `step` | step name concerned | non-empty string, at most 64 characters, `[A-Za-z0-9._-]` only (e.g. `login`, `slots`, `book`) |
| `status` | actual status reported | one of the five values below — the **observed** state |
| `target` | status the current attempt is intended to achieve | one of the five values below — the **desired** outcome for this attempt |

`status` and `target` are **never interchangeable**. `status` answers "what is true now"; `target` answers
"what is this attempt trying to reach". `status: "running", target: "success"` and `status: "fail",
target: "success"` are two different events with the same target, and a reader that confuses them is reading
a report as an instruction.

Both are trimmed and lowercased by the server, and the accepted value is echoed back in the answer. An
unrecognized value is refused — never coerced, never defaulted.

| allowed value | meaning |
| --- | --- |
| `running` | in progress |
| `success` | finished, worked |
| `fail` | finished, did not work |
| `skip` | deliberately not attempted |
| `stopped` | ended by an instruction (a decision, or the operator) |

## 4. Action names

`lan: "organizer"` serves exactly two methods. They are the complete list (`static actions` in
`src/events/handlers/organizer-handler.js`); any other name is refused with `unknown_action`, and any other
`lan` with `unknown_action_class`. There is no method discovery and no prototype walking.

| action | direction | what it does |
| --- | --- | --- |
| `report` | sub-session → its main session | one child reports an Organizer event. The server validates it, records it under the **owning main session**, de-duplicates it, and answers the reporter |
| `decision` | a member of the main session → one child | the main session tells **one** child what to do. The server validates that both ends belong to the same main session and delivers the event into the target child's document |

A `report` never triggers an automatic broadcast, and a `decision` is never issued by the server on its own:
**the main session decides, the server routes.** The one decision the server already owns — "one child
finished, so its siblings stop" — stays where it is (`progress`, and the group completion rule) and is not
duplicated here.

## 5. `organizer / report` — payload to server

### Request

```js
const answer = await IFY.events.emit('actions', {
  lan: 'organizer',
  action: 'report',
  data: {
    id: 'R-7f3a-01',                 // this event's own id, unique for THIS child
    from: IFY.context().sessionId,   // the child's own session id — cross-checked, never trusted alone
    step: 'slots',
    status: 'running',
    target: 'success'
  }
});
```

### Answer (resolves)

```js
{
  ok: true,
  mainSessionId: 'GROUP-…',     // the main session this child was routed through
  childId: 'SESSION-…',         // == the trusted emitting session (never data.from)
  event: { id, from, step, status, target },
  accepted: true,               // false when this id was already recorded (duplicate)
  duplicate: false,
  stale: false,                 // true when a `running` report arrived after a terminal one (§6)
  position: 4,                  // this main session's 1-based arrival counter
  step: { status: 'running', target: 'success', position: 4 },              // the step's state after this event
  previous: { status: 'running', target: 'success', position: 2 } | null,   // what the step said before
  children: [ { id: 'SESSION-…', label: 'Main', state: 'OPEN' }, … ],       // the main session's roster
  at: '2026-12-10T18:40:10.726Z'
}
```

`children` is the roster the reporting child may address with a `decision` — ids, labels and the state the
session manager already reports. It is the same list the parent's card shows; nothing secret is in it, and a
child can address no one who is not on it.

### Refusals (rejects)

The promise **rejects** with an `Error` carrying `.code` (the refusal name) — the shape
`actions / ui / render` already produces:

```js
try {
  await IFY.events.emit('actions', { lan: 'organizer', action: 'report', data: { … } });
} catch (error) {
  error.code;     // 'identity_mismatch' | 'invalid_status' | 'not_a_child_session' | …
  error.message;  // one human sentence
}
```

## 6. Duplicates, ordering and out-of-order events

The main session keeps **one ledger per main session**, in memory, written by the server:

- `id` is unique **per originating session**: the ledger key is `from + '|' + id`. Two children may each use
  `R-01`; that is two events, not a collision. A repeat of the same key is a **duplicate**: the first
  occurrence stands, the answer is `accepted: false, duplicate: true` with the FIRST event's position, and
  nothing is re-recorded — so a repeated decision is never delivered twice.
- `position` is assigned on acceptance: one counter per main session, starting at 1, in arrival order. It is
  how a member of the main session tells which of two reports it read first — **the server never reorders**.
- **Terminal statuses are sticky.** `success`, `fail`, `skip` and `stopped` are terminal. When a report
  carries `status: "running"` for a `(from, step)` whose recorded status is already terminal — the classic
  out-of-order arrival — the event is still recorded (it counts, and it takes a position) but it answers
  `stale: true` and does **not** move the step back to `running`. A terminal state is never cleared by a
  stale `running`; only a later report can replace it. `previous` in the answer carries what the step said
  before.

Both directions share the ledger, so a main session owns one ordered record of what its children reported and
what it decided, in the order the server saw it.

## 7. Identity, trust and the main session's ownership

**Identity comes from the bridge, never from the event.** Every payload call into the local server is made
through the Playwright binding of the document that made it (`src/browser/bridge.js`), and that binding is
built for ONE session and closure-binds it. So the server knows the emitting session before it reads a single
field, and it treats that as the truth:

| what the server uses | where it comes from | trusted? |
| --- | --- | --- |
| the emitting session id | the bridge's own closure for that document | **yes** |
| the run (`executionId`) and the page | minted by the server for that document | **yes** |
| `data.from` | the event | **no** — cross-checked against the emitting session; a mismatch is `identity_mismatch` |
| `data.id`, `data.step`, `data.status`, `data.target` | the event | **no** — validated field by field |
| the main session | `groupId` of the **server's own** session record | **yes** |

The rules the server applies, in order, for both actions:

1. the emitting session must exist in the registry (a document belonging to no live session is refused with
   `unknown_child_session`);
2. that session must carry a `groupId` (`not_a_child_session` when it does not), and the parent row must
   still exist (`unknown_main_session` when it does not — its children outlived their container);
3. `data.from` must equal the emitting session id (`identity_mismatch`) — a child cannot report on behalf of
   another session, and cannot make another session look like the source;
4. for a `decision`, the **recipient** must be a member of the *same* main session (`unknown_recipient`,
   `cross_group_routing`), and must not be the caller (`self_routing`).

A child therefore never controls another child directly: it can only ask the server, the server resolves the
relationship from **its own** records, and the only thing that ever reaches another document is an event the
owning main session was entitled to send.

## 8. `organizer / decision` — the main session tells one child

### Request (from a member of the main session)

```js
const answer = await IFY.events.emit('actions', {
  lan: 'organizer',
  action: 'decision',
  data: {
    to: 'SESSION-…',                    // the recipient: ONE child of the same main session
    correlates: 'R-7f3a-01',            // optional: the report id this decision answers (§9)
    event: {                            // the standard five fields, unchanged
      id: 'D-7f3a-02',
      from: IFY.context().sessionId,    // the caller's own session id — cross-checked
      step: 'slots',
      status: 'stopped',
      target: 'success'
    }
  }
});
```

The request is **strictly** `{ to, correlates?, event }`: the recipient and the correlation id are routing
metadata that live beside the standard event, never inside it. Any other key is refused with
`unknown_event_field`, and a missing `to` with `recipient_required`.

### What the recipient's document receives

The server delivers this into the target child's own page, on the same reserved channel the operator's button
triggers already use:

```js
{
  type: 'actions',
  lan: 'organizer',
  action: 'decision',
  data: { id, from, step, status, target },      // the standard five fields, exactly as validated
  context: {
    sessionId: 'SESSION-…',   // the RECIPIENT's own session id (what IFY.context() reports there)
    pageId: 'MAR-SPN',        // the recipient's page
    executionId: 'EXEC-…',    // the recipient's run
    mainSessionId: 'GROUP-…', // transport: the main session that routed this
    routedBy: 'SESSION-…',    // transport: the member that asked for the delivery
    requestedBy: 'payload',   // transport: who asked ('payload' for a document)
    correlates: 'R-7f3a-01',  // transport: the report this answers, when the caller gave one
    at: '2026-12-10T18:40:10.726Z'
  }
}
```

The recipient reads `envelope.data` for the decision (with the same `status`/`target` distinction a report
has) and `envelope.context.mainSessionId` to know **which main session** routed it. Nothing else about the
sender travels: the recipient never receives another child's answer, and the delivered event carries no
executable content — it is data, and the payload decides what to do with it.

### Answer (resolves, to the caller)

```js
{
  ok: true,
  mainSessionId: 'GROUP-…',
  childId: 'SESSION-…',      // the recipient the decision reached
  routedBy: 'SESSION-…',     // the caller (the trusted emitting session)
  delivered: true,           // the recipient's document received it
  handled: true,             // the recipient had an `IFY.events.on('actions', …)` listener that ran
  responses: 1,              // how many handlers answered (never their content)
  position: 5,
  duplicate: false,          // true when this decision id had already been delivered
  event: { id, from, step, status, target },
  correlates: 'R-7f3a-01' | null,
  at: '2026-12-10T18:40:10.726Z'
}
```

`handled: false` is a **successful delivery to a document that has no listener** — the recipient simply did
not opt in. It is not a failure, and it does not change what is recorded.

### Refusals

| when | refusal |
| --- | --- |
| the recipient is not a session at all | `unknown_recipient` |
| the recipient exists but belongs to another main session (or stands alone) | `cross_group_routing` |
| the caller addresses itself | `self_routing` |
| the recipient's browser is not open, so there is no document to deliver to | `session_not_open` |
| the recipient's runtime holds no page | `browser_unavailable` |
| the delivery hook failed, or the document did not answer | `action_undelivered` |

**A decision that was not delivered is not recorded.** The ledger holds only decisions that reached a
document, so a failed delivery leaves the same `id` usable for a retry; a delivered one is idempotent — the
same `id` again answers `duplicate: true, delivered: false` and is not delivered a second time.

## 9. Correlation

Four values, each with one job — none of them is a second identity:

| value | who mints it | what it correlates |
| --- | --- | --- |
| `data.id` | the originating session | one event. Unique per originating session; the duplicate key is `from + '|' + id` |
| `data.from` | the originating session (as a **claim**, cross-checked) | which session the event is about |
| `context.correlates` | the caller of a `decision` (optional) | the report id the decision answers |
| `position` | the server | the arrival order inside one main session |

A payload that wants an end-to-end trail keeps its own report id (it minted it), passes it as `correlates`
when it decides, and reads it back from `context.correlates` in the recipient. **The server adds nothing:** it
does not rewrite `data.from`, it does not generate ids, and it does not label a decision with the report it
happened to read — a correlation the initiator did not state is not invented.

The recipient can also correlate with the two identities the delivery carries: `context.mainSessionId` (the
main session that routed it) and `data.from` (the member that originated it).

## 10. Every refusal, in one table

Both actions share a prologue: an `actions` event that is not an object is `invalid_event`, and one with no
`lan`/`action` is refused by the ActionsHandler (`action_class_required`, `action_required`,
`unknown_action_class`, `unknown_action`) before any of this runs.

| refusal | raised when |
| --- | --- |
| `unauthorized` | the call carries no trusted session (no document binding) |
| `invalid_event_data` | `data` is missing, not an object, or not the shape the action requires |
| `unknown_event_field` | `data` (or the `decision` request) carries a key that is not documented here |
| `event_id_required` | `id` is missing or blank |
| `invalid_event_id` | `id` is longer than 64 characters or holds a character outside `[A-Za-z0-9._-]` |
| `from_required` | `from` is missing or blank |
| `identity_mismatch` | `from` is not the trusted emitting session id |
| `step_required` | `step` is missing or blank |
| `invalid_step` | `step` is longer than 64 characters or holds a character outside `[A-Za-z0-9._-]` |
| `status_required` | `status` is missing |
| `invalid_status` | `status` is not one of the five values |
| `target_required` | `target` is missing |
| `invalid_target` | `target` is not one of the five values |
| `unknown_child_session` | the emitting session is not in the registry |
| `not_a_child_session` | the emitting session belongs to no main session (`groupId` is null) |
| `unknown_main_session` | the emitting session's parent row is gone |
| `recipient_required` | a `decision` names no `to` |
| `self_routing` | a `decision` addresses the caller itself |
| `unknown_recipient` | `to` names no session at all |
| `cross_group_routing` | `to` names a session of another main session, or a standalone session |
| `session_not_open` | the recipient exists but its browser is not open, so there is no document |
| `browser_unavailable` | the recipient's runtime holds no page (a stop raced the decision) |
| `action_undelivered` | the delivery hook failed, or the recipient's document did not answer |

A refusal is always `{ ok: false, error, message }` on the server side, which the bridge turns into a rejected
promise in the payload, with `error.code` set to the refusal name.

## 11. What the Organizer deliberately does not do

- **No policy.** The server routes and records; it does not decide that a failed step should be retried, that
  a success should stop the siblings, or that a step should be skipped. Those are the payload's decisions,
  expressed as `decision` events. The one group-wide rule the server already has — one winner stops the
  others, driven by `progress` — is untouched.
- **No persistence.** The ledger is in memory and dies with the process; after a restart a child's replayed
  report is recorded as new. Nothing is written to SQLite, because nothing here is the record of a run — that
  is the session's progress and the main server's history.
- **No replay.** A child that was stopped and restarted re-reports its current state. The step map is written
  by arrival, and a stale `running` never resurrects a terminal step (§6).
- **No broadcast.** A `decision` reaches exactly one child. Fan-out is the main session's loop, so every
  delivery has its own answer, its own id and its own position.
- **No ordering claim across children.** `position` is a fact about arrival at this server, not a claim about
  what happened first in the world. A payload that needs causal order carries its own values in `step` and
  `id`.
- **Bounded memory.** The newest 200 events, 500 ids and 200 step states per main session are kept; older
  entries are dropped. A duplicate arriving after its id was dropped is treated as new — the honest limit of
  a routing table that is not a journal.
- **No operator route.** Nothing here is reachable from the cPanel's HTTP surface: an Organizer event comes
  from a session document, exactly like `proxy.rotation` and `ui.render`. If an operator-driven decision is
  wanted later, it belongs on the existing `/api/sessions/:id/actions` shape as `actions / organizer /
  decision` — not as a new transport.

## 12. Both directions, end to end

```js
// A CHILD — reports what it is doing, and listens for instructions.
const mine = IFY.context().sessionId;

await IFY.events.emit('actions', {
  lan: 'organizer', action: 'report',
  data: { id: 'R-01', from: mine, step: 'login', status: 'running', target: 'success' }
});
// → { ok: true, mainSessionId: 'GROUP-…', position: 1, children: [ … ] }

IFY.events.on('actions', async (envelope) => {
  if (envelope.lan !== 'organizer' || envelope.action !== 'decision') return { ok: true };
  const { id, from, step, status, target } = envelope.data;
  // `status` is the state the main session wants this step to be in; `target` is what it wants reached.
  if (status === 'stopped') { stopMyStep(step); return { ok: true, ack: id }; }
  return { ok: true };
});
```

```js
// A MEMBER OF THE MAIN SESSION — reads the roster from its own last report, then decides.
const roster = (await IFY.events.emit('actions', {
  lan: 'organizer', action: 'report',
  data: { id: 'R-02', from: mine, step: 'slots', status: 'success', target: 'success' }
})).children;

for (const child of roster) {
  if (child.id === mine) continue;                        // never address yourself
  await IFY.events.emit('actions', {
    lan: 'organizer', action: 'decision',
    data: {
      to: child.id,
      correlates: 'R-02',
      event: { id: `D-${child.id.slice(-4)}`, from: mine, step: 'slots', status: 'stopped', target: 'success' }
    }
  });
}
```

## 13. Where this contract lives, and what pins it

| piece | file |
| --- | --- |
| the canonical contract (this document) | `local/docs/organizer-contract.md` |
| the Chromium-facing summary, and the payload's entry points | `local/docs/browser-contract.md` (§5, `lan: 'organizer'`) |
| the action class and its allowlist | `local/src/events/handlers/organizer-handler.js` |
| registration under `lan: 'organizer'` | `local/src/events/handlers/actions-handler.js` |
| the ledger, the ownership rules and the delivery call | `local/src/session/manager.js` (`organizerReport`, `organizerDecision`) |
| delivery into one document | `local/src/session/session.js` (`deliverAction`) → `local/src/browser/runtime.js` (`deliverAction`) |
| the tests that pin it | `local/test/unit/organizer-actions.test.js` |

**The payload's side is implemented in the other workspace** (`spawner/`, by its own session) and must match
this document exactly: the action names, the five fields, the `{ to, correlates?, event }` request shape, the
delivered `context`, and the refusal codes above. Nothing in this document may be changed on one side only.

