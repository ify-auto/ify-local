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

**Part I of this document (below) is the routing protocol and is unchanged. Part II is what happens when the
payload declares ONE shared workflow for those children**: the main session becomes the team's coordinator, and
its children become members that are given individual responsibilities (§14–§21). A main session that declares
no plan behaves exactly as Part I describes.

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

**These five words are the Organizer's, and only the Organizer's.** The `progress` event a payload also
sends has its own, slightly wider vocabulary (`success`, `fail`, `skip`, `done`), because a *step the payload
displayed* has one fact the Organizer does not need: `done` — "this step was already successful and was not
executed again", the report a retry or a resume makes when it meets its own earlier result. `done` is never a
`status` here: a member whose step already succeeded reports `success` (that is what the step IS), and its
progress stream reports `done` so the operator can tell a step that ran from a step that was met again. The
two vocabularies describe the same workflow at two levels; neither substitutes for the other. §18 states how
the two are kept consistent.

## 4. Action names

`lan: "organizer"` serves exactly four methods. They are the complete list (`static actions` in
`src/events/handlers/organizer-handler.js`); any other name is refused with `unknown_action`, and any other
`lan` with `unknown_action_class`. There is no method discovery and no prototype walking.

| action | direction | what it does |
| --- | --- | --- |
| `report` | sub-session → its main session | one child reports an Organizer event. The server validates it, records it under the **owning main session**, de-duplicates it, and answers the reporter. With a team (§14) it is also the coordination input |
| `decision` | the team's coordinator → one child | the main session tells **one** child what to do. The server validates that both ends belong to the same main session and delivers the event into the target child's document. In a team, only the coordinator may send one (§12) |
| `plan` | a member of the main session → its main session | **declares the shared workflow** — the steps, their dependencies, their exclusivity, the member targets, the one authentication step and the final objective. The caller becomes the team's **coordinator**. One plan per main session (§15) |
| `team` | any member of the main session → its main session | **reads the team**: the objective, the shared steps, the assignments, the members, the caller’s own authentication and its own assignment. A read, and a reconciliation point (§19) |

A `report` never triggers an automatic broadcast, and a `decision` is never issued by the server on its own:
**the main session decides, the server routes.** The one decision the server already owns — "one child
finished, so its siblings stop" — stays where it is (`progress`, and the group completion rule) and is not
duplicated here; in a team that rule stands down (§18.4).

The two team actions are additions, not replacements: a main session that never declares a plan behaves
exactly as this document described before they existed, and `report`/`decision` keep their answer shapes
(plus the three additive fields of §5.1).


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
  auth: { step, required, authenticated, state, executionId, at } | null,   // §17 — this member's gate
  assignment: { id, target, steps, member, executionId, attempt, state, reason, at } | null,  // §16
  team: { … } | null,           // §19 — the whole team view, `null` when no plan was declared
  at: '2026-12-10T18:40:10.726Z'
}
```

`children` is the roster the reporting child may address with a `decision` — ids, labels and the state the
session manager already reports. It is the same list the parent's card shows; nothing secret is in it, and a
child can address no one who is not on it.

`auth`, `assignment` and `team` are **additive**: they are present on every accepted report, and they are
`null` on a main session that never declared a plan. They never change what the five-field event means.

### 5.1 What the payload actually receives

The reporter made ONE call (`IFY.events.emit('actions', …)`), and what its promise resolves with is **this whole
object** — the five-field event is a FIELD of it (`event`), not the answer.

```js
const answer = await IFY.events.emit('actions', { lan: 'organizer', action: 'report', data: { … } });
answer.mainSessionId;   // 'GROUP-…'
answer.position;        // 4
answer.team.state;      // 'running'   (or null — no plan)
answer.assignment;      // the member target this child now holds, or null
answer.event;           // { id, from, step, status, target }
```

**Why this needs stating.** The facade used to unwrap *any* answer that had an `event` key and hand the payload
only that key — a rule written for a forwarded event, where the main server's own answer carries `event`. Every
Organizer answer carries an `event`, so a report quietly resolved to the five fields and the roster, the
position and (now) the team view were lost. The rule is now the DELIVERY MODE, never the shape of the answer:

| the event's delivery (§ dispatcher) | what `IFY.events.emit` resolves with |
| --- | --- |
| `local` (Organizer, `progress`, `ui`, `proxy`, `slots`) | the handler's whole answer |
| `server` | the main server's own `event`, exactly as before (`delivery: 'server'` is stamped on that answer) |
| `both` | the main server's `event` (the dispatcher's wrapper keeps `local`, `server`, `dispatched`, `forwarded`) |
| `off` | `{ ok: true, type, delivery: 'off', dispatched: false, forwarded: false }` |

A refusal still rejects the promise with `error.code` set to the refusal name (§10), unchanged.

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
- **With a team the step key is ATTEMPT-SCOPED** (`(from, step, assignment)`), §16. The sticky rule is
  unchanged *inside* one attempt — a late `running` still cannot reopen a step that attempt already decided —
  but a **retry is a new attempt**, so its `running` is not stale. The payload writes nothing extra: the server
  resolves which attempt a report belongs to from the assignment it handed that member.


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
   `cross_group_routing`), and must not be the caller (`self_routing`);
5. in a **team**, the caller of a `decision` must be the recorded coordinator (`not_coordinator` otherwise):
   members report and receive assignments, and a team has one voice.

A child therefore never controls another child directly: it can only ask the server, the server resolves the
relationship from **its own** records, and the only thing that ever reaches another document is an event the
owning main session was entitled to send.

The team protocol uses the same identity with no second source: the member an `auth` report authenticates is
the **trusted emitting session**, and the `executionId` the bridge supplies is recorded with it, so a report
from a previous execution cannot mutate the current team (§17.3).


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

### 10.1 The team protocol's refusals

Refused by name, never repaired. A plan the server "fixed" would be a workflow nobody wrote.

| refusal | raised when |
| --- | --- |
| `plan_required` | a `plan` request carries no `plan` |
| `invalid_plan` | `plan` is not an object |
| `unknown_plan_field` / `unknown_step_field` / `unknown_target_field` | a documented object carries an undocumented key (the refused key is named) |
| `plan_id_required` / `plan_id_invalid` | the plan has no id, or an id that is not `[A-Za-z0-9._-]{1,64}` |
| `steps_required` / `too_many_steps` | no steps, or more than 50 |
| `invalid_step` | a step entry is not an object |
| `step_id_required` / `step_id_invalid` / `duplicate_step` | a step id is missing, malformed, or declared twice |
| `invalid_depends` / `self_dependency` / `unknown_dependency` / `dependency_cycle` | `depends` is not an array of ids, names the step itself, names a step the plan lacks, or forms a cycle |
| `invalid_exclusive` / `invalid_seats` / `invalid_optional` / `invalid_retries` | a step's declared flag/count has the wrong type or is out of range (seats 1–50, retries 0–20) |
| `auth_step_required` / `unknown_auth_step` / `auth_step_dependency` | the plan names no authentication step, names one it does not declare, or wires it into the dependency graph |
| `invalid_target` / `target_id_required` / `target_id_invalid` | the objective is not `{ id?, requires? }`, or its id is missing/malformed |
| `invalid_requires` / `unknown_requires` / `required_optional_step` | `requires` is not an array of ids, names an undeclared step or the gate, or requires an optional step |
| `invalid_targets` / `too_many_targets` / `duplicate_target` / `unknown_target_step` / `duplicate_target_step` / `uncovered_step` | a member target is malformed, duplicated, covers an undeclared or the auth step, is covered twice, or a step is covered by none |
| `reserved_target_id` | a member target uses `auth`, the id the server reserves for the gate assignment |
| `not_coordinator` | a plan comes from any member but the server's designated coordinator (§15 rule 1), or a `decision` from a member that is not the team's |
| `plan_locked` | the coordinator declares a DIFFERENT plan for a main session that already has one |
| `auth_not_skippable` | an `auth` report carries `status: "skip"` |
| `auth_not_assigned` | an `auth` report arrives while the member holds no AUTH assignment (§17.1.1) |
| `not_the_auth_step` | an `auth`-shaped report names a step that is not the plan's own `auth` |
| `auth_not_ordinary_work` | the plan's `auth` step is reported as ordinary work instead of against its own assignment |
| `not_authenticated` | a member reports ordinary work, or is considered for it, before passing its own gate |
| `no_assignment` | the reported step is not part of any assignment this member holds |
| `assignment_closed` | the reported step belonged to an attempt that is already closed |
| `not_a_team_member` | the trusted session is not a member of the main session's team |
| `session_not_open` | an assignment found a member whose browser is not open (it is rolled back, never held) |


## 11. What the Organizer deliberately does not do

- **No policy of its own.** The server routes and records, and (in a team) it schedules **exactly what the
  payload's plan declares**: which steps exist, what depends on what, what may run twice, how many retries a
  step is entitled to. It never invents a step, a sequence, a retry or a parallel branch, and it never decides
  that a failed step *should* be retried — `retries` in the plan says whether it may be. Outside a team it does
  not even do that: a report is recorded, and a member of the main session decides.
- **No persistence, no replay claim.** The ledger and the team are in memory and die with the process (§20).
  After a restart a child's replayed report is recorded as new, and the team must be declared again. Nothing is
  written to SQLite: the run's own record is the session's progress and the main server's history.
- **No broadcast.** A `decision` and an `assignment` reach exactly one child. Fan-out is the main session's
  loop (or, in a team, one scheduling pass per member), so every delivery has its own answer and its own id.
- **No ordering claim across children.** `position` is a fact about arrival at this server, not a claim about
  what happened first in the world. A payload that needs causal order carries its own values in `step` and
  `id`.
- **Bounded memory.** The newest 200 events, 500 ids and 200 step states per main session are kept, and the
  newest 100 assignments. Older entries are dropped; a duplicate arriving after its id was dropped is treated as
  new — the honest limit of a routing table that is not a journal.
- **No operator route.** Nothing here is reachable from the cPanel's HTTP surface: an Organizer event comes
  from a session document, exactly like `proxy.rotation` and `ui.render`. If an operator-driven decision is
  wanted later, it belongs on the existing `/api/sessions/:id/actions` shape as `actions / organizer /
  decision` — not as a new transport.
- **No browser work of its own.** The server delivers an assignment into a document and reads whether a handler
  ran. What the member does with it is the payload's business; nothing in this server knows what a step means.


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
| the ledger, the ownership rules, the deliveries and the team glue | `local/src/session/manager.js` (`organizerReport`, `organizerDecision`, `organizerPlan`, `organizerTeam`, `#teamSync`, `#teamTick`) |
| the team's state machine — plans, steps, members, assignments, scheduling, completion | `local/src/session/team.js` |
| delivery into one document | `local/src/session/session.js` (`deliverAction`) → `local/src/browser/runtime.js` (`deliverAction`) |
| the payload-visible answer shape (§5.1) | `local/src/browser/facade.js` (`IFY.events.emit`) |
| the tests that pin it | `local/test/unit/organizer-actions.test.js`, `local/test/unit/organizer-team.test.js` |

**The payload's side is implemented in the other workspace** (`spawner/`, by its own session) and must match
this document exactly: the action names, the five fields, the `{ to, correlates?, event }` request shape, the
plan shape, the assignment delivery, the delivered `context`, and the refusal codes above. Nothing in this
document may be changed on one side only.

---

# Part II — the team

Everything above is the routing protocol and is unchanged. What follows is what a main session does when its
payload declares **one shared workflow for its children**: it becomes the coordinator, and the children become
members of one automation team.

## 14. One team, many member targets

The main session owns the **objective**; a member owns **one responsibility at a time**. Three concepts, never
confused:

| concept | what it is | who owns it |
| --- | --- | --- |
| **team target** (`plan.target`) | the ONE objective the whole team exists to reach, with the steps it requires | the main session; never handed to a member |
| **member target** (`assignment.target`) | one responsibility drawn from the plan, given to one member for as long as it takes | assigned by the server; changes throughout the run |
| **workflow step** (`plan.steps[].id`) | one executable operation of the shared workflow | the team's shared state |

A member target covers **one or more steps of the shared workflow** — never a copy of the whole workflow, and
never the objective. A child does not run "the automation"; it runs the responsibility it was given, reports,
and becomes available for the next one.

```js
{
  team:    { state: 'running', target: { id: 'booking', requires: ['booked'] } },
  members: {
    'SESSION-A': { target: 'profile', authenticated: true, state: 'working'   },
    'SESSION-B': { target: 'slots',   authenticated: true, state: 'working'   },
    'SESSION-C': { target: null,      authenticated: true, state: 'available' }
  }
}
```

This is an illustration of the vocabulary, not a literal schema — the literal shapes are §19.

**The team exists only because a payload declared it.** A main session with no plan has no team, no
authentication gate and no scheduling: it is exactly the routing main session of Part I. That is how
non-team automation (and every existing payload) keeps working unchanged.


## 15. `organizer / plan` — the shared workflow, declared once

### Request

```js
const answer = await IFY.events.emit('actions', {
  lan: 'organizer',
  action: 'plan',
  data: {
    plan: {
      id: 'PLAN-1',                      // this workflow's identity
      auth: 'auth',                      // THE GATE: the one step every member passes for itself
      steps: [
        { id: 'auth' },                                   // per member, never shared work
        { id: 'profile' },                                // exclusive by default
        { id: 'slots' },
        { id: 'book', depends: ['profile', 'slots'], retries: 1 }
      ],
      targets: [                          // OPTIONAL: how steps travel together in one assignment
        { id: 'complete_profile', steps: ['profile'] },
        { id: 'find_slots',       steps: ['slots'] },
        { id: 'book_it',          steps: ['book'] }
      ],
      target: { id: 'booked', requires: ['book'] }       // the objective
    }
  }
});
```

### The plan fields

| field | required | meaning |
| --- | --- | --- |
| `id` | yes | the plan's identity (`[A-Za-z0-9._-]{1,64}`) |
| `auth` | yes | the step every member authenticates with. It may not depend on anything, and nothing may depend on it (§17) |
| `steps[]` | yes (1–50) | `{ id, depends?, exclusive?, seats?, optional?, retries? }` |
| `steps[].depends` | no | step ids in **this** plan that must be `success` first |
| `steps[].exclusive` | no (default `true`) | `true` = at most one member works it at a time. `false` is the ONLY way the workflow permits a second copy |
| `steps[].seats` | no (default `1`) | how many members may hold a non-exclusive step at once (1–50) |
| `steps[].optional` | no (default `false`) | an optional step may fail permanently without failing the objective; it may not be listed in `requires` |
| `steps[].retries` | no (default `0`) | how many FAILED attempts the step may have before it is permanently failed (0–20). The server never retries something the plan did not allow |
| `targets[]` | no | `{ id, steps[] }` — the member targets. Omitted: one target per step. If given, they must cover every non-auth step exactly once |
| `target.id` | no | defaults to `<planId>.target` |
| `target.requires` | no | the steps that must be `success` for the objective. **Derived from the graph when omitted** (§15.1) — a payload should omit it |

### 15.1 The objective is derived, and it is the graph's

A plan that names no `requires` gets its objective **derived from `depends` alone**: the required *terminal* steps —
every non-optional, non-auth step that **no other required step depends on**. A step something else needs is a
prerequisite; a step nothing needs is an end.

| workflow | objective |
| --- | --- |
| `A → B → C → D` | `D` |
| `A → B → C → D → E` (extended) | `E` — the objective moves on its own |
| `A → B → D`, `A → C → E` (two branches) | `D` **and** `E` — both required branches must complete |
| `A → B → C?` | `B` — an optional tail may be skipped, so it is never an objective |
| `ASK → DONE?` | `ASK` — an end nothing *required* leads to is not an objective |

Nothing in the server names a step, an action or a workflow length, so **adding a step to a payload cannot leave the
global target behind**: the graph moves and the objective moves with it. A plan that *does* state `requires` is taken
at its word (a payload may legitimately narrow or widen what its own workflow is for), and it must not name an
optional step.

An optional tail is still WORK: when it sits inside the same member target as the objective (a chain `b → c?`),
it travels in the same assignment and is executed by the member after the objective succeeds — it simply cannot make
the team unfinished, and no new assignment is minted for it once the objective is reached (§16.5).

**Required steps are the payload's business, and only the payload's.** A step the payload does not mark `optional` is
required: it belongs to the objective's closure, so the team cannot complete without it, and its permanent failure
fails the team. The server reads the flag; it never guesses it from a step's name, and it has no list of its own.

### Answer

```js
{
  ok: true,
  duplicate: false,               // true when the same plan was declared again
  mainSessionId: 'GROUP-…',
  planId: 'PLAN-1',
  coordinator: 'SESSION-…',       // the declaring (trusted) member
  childId: 'SESSION-…',
  planDeclared: true,
  role: 'coordinator',            // the declarer is the team's voice
  plan: { … the normalized plan … },
  team: { … the team view (§19) … },
  assignment: { … this member's assignment, or null … },
  waiting: 'assignment' | 'awaiting_auth_assignment' | 'member' | 'dependency' | null,
  at: '…'
}
```

A refusal — `not_coordinator` (with the `coordinator` that speaks), `plan_locked`, or any refusal in §10.1 — is
also an answer: it may arrive **resolved** (`{ ok: false, code }`) or as a **rejection carrying the same `code`**.
Both mean the same thing, and `not_coordinator`/`plan_locked` mean the member is a MEMBER: it joins the team, it
does not end its run.

### Rules

1. **The server designates the one member that may declare — before any plan exists.** The designated member is
   the first **open** child of the main session, in creation order (`created_at`, `rowid` — the order the server
   already keeps and a restart preserves); when no child is open, the first child in that same order. It is not
   launch order, not "whoever calls first", and nothing the payload claims.
   - the designated member reads `role: 'coordinator'` and `waiting: 'plan_required'` from `organizer/team`;
   - every other child reads `role: 'member'`, `planDeclared: false`, `waiting: 'plan_not_declared'`, with
     `coordinator` naming the member that speaks;
   - an offer from anybody else is refused `not_coordinator` **with that `coordinator` id**, and creates no team;
   - once a plan exists, `role` is `'member'` for everyone but the plan's own `coordinatorId` — the plan is the
     authority from then on, not the roster.
2. **A member never offers the plan.** The read tells it whether one exists, so a member joins instead of
   offering, and the refusal that used to be a member's first experience of the team is now what happens only to a
   member that oversteps. A payload must treat `not_coordinator` (resolved **or** rejected) as "I am a member":
   it is a fact about the team, never the end of a run.
3. **The same plan again from the coordinator is idempotent** (`duplicate: true`); a *different* plan is
   `plan_locked`. A plan is not rewritten mid-run.
4. **A plan is validated, never repaired.** Unknown keys, unknown dependencies, cycles, an auth step wired into
   the graph, an uncovered step and every other impossibility in §10.1 are refused.
5. **The plan is the only source of step names.** No sequence, dependency or concurrency is invented by the
   server: two payloads may declare two completely different workflows in two main sessions, and neither has
   anything to do with the other.
6. The scheduling pass runs immediately after a declaration, so a team whose members are already authenticated
   starts working at once — and a member that opens later is handed its own gate by the next pass (§17.1.1).
7. In a team, `decision` is accepted **only from the coordinator** (`not_coordinator` otherwise) — a team has
   one voice.



## 16. Assignments: the member target, its lifecycle and the scheduler

### 16.1 What an assignment is

```js
{
  id: 'ASG-0007',            // minted by the server, unique inside this main session
  target: 'complete_profile',// the MEMBER target (a plan target id, never the objective)
  steps: ['profile'],        // the shared steps this attempt covers
  member: 'SESSION-…',       // the trusted session id of the member that owns it
  executionId: 'EXEC-…',     // the member's execution when it was handed out
  attempt: 1,                // 1-based: how many attempts this target has had
  state: 'assigned',         // §16.2
  reason: null,              // why it ended, when it ended without an outcome
  at: '…'
}
```

The assignment id is the correlation every later report is resolved against: the payload names a step, and the
server decides *which attempt* that report is about from the assignment it handed that member.

### 16.2 The lifecycle

| state | meaning |
| --- | --- |
| `assigned` | handed to the member's document; no report yet |
| `working` | the member reported `running` for one of its steps |
| `completed` | every step of the attempt succeeded — the member target is done |
| `failed` | an attempt ended in `fail` |
| `stopped` | an attempt ended by an instruction (`status: "stopped"`) |
| `released` | the attempt ended without an outcome: the member went away (`unavailable`, `removed`, `new_execution`), the step was deliberately skipped (`skipped`), a parallel copy was made redundant (`superseded`), or the delivery never arrived (`undelivered`) |

A member has **at most one active assignment** at a time. A member finishing its assignment is
`completed`/`available` — free for the next member target, and NOT finished as a session.

### 16.3 The member states

`awaiting_auth` → `authenticating` → `available` → `assigned` → `working` → `completed` → `available` …

| state | meaning |
| --- | --- |
| `awaiting_auth` | in the team, at the gate: no ordinary work may be assigned |
| `authenticating` | holding its own AUTH assignment: the gate is being worked, not passed (§17.1.1) |
| `available` | authenticated, open, holding nothing — waiting for the next assignment |
| `assigned` / `working` | holding an assignment, with or without a `running` report |
| `completed` | its last member target completed (transient: the next assignment replaces it) |
| `unavailable` | its browser is not open; assignments are released, it is not scheduled |
| `stopped` | it ended its own authentication or its assignment by instruction |
| `failed` | it failed the authentication gate; it stays listed and gets no work |
| `removed` | its session row is gone; it stays listed with what it was |

### 16.4 The delivery — what a member's document receives

```js
{
  type: 'actions', lan: 'organizer', action: 'assignment',
  data: {
    assignmentId: 'ASG-0007',
    target: 'complete_profile',
    steps: ['profile'],
    attempt: 1,
    planId: 'PLAN-1',
    teamTarget: { id: 'booked', requires: ['book'] }
  },
  context: {                     // the runtime adds the recipient's own sessionId/pageId/executionId
    mainSessionId: 'GROUP-…',
    assignedBy: 'server',
    coordinator: 'SESSION-…',
    planId: 'PLAN-1',
    at: '…'
  }
}
```

`data` is the assignment, not a standard event: an assignment is a RESPONSIBILITY, and the `status`/`target`
vocabulary is about the observed/desired state of a step. The five-field event is unchanged for `report` and
`decision`; coordination metadata travels beside it, never inside it.

The member reads `data.steps` and works those steps. It reports each of them with the ordinary `report`
action, and the report's answer tells it what the team now looks like.

**The identifier has two documented spellings, and they are the same responsibility.** A *pushed* delivery (the
envelope above) carries `assignmentId`; the assignment an *answer* carries (`plan`, `team`, or a report that answers
with the next one — §5.1, §19) is the member's own view and carries `id`. Both name the same `ASG-…`; a payload must
accept either, and must validate the value the same way either time. A payload that reads only one spelling refuses
its own assignment as `invalid_assignment_id`, which is how a member that recovered its state by reading the team
ended up waiting for work the server had already given it.

**A delivery is a LISTENER RUNNING, not a socket accepting.** The runtime answers `handled: false` when no handler in
the document took the envelope — the page is up, the bridge works, and the payload has not subscribed (still
loading) or has unsubscribed (its run ended). That is an UNDELIVERED assignment: it is rolled back exactly like an
unreachable document, because an assignment owned by a document that never saw it is work nobody is doing, and the
member can only recover it by reading — never by being assumed to hold it.


### 16.5 How the server schedules

One pass, after every meaningful event (a plan, a report, a member appearing or going away):

1. **Reconcile** — the roster is the registry's (`childrenOf`); a member that closed has its assignment
   released and its unresolved steps returned to the workflow.
2. **Refresh blocked** — a pending step whose dependency is `fail`, `skip` or `blocked` becomes `blocked`
   (repeated to a fixpoint; the plan's cycle check makes it terminate).
3. **Eligible targets**, in the plan's own order: **at least one** schedulable step, no dependency of *those* steps
   unmet (a dependency is met only by `success`), and a free seat (`1` unless every step of the target is
   `exclusive: false`, in which case `min(seats)`).
   - *A target is not its last step.* A chained target — the payload may group `a → b` or `c → d → e` — is a member
     target because the payload wants one browser to do those steps in order; the dependency between them is INSIDE
     the target. Asking whether *every* step of the target is ready makes such a target **permanently ineligible**
     (its second step waits on its first, forever), which is how a real payload's whole workflow came to be skipped:
     the members passed their AUTH assignments and then waited on `dependency` with nothing out. The question is
     asked of the **first ready step**, and the rest travels with it.
   - The steps one assignment carries are a **dependency-closed** subset, in dependency order: a step joins when
     every dependency has succeeded **or is already in this same assignment**. That is what lets a target's second
     step ride with its first, and it is the order the member executes them in.
4. **Idle members**, in roster order: authenticated, open, holding nothing, state `available`/`completed`.
5. **Assign** greedily: one target per idle member, one member per target seat. Exclusive work is therefore
   never duplicated; parallel work is assigned only where the plan allows it and only up to its seats. A member
   that has just finished a target is idle in the SAME pass, so it may be given the next one before the tick
   returns — a member standing idle between two targets is a scheduling gap, not a rest.
6. **Deliver** each new assignment into its member's document. A delivery that fails is ROLLED BACK — the
   assignment disappears, its steps return to `pending`, the member is available again — so a closed browser
   never holds work nobody is doing.
7. **A completed objective is not scheduled again.** Completion is often reached *inside* an assignment (the
   optional tail that follows the last required step), so the member finishes that work — but nothing new is minted
   for a team whose objective is done, and no optional work is resurrected after it.

The reporter's own answer carries the assignment it holds (§5), so a payload that just finished something does
not have to wait for the push to learn what is next.

### 16.6 Attempts, retries and the failed step

- `fail` on a step counts one failure. If `failures <= retries`, the step returns to `pending` (its unresolved
  siblings too, and any step of the attempt that already succeeded keeps its success) and the member becomes
  available; the next pass opens a **new assignment** — attempt 2, 3, … .
- If the retry budget is spent, the step is permanently `fail`.
- `skip` is terminal for the step and is **not** a failure (§18.2).
- `stopped` is an instruction: the attempt ends, the step returns to `pending`, and no failure is counted.
- A retry is a NEW attempt, so its `running` report is never stale (§6).

### 16.7 Parallel work

A step the plan marks `exclusive: false` may be held by up to `seats` members at once. The **first success
decides it**; the other copies are released as `superseded` (they did not fail, the step was simply done). The
step's shared record keeps pointing at the attempt that started it.

## 17. Authentication: the one mandatory step

### 17.1 The rule

Authentication is the **only** universal business rule in this protocol, and it is the server's, not the
payload's:

1. every member must pass its **own** `auth` (`plan.auth`) before ordinary work;
2. it cannot be skipped (`skip` → `auth_not_skippable`);
3. one member's success authenticates **that member only** — a claim to authenticate as another is
   `identity_mismatch`, because the member is the trusted bridge identity;
4. a member that has not passed its gate may not report ordinary work (`not_authenticated`) and is never
   scheduled;
5. a FAILED authentication is a failure: the member becomes `failed` with `reason: 'auth_failed'`, keeps its
   place in the accounting, and receives no work — it is never converted into a skip or a success;
6. readiness (`team.ready`) requires **every participating member** to have authenticated.

`participating` means: present, open, and not `failed`/`stopped`/`removed`/`unavailable`. A member that closed
or failed is not "ready" work — it is listed, named, and excluded, which is the opposite of disappearing.

### 17.1.1 The gate is an ASSIGNMENT, and the FIRST one

Authentication is not a step a payload volunteers: it is **work the server hands out**, so a member never
decides for itself that it is authenticated, and the main session can tell exactly which member is at which
point of its gate.

1. **The scheduling pass mints one `auth` assignment per member** that still has to pass it — `target: 'auth'`
   (reserved; a plan target may not use that id, `reserved_target_id`), `steps: ['auth']`, `auth: true`, the
   member's `executionId`, and its own `attempt`. It is delivered through the ordinary assignment envelope
   (§16.4), and each member gets a **distinct** assignment (`ASG-…`).
2. **A member's `auth` report is resolved against the assignment it holds.** No assignment → `auth_not_assigned`;
   the old, self-asserted gate is gone. `running` marks the attempt `working` (member `authenticating`),
   `success` completes it and records the member as authenticated for that execution, `fail` spends the attempt.
3. **No ordinary assignment exists for a member before its own gate is recorded** — not merely "is not handed
   one": the scheduler creates none, and `applyWorkReport` refuses `not_authenticated` if one is reported anyway.
4. **A failed gate unlocks nothing.** The plan's own `retries` on the auth step decide whether the member is
   handed a NEW gate assignment (a new attempt) or is marked `failed` with `reason: 'auth_failed'`. A `stopped`
   gate ends that attempt: the member is `stopped`, never authenticated, never failed.
5. **The gate is not reassigned after it succeeded.** A repeated `success` is answered as the duplicate it is
   (`stale: true` on the resolved answer); no second assignment is created and no retry budget is spent.
6. **A new execution gets a new gate.** A report carrying a different `executionId` clears the member's
   authentication and assignment, and the server immediately mints a fresh `auth` assignment — otherwise a
   restarted document would wait forever for work the server never created.
7. **Stop and removal release the gate.** The AUTH assignment is closed like any other, so a departing member
   never holds the scheduler's attention and the remaining members carry on.

### 17.2 Per execution

The gate belongs to an **execution**, not to a session row. When a member reports `auth: success`, the
`executionId` the bridge supplied is recorded with it. When its browser reopens, or a report arrives carrying a
different execution, the member returns to `awaiting_auth`: the old document's authentication and assignment
are void, because neither describes the run that exists now. It is then handed a fresh `auth` assignment
(§17.1.1), which is what makes re-authentication something the main session coordinates.

### 17.3 Stale executions

A report from a NEW execution releases that member's assignment, clears its authentication, mints its fresh
AUTH assignment, and is then applied — so an ordinary report answers `not_authenticated` (it must authenticate
first), while an `auth` report against the new assignment is exactly how the new execution passes the gate. A
report from a document that no longer exists cannot reach the server at all (the bridge is gone with it).

### 17.4 The gate in the team's own answers

`team.auth` reports the gate per member, and it distinguishes the six states a surface must not confuse:
`pending` (never handed out), `assigned` (handed out, not started), `running` (reported `running`), `success`,
`fail` and `stopped`. `team.auth.members[]` carries `authState` and the `assignment` id; `member.authAssignment`
names the gate the member currently holds, and `member.assignment` is that same assignment while it is the
member's only work.

`team.steps` reports the `auth` step as DERIVED (`derived: true`): its state is `success` when every
participating member has passed, `assigned`/`running` while a gate is out, `fail`/`skip` when a member failed or
was stopped, and `pending` otherwise. It is never `exclusive` (every member holds its own), it is never part of a
member target, and it is never in `requires`.



## 18. Progress, completion and failure

### 18.1 Five things that are never the same thing

| concept | where it lives |
| --- | --- |
| an individual step's status | `team.steps[].state` |
| a member's assignment state | `team.assignments[].state` |
| a member target being completed | that assignment reaching `completed` |
| the team workflow's progress | `team.progress` |
| the team's final objective | `team.state === 'completed'` |

A successful step does **not** complete the member target, the member or the team. A member completing its
target does **not** complete the team. The team completes when — and only when — every step in
`plan.target.requires` is `success`, and that list is the graph's own required ends (§15.1). An OPTIONAL step that
is still pending, or still being worked inside a member's assignment, holds nothing back; a chain still running does
not hold it back either, because a link of a chain can only succeed after the links before it did.

**The PROGRESS stream is a second reading of the same work, and it never contradicts this one.** A member
reports to the Organizer with the five words above; the same member reports to its own card through
`progress`, whose step outcomes are `success`, `fail`, `skip` and `done` (§3). The mapping is fixed:

| the member does | `organizer.report` status | `progress` status |
| --- | --- | --- |
| runs the step and it works | `success` | `success` |
| meets a step its own journal/earlier result already made successful | `success` (the step IS successful) | `done` (nothing ran again, and the earlier result stands) |
| is told not to attempt it (a decision), or a dependency did not succeed | `skip` / `stopped` | `skip`, with the dependency or decision as `reason` |
| runs it and it does not work | `fail` | `fail` |

`done` exists only in the progress stream, and `skip` in the progress stream always names what prevented the
step — so an operator can tell "already done", "refused" and "failed" apart at a glance, while the Organizer's
five words keep their exact meaning. A main session's own group-level progress (`groupStatus().progress`) is
computed from those child records by the local server (`src/session/progress.js`), never by the team
scheduler: one unit is one step of one member, counted once however many times it reports.

### 18.2 The team's states

Derived on every read, in this order:

| state | when |
| --- | --- |
| `completed` | every step in `target.requires` is `success` — the ONLY successful end |
| `failed` | a step in the objective's **closure** is permanently `fail` — the objective can never be reached |
| `blocked` | a step in the objective's closure is `skip` or `blocked`: nobody will ever attempt it again |
| `running` | at least one assignment is `assigned`/`working` |
| `awaiting_auth` | nothing is out, and a participating member has not passed the gate |
| `waiting` | alive, nothing out, nothing to start right now |

*The closure is the objective plus every step it depends on, transitively.* A prerequisite that spent its retries
and failed is the objective failing — reporting it as "the end is still pending" would describe a dead team as a
busy one. A prerequisite that was skipped or is blocked is a block, which is a different fact from a failure.

`planned` is the state of a team that exists but has no members yet (`syncMembers` has not run).
`waiting` carries a **reason** (`team.waiting`, and on every `organizer/team` and `organizer/plan` answer):
`assignment` (work is out — a gate or an ordinary target), `awaiting_auth_assignment` (a member is at its gate and
HOLDS NO GATE: the server owes it one), `member` (work is eligible but no authenticated member is free),
`dependency` (steps are waiting on steps), or `null` (the objective is terminal). Before any plan exists, the read
answers `plan_required` (this document is the designated coordinator) or `plan_not_declared` (it is a member, and
the coordinator has not spoken).

`awaiting_auth_assignment` is the diagnosis that used to be missing: a child waiting for an AUTH assignment that
never arrived read exactly like a team with nothing to do.

None of `waiting`, `member`, `dependency`, `awaiting_auth_assignment`, an empty assignment queue, or "all children
authenticated" is read as success. The server never infers the objective from the absence of work.

### 18.3 What each reported status means for the team

| reported `status` | the step | the attempt | the team |
| --- | --- | --- | --- |
| `running` | `running` (unless the attempt already decided it → stale) | `working` | `running` |
| `success` | `success` | `completed` when every step of it succeeded | recomputed |
| `fail` | `pending` again while `retries` remain, else `fail` | `failed` | `failed` only when a REQUIRED step is permanently failed |
| `skip` | `skip` (terminal) | `released`/`skipped` | `blocked` when the step is required |
| `stopped` | `pending` again | `stopped` | unchanged; a stop is an instruction, not an outcome |

### 18.4 The group completion rule stands down

Outside a team, the existing group rule still applies: one child completing its whole workflow wins the group
and stops its siblings. **Inside a team it does not**: a member finishing its own workflow is one fact among
the workflow's, and stopping the siblings there would end the automation with most of it undone. The server
records the member as `completed` (its own run) and runs the scheduling pass; the team ends only when its
objective does. Nothing else about `progress`, the group card or the winner record changes for a group that
never declared a plan.

### 18.5 Failures and recovery

| situation | what the server does |
| --- | --- |
| authentication failure | member `failed` (`auth_failed`), listed, ineligible, no work. The team is not ready by pretending otherwise |
| a member stops | its assignment is released (`stopped`), its unresolved steps return to the workflow |
| a member's browser closes | on the next reconciliation: assignment released (`unavailable`), steps returned, member `unavailable` |
| a member is deleted | assignment released (`removed`) before the row goes; it stays listed as `removed` |
| the member's execution changes | assignment released (`new_execution`), gate re-required |
| a delivery cannot reach the member | the assignment is rolled back and deleted; steps `pending`; nothing is left held |
| an attempt fails with retries left | a NEW attempt is scheduled; the failed one stays in the history |
| the retry budget is spent | the step is permanently `fail`; dependents become `blocked`; a required one fails the team |
| a required step is skipped | the team is `blocked` — never “completed” by omission |
| duplicates | recorded once; the ledger answers the duplicate; the team is NOT applied twice (§6) |
| out-of-order inside one attempt | recorded, `stale: true`, the decided step is not reopened |
| a report about a closed attempt | refused `assignment_closed` — the payload learns it is late |
| a report about a step it does not hold | refused `no_assignment` |
| no member is available | `waiting: 'member'` — the work stays eligible, nothing is invented |
| every member is idle and nothing is eligible | `waiting` with its reason; never `completed` |
| the main session's row goes | the team is dropped with the ledger |

**There is no assignment timeout.** A step may legitimately take hours (an appointment slot, a payment
window), so the server has no clock policy of its own: a member that never reports keeps its assignment until
it stops, is stopped, is removed, or a new execution reports. A payload that wants a deadline reports
`stopped` (or lets `fail` spend a retry), and the step becomes schedulable again — with no invented timer in
the middle.


## 19. `organizer / team` — reading the team

### Request

```js
const answer = await IFY.events.emit('actions', { lan: 'organizer', action: 'team', data: {} });
```

The request carries nothing (an undocumented key is `unknown_event_field`).

### Answer

```js
{
  ok: true,
  mainSessionId: 'GROUP-…',
  childId: 'SESSION-…',          // the trusted caller
  coordinator: 'SESSION-…',      // who speaks: the plan's own, or the DESIGNATED member when none exists yet
  planId: 'PLAN-1',              // null before a declaration
  planDeclared: true,            // false before one — the caller joins instead of offering
  role: 'coordinator' | 'member',// THIS caller's place, decided by the server (§15 rule 1)
  waiting: 'assignment' | 'awaiting_auth_assignment' | 'member' | 'dependency'
         | 'plan_required' | 'plan_not_declared' | null,   // why nothing is running (§18.2)
  auth: { step, required, authenticated, state, executionId, at } | null,   // the CALLER's own gate
  assignment: { … } | null,      // the CALLER's current member target
  team: { … } | null,            // null when this main session never declared a plan
  at: '…'
}
```

A read is also the reconciliation point: it synchronises the roster, releases the work of members that closed,
runs the scheduling pass and delivers whatever it created — so a member that opens AFTER the plan was declared is
handed its own AUTH assignment here, once (§17.1.1).

### The team view

```js
{
  mainSessionId, planId, coordinator,
  target: { id: 'booked', requires: ['book'] },          // the TEAM target
  state, ready, complete, failed, blocked, waiting,
  auth: {
    step, required: true, ok,
    authenticated: ['SESSION-…'],   // who passed
    awaiting: ['SESSION-…'],        // open members still at the gate
    failed: ['SESSION-…'],          // members that failed it
    members: [{ id, authenticated, state, executionId, at }]
  },
  steps: [{
    id, state, depends, exclusive, seats, retries,
    failures, member, assignment, at, derived?   // `derived` only on the auth row
  }],
  assignments: [{ id, target, steps, member, executionId, attempt, state, reason, at }],
  members: [{
    id, label, state, open, authenticated, executionId, authAt,
    target, assignment,       // the member target it holds, if any
    last, reason, at
  }],
  progress: { total, success, failed, skipped, blocked, running, pending },   // non-auth steps
  position, createdAt, at
}
```

Every field is DERIVED from the plan and the live records at the moment of the read, so no surface — and no
payload — can show a state the records contradict. Reading is also a reconciliation point: the roster is
synchronised and the scheduling pass runs, which is how a member that just reconnected learns what it holds.

## 20. Persistence, restarts and limits

**Nothing in Part II is persisted.** The plan, the step states, the members and the assignments live in memory,
keyed by the main session (`#teams` in `src/session/manager.js`). What survives a restart is what always
survived: the session rows and their `groupId`.

| what restarts | what happens |
| --- | --- |
| a child's browser | the session row remains a member (roster = registry). Its assignment was released when the browser closed; its authentication is void; it re-authenticates and is scheduled again |
| the whole local server | every team is gone. The children still exist and still belong to their group, so a payload re-declares its plan (`organizer / plan`) and rebuilding begins from the workflow's start. No claim is made that a half-finished objective resumes |
| the main session's row is removed | the team and the ledger are dropped with it |

This is deliberate and documented rather than implied: a coordination table that does not know what a step
means cannot honestly promise to resume one. A future durable team belongs in SQLite next to the session rows,
and this document will say so when it exists.

Other honest limits:

- **No timers.** No assignment deadline, no automatic reaping (see §18.5).
- **Bounded history.** 200 events, 500 ids, 200 step states, 100 assignments per main session; the ledger's and
  the team's views drop the oldest entries.
- **One coordinator, one plan.** Two members cannot declare two plans, and a plan is not rewritten mid-run.
- **No second transport.** Assignments travel on the same `actions` event and the same delivery hook as
  `ui.trigger` and `decision`; no WebSocket, no command queue, no session-to-session channel.
- **No website logic.** The server knows a step by its id and its edges. It never knows what "slots" means.

## 21. What the payload has to do (the other side)

Kept here so the two workspaces can be checked against one list:

1. declare the workflow ONCE (`organizer / plan`) from the member that speaks for the main session;
2. listen for `organizer / assignment` (`IFY.events.on('actions', …)`) and work exactly the steps it names;
3. report each step with the ordinary five-field `report` — `running`, then `success`/`fail`/`skip`/`stopped` —
   using its own session id in `from`;
4. report `auth` for itself, once per execution, before any ordinary work;
5. read the answer (the whole object, §5.1): `assignment` says what it holds, `team` says what the team is;
6. never assume its own target is the objective: when it finishes, it is available, and the next assignment
   decides what it does next;
7. treat `not_authenticated`, `no_assignment`, `assignment_closed`, `not_coordinator` and `plan_locked` as the
   named facts they are — they are not retryable by repeating the same call;
8. read `team` (or its own last answer) after a restart: a team that is gone must be declared again.

Nothing in this server asks a payload to run the whole workflow on every child, and nothing here gives a child
a way to assign work to another.

