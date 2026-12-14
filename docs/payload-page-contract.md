# The Payload page — content contract

**The Payload is a restricted built-in automation component. The local server UI may expose its operational state
and installation/update lifecycle only. Its implementation details must never be exposed to users.**

The page (`/payload`, `public/js/pages/payload.js`) is one panel with two bands: the **seal** (what the component
is, and whether it is ready) and the **update band** (the four stages of a real update, or the availability line
and the page's one action).

```
PAYLOAD   (public/js/pages/payload.js)
│
└── THE COMPONENT                      one hairline panel
     ├── THE SEAL        a plate whose tone is the condition: Ready · Updating · Needs attention · Not installed
     │   + Payload · "Built-in automation component" · one sentence a person can read
     │   + four facts     Version · Integrity · Last update · Component
     └── THE UPDATE BAND  Downloading · Verifying · Activating · Completing   (only while one runs)
                          "Up to date" / "Version 1.2.0 is available"  +  the one action
```

There is **no inventory**, no version history, no table, no script list, no download, no dialog that reveals more,
and no other page that repeats what was removed here. A component that is installed, verified and kept current is
a set of **states**, not a set of records.

## What may be shown

| Fact | Where it comes from |
| --- | --- |
| The generic name (`Payload`) and what it is (`Built-in automation component`) | the page's own copy |
| Installed or not | `payload.installed` |
| The active version | `payload.version` |
| Whether sessions may run | `payload.ready` |
| Whether the last download was verified — as *Verified* / *Failed* / *not checked* | `payload.integrity` |
| Last successful update, last check | `payload.updatedAt`, `payload.checkedAt` |
| An announced update, by version | `payload.update.version` |
| The stage of a running update | `payload.stage` (`downloading` · `verifying` · `activating` · `completing`) |
| A safe sentence about a failure | `payload.error.message`, `payload.blocked` → `payload.reason` |
| Whether the client can hear the main server | `payload.listening` |

## What must never be shown (and is not in the document)

Script names or filenames · script contents · the manifest or any raw JSON · page mappings, URL rules or selectors ·
internal variables, events or workflows · script counts or associations · folder or file structure · hashes ·
signature or key metadata · verification internals · the internal payload id · raw server or verifier messages ·
debug output. None of it is hidden by CSS or by a conditional: none of it exists in `publicStatus()`, so no surface,
tooltip, attribute, dialog or generated link can carry it. There is no download and no inspection UI.

## The API boundary

| Route | Answers | Notes |
| --- | --- | --- |
| `GET /api/payloads` | `{ ok, payload }` | `payload` is `publicStatus()` — the table above, and nothing else |
| `POST /api/payloads/refresh` | `{ ok, result, payload }` | `result` = `{ ok, version, unchanged, error }`; the internal result (which names the verifying key) stays in-process |
| `GET /api/status` | `payload` | the same curated document, for the shell |

`app.payloads.status()` still exists **inside** the client: it names the payload id, the verifying key and the
verifier's sentences, which the log and the gate need. `publicStatus()` is the only payload document a browser
receives, and no `/api/payloads/:id…` route exists. The per-version rows in SQLite remain the runtime's business.

## The local storage contract: the active version only

```
data/payloads/
  <payloadId>/
    1.2.0/            <- the ONLY version this machine keeps
      manifest.json
      scripts/<name>.js
      record.json
```

- `RETAINED_VERSIONS = 1`. `createPayloadStore().retain(payloadId, keepVersion)` keeps the **active** version (read
  from the activation reference) and, mid-update, the version just committed; it removes every other version's
  directory *and* its metadata row, plus any **orphan** directory no row knows about (an interrupted commit).
- The pipeline calls `retain()` **only after activation**, inside a `try/catch`: a failed cleanup is logged and never
  fails the update, and it never changes the active reference.
- An update that fails to download or verify leaves the previous version untouched and active; the page says so in
  one sentence and the action can be retried. A failure before activation therefore deletes nothing.
- Running sessions read the payload through the gate, which resolves the **active** version; nothing is deleted
  before the reference moved, so a launch already resolved keeps the bytes it read.
- Every removal is confined to the payload root (`resolve(target).startsWith(base + sep)`), a directory is removed
  through one guarded function, the active version is never a candidate, and the step is idempotent.
- The **main server's** release history is untouched: this is a local-storage rule only. A rollback therefore
  re-downloads the older version and then keeps only it.

## Error handling

Every sentence on the page is written for a person and comes from `publicStatus()`: *Payload is up to date* · *A new
version is available* · *Updating automation component* · *Verifying update* · *Activation completed* · *Update
could not be completed. Your existing installation remains active.* No path, hash, script name or verifier sentence
reaches the surface; those stay in the runtime log (`publicStatus()` maps a code to one safe sentence).

## Shared components and motion

`pageHeader`, `panel`, `actionButton`, `statusBadge`, `loadingState`/`errorState`, `icon`, `fmtAgo`/`fmtDate`, and
`core/motion.js` — `enter` on the first paint, `flash` when a stage really moves or an update completes, and nothing
on a timer. `prefers-reduced-motion: reduce` skips both.

## Accessibility

The seal is decorative (`aria-hidden`); the condition is also a badge with its word plus a sentence. The stage track
is a `role="status"` whose `aria-label` names the stage in progress, and each step carries its own word, so colour is
never the only signal. The action is a real button, disabled while an update runs, with a `title` saying what it will
do. The facts are a `<dl>`.

## Tests

- `test/unit/payload-page.test.js` — the page's shape, the forbidden words, `publicStatus()`'s exact keys and safe
  sentences, the four stages, the API boundary and the retention contract (source-level).
- `test/unit/payload.test.js` §[7b] — **the real store**: one version after install; the active one kept beside a
  committed update until activation; the previous version removed after it; orphan directories swept; idempotent;
  the active version never deleted; traversal refused.
- `test/integration/payload-page.test.js` — a real main server and a real local client: the component installs and
  activates itself, `GET /api/payloads` publishes no inventory/script/key/hash/manifest, exactly one version is on
  disk after install, after a re-check, after an update and after a rollback, and the page source carries no internal
  field.

## Screenshots

Not captured in this pass — see the report's "remaining issues".

