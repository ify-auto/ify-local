# The Telegram channel — contract

Telegram is an **additional destination** for this local server's own events. It is not a replacement
for anything, and it is not a second notification system:

| Channel | Origin | Stored | Shown |
| --- | --- | --- | --- |
| In-app notifications (unchanged) | the **main server**, over its update socket | `notifications` (24h, deduped by id) | Notifications tab; sound + badge by `core/notifications.js` |
| Telegram alerts | an event **this local server** received from the payload it is running | `telegram_deliveries` (bounded ledger) | Telegram tab |

The two never read each other. The inbox is not forwarded to Telegram, and a Telegram setting never
creates an inbox entry.

## The event flow

1. The **active manifest** declares its events (`schema.events`), each `{ type, delivery, description? }`.
2. A payload emits one through `IFY.event.send(...)`.
3. `browser/bridge.js` receives it and hands it to the dispatcher (the existing path).
4. The bridge then offers the event to `telegram.noteEvent(event, context)` — not awaited, wrapped in a
   try/catch. A delivery problem cannot change the event's outcome.
5. `noteEvent` checks, in order: **origin** · enabled · token readable · a type is named · the **current**
   manifest declares it · the type is **selected** · the emission was not already claimed.
6. A claimed event is delivered in the background, and the ledger records `pending` → `sent`/`failed`.

**THE ALERT DOES NOT WAIT FOR THE MAIN SERVER.** `slots` and `book` are declared `delivery: "server"`, so
their dispatch answer is the *main server's*. The bridge therefore decides eligibility from what it knows
locally — this session emitted the event, and the ACTIVE manifest declares its type — rather than from the
forwarding result. A local booking produces an alert even when the main server is offline, unconfigured or
refusing: the Telegram channel is a local alert system, and the remote leg is not its transport.

## Isolation

There is **no route, socket or queue** that accepts an event from another process. An event can only
reach `noteEvent` through a live session's content bridge, so another local server instance's events do
not exist in this process. The type is then re-checked against the current manifest, so a stale payload's
event (a type a new manifest no longer declares) is refused before anything is queued.

**The origin is verified, not assumed.** The bridge is closure-bound to one session and states
`origin: 'local-session'` in the context it hands over; an event whose context says `remote` /
`main-server` is rejected by name (`remote_origin`), and a stated local origin is checked against the
sessions this process owns — live, or a row in this installation's database (`not_local` otherwise). A
remote notification (the inbox) never reaches `noteEvent` at all: the two channels share no code path.

## Selection survives a manifest update

A payload update replaces the event vocabulary. Selections for types the new manifest still declares are
kept; types it does not declare are moved to the configuration's `retired` list instead of being thrown
away, and are restored (still selected) if a later manifest declares them again. Newly declared events
arrive unselected. A payload that is not ready changes nothing — "unknown" is not "removed".

## Configuration

One `settings` row (`telegram`) holds: the sealed token, its fingerprint, the linked chat (numeric id,
display name and type), the bot's own identity (id, name, username), `enabled`, the selected types, the
last connection test, the onboarding record and the timestamps. The bot token is sealed with AES-256-GCM
under `data/config/telegram.key` (separate from the Gmail and access-key files). It is never returned to a
page: the public documents carry only a masked hint (dots + the last four characters).

**The user never types a chat id.** They paste the bot token and press Start in the bot; the server reads
`getUpdates`, keeps only each chat's metadata (id / type / title / username — never a message body), and
stores the id of the most recently active chat. If several chats are visible they are offered **by name**,
so choosing one is still a click, not a number. A new token forgets the old chat, because a different bot
may never have seen it.

| Route | Purpose |
| --- | --- |
| `GET /api/telegram` | the public configuration + the active manifest's events (selected flags) |
| `POST /api/telegram` | save the bot token (a blank token keeps the stored one; a manual chat id is still accepted by the API) |
| `POST /api/telegram/chat` | **find and link the chat** from `getUpdates` (optional `{ chatId }` only for choosing a named candidate) |
| `PATCH /api/telegram` | enable or disable delivery (enabling needs a token and a linked chat) |
| `PUT /api/telegram/events` | save the selected types (an unknown type is refused by name) |
| `POST /api/telegram/test` | send a real test message; success only when Telegram confirms it |
| `GET /api/telegram/deliveries` | the ledger, newest first (no message text, no token) |
| `GET /api/telegram/diagnostics` | why each event was or was not sent (receipt, refusal, skip reason, queue, delivery, failure) — no message text, token or chat id |
| `GET /api/telegram/onboarding` | the public setup document: state, screen, suggestion, bot, steps, branding, chat, error |
| `POST /api/telegram/onboarding/start` | start or resume setup; generates `ify_########_bot` unless it exists (`{ regenerate: true }` for a new number) |
| `POST /api/telegram/onboarding/step` | persist the open screen (`{ screen: 1…7 }`); prerequisites are enforced |
| `POST /api/telegram/onboarding/token` | validate the token with `getMe`, verify its bot id, then seal and store it |
| `POST /api/telegram/onboarding/brand` | one branding operation (`name`, `description`, `shortDescription`, `photo`, `verify`) or `all`; `{ force: true }` re-applies |
| `POST /api/telegram/onboarding/wait` | one long-poll slice waiting for a private `/start`; captures and persists the chat |
| `POST /api/telegram/onboarding/test` | send the final connection message; only a confirmed `message_id` completes setup |
| `POST /api/telegram/bot/refresh` | re-read the bot identity from `getMe` without asking for the token |
| `POST /api/telegram/disconnect` | remove the token, chat and bot identity, disable delivery, and keep the event selection |

## First-time setup (onboarding)

The Telegram tab opens a seven-screen wizard automatically **only when setup has not completed**. A bot
that already has a token and a chat bypasses it. Closing the wizard preserves the server-side progress;
"Resume setup" reopens it at the recorded screen.

| Screen | What happens | Server state |
| --- | --- | --- |
| 1 Username | `ify_########_bot`, eight digits with leading zeros, copy and regenerate | `creating` |
| 2 Create bot | direct `https://t.me/BotFather` link, `/newbot`, display name vs username, availability caveat | `creating` |
| 3 Connect | paste token, show/hide, validate `getMe`; a failure stores nothing and keeps the suggestion | `awaiting_token` / `error` |
| 4 Branding | `setMyName`, `setMyDescription`, `setMyShortDescription`, `setMyProfilePhoto`, then `getMe` verification | `branding` / `awaiting_start` / `error` |
| 5 Open bot | the actual username and `https://t.me/<username>`, with the Start instructions | `awaiting_start` |
| 6 Start | long poll for a PRIVATE `/start`; `Connected` once the chat id is captured | `testing` |
| 7 Test | one real message; a confirmed `message_id` completes setup and enables delivery | `completed` / `error` |

The onboarding record lives under `onboarding` in the same settings row:

```
state, screen, suggestedUsername, startedAt, updatedAt, completedAt,
bot: { id, username, name },
steps: { validate, name, description, shortDescription, photo, verify, chat, test },
offset,           // the acknowledged Telegram update_id + 1
error: { step, code, message, at }
```

`steps` is how a retry avoids repeating successful work: every operation's own result is recorded, and
`POST …/brand` with one step re-sends only that operation. `status()` derives the authoritative state from
the stored token and chat, so a malformed or stale record can never claim a configuration exists.

### Token proof and storage

1. `normalizeToken` checks `<id>:<secret>` without echoing the value.
2. `getMe` must report `is_bot: true` and a username.
3. The numeric id embedded in the token must equal `getMe.result.id` — a token naming another bot is
   refused (`telegram_bot_mismatch`).
4. Only then is the token sealed (`AES-256-GCM`, separate key file) and stored. The token is never
   returned, logged, put in an error, a toast, browser storage or the page's module state.

### Branding

| Operation | Bot API method | Confirmation |
| --- | --- | --- |
| name | `setMyName` (`IFY Notifications`) | `true` |
| description | `setMyDescription` (512-char limit) | `true` |
| short description | `setMyShortDescription` (120-char limit) | `true` |
| photo | `setMyProfilePhoto` | `true` |
| verify | `getMe` | `is_bot` and `first_name === IFY Notifications` |

The photo is the shipped `public/assets/brand/ify-bot.jpg` — a square 512×512 JPEG derived from the IFY
brand asset. Telegram accepts a **static profile photo only as a JPG**, and the `InputProfilePhotoStatic`
shape is `{ type: "static", photo: "attach://ify_profile_photo" }` in a multipart body where the file is
sent under `ify_profile_photo`. There is no read-back method for a description or a photo, so their proof
is Telegram's `true`; the module never claims to verify what Telegram does not expose.

### Update polling

The wizard uses **long polling** (`getUpdates` with a timeout of at most 5 s). No public domain, webhook or
second consumer is required:

- one shared gate (`src/telegram/update-gate.js`) allows **one `getUpdates` call at a time**, shared by the
  wizard and the management "find my chat" action; a second caller is told `telegram_busy`;
- the wizard sends `offset = previous update_id + 1`, so a repeated `/start` is not processed twice and the
  queue advances;
- only `message.chat.type === 'private'` and `text` matching `/start` is accepted. Group/channel commands
  are ignored and nothing from a message body is stored;
- the offset, the chat id and metadata are persisted; a repeated Start on the same chat changes nothing.

### Disconnecting

`POST /api/telegram/disconnect` removes the sealed token, fingerprint, chat fields, bot identity, last test
and onboarding record, and sets `enabled: false`. The event selection is kept (it says which events the
operator wants, not which bot receives them). The key file remains, sealing nothing.

## Message

```text
IFY ALERT

Event: <manifest event type>
Description: <only when the manifest declares one>
Time: <event timestamp>
Session: <session id, when available>
Reference: <one allowlisted identity value, when safe>

Source: IFY Local Server
```

No token, password, cookie, address or event data is ever included. The reference is read from a small
allowlist (`applicantId`, `applicant`, `applicationId`, `application`, `reference`, `accountId`) and
must be short, whitespace-free and not an address.

## Delivery

- Server-side only (`POST https://api.telegram.org/bot<token>/sendMessage`).
- Success is Telegram's confirmation: `ok` **and** a `message_id`.
- Transient failures (a thrown request, 5xx, 429) retry at most **3** times with a growing pause.
  A bad token (401/404) or a refused message (400/403) is permanent and never retried.
- Deduplication is the ledger's primary key: a hash of the session, execution, type and the emission's
  own `EVNT-…` name. A duplicate delivery is refused by `INSERT … ON CONFLICT DO NOTHING`.
- The ledger is bounded (200 rows). Delivery diagnostics are separate from the automation's outcome.

## Manifest synchronization

Every status read and every applied payload update re-reads `payloads.active()`. Selections for events
that still exist are preserved; selections for events the manifest no longer declares are removed from
the stored row; newly declared events appear **unselected**. A payload that is not ready is left alone —
"unknown" is not "removed".


## Limitations

- **Bot creation is BotFather's.** There is no supported API to create a bot, so the wizard opens
  `https://t.me/BotFather` and asks the user to send `/newbot`. The suggested `ify_########_bot` username
  is a suggestion; BotFather may refuse it, and the wizard lets the user generate another.
- **A bot cannot message first.** Private delivery requires the user to press Start; the wizard waits for
  that private `/start` and never guesses a chat id from a username.
- **Telegram has no read-back for a bot's description or photo.** Those two operations are verified by
  Telegram's own `True`; only the name/username (through `getMe`) can be read back and compared.
- **`getUpdates` and a webhook are mutually exclusive.** If the bot is configured with a webhook elsewhere,
  Telegram answers `409`, reported as a configuration problem with the remedy; IFY does not remove a
  webhook the operator set.
- **The local server must be running** while the wizard waits for Start and while an event is delivered.
  Nothing is queued for a later process start beyond the settings row.

