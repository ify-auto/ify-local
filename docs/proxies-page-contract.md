# The Proxies page — content contract

The local cPanel's Proxies page (`/proxies`, `public/js/pages/proxies.js`) is **one pool, read in three bands**.
This is the specification the page and its tests hold to.

```
PROXIES  (public/js/pages/proxies.js)
│
├── THE COMPOSER   the write path: choose the format · paste the list · check · confirm · replace
│                  (a lede states what is stored now, and what a submission does to it)
│
├── THE RACK       every stored egress as a slot, in the order it was added
│                  (lit = a session is out through it · hollow = idle · dim = disabled · a bar = the default)
│                  + four counts, the schemes present, the key, and THE SHARED PAGER — three rows a page
│
└── THE REGISTER   the records: one dense row per proxy (card-shell), 6 to a page
                   [Remove all]
```

There is **no fourth band**, no tab strip, no file picker, no "Add proxy", no Import/Export control and **no
Test / "Test all"** action. The composer comes first because replacing the pool is the page's one primary act;
the pool it fills follows, and the records in that pool last.

## The composition (and why it is not a card grid)

The page answers *what egress may a session use, and who is using it right now?* — an infrastructure question,
so it is drawn as an instrument, not as a dashboard.

- **The rack is the page's one bright element.** A proxy is a port: each slot is a mark whose fill is the
  reservation the backend publishes (`inUse` / `owners`). Lit slots are the accent, because that is the only
  state an operator has to see from across the room. Nothing else on the page is filled with the accent.
- **The rack is paginated by the shared control**, `components/gallery.js` → `components/pagination.js`, and shows
  **three rows of marks to a page**. The columns are whatever the panel's width lays out, so a pool of six is one
  row and a pool of six hundred is still three rows, one page further on. A pool that fits on one page has no
  pager at all (`pagination()` returns null, and the host takes no space).
- **The instrument line** states the pool ONCE — Stored · Enabled · In use · Idle — as four figures in mono,
  never four tiles, and it always describes the WHOLE pool, not the page on screen. **The schemes chips**
  (`http 3 · socks5 1 · …`) are read off the records, so the distribution is real or it is absent.
- **The default is a selection, not activity**: it is drawn as a bar under a slot, in the text colour, so it can
  never be confused with a slot that carries traffic.
- **The register** is one column of rows. A proxy is still **one record as one card** (`components/card-shell.js`:
  header → badges → body → footer); on a window of `1240px` or more those four regions are laid out side by
  side — identity, state, the two facts, the actions — so the rows read as columns. Below that the same markup
  falls back to the shell's own stacked layout. The state, facts and actions columns are **fixed widths**, so a
  long label cannot push one row's facts out of line with the next.
- **The composer** is two columns: the shape and the lines on the left, the notice on the right, and a lede above
  both that states what is stored now and what a submission does to it. The commit sits directly under the
  textarea it commits, and the refusal list runs the full width beneath everything.

## Motion

The page uses `core/motion.js` and nothing else:

| Where | What |
| --- | --- |
| Page entrance | `enter([composer, rack, register])` — 28ms apart, 360ms each, opacity + transform only, once |
| A pool that actually changed | `flash(rack)` in the accent — a re-read that found the same pool touches nothing |
| A refusal | `enter(problems)` — the line list arrives as one block, never cell by cell |
| Dialog and toast | `afterExit()` — the shared exit, from `core/dialog.js` / `core/notify.js` |
| Slot state change | a background/border transition (`--fast`), never a layout animation |
| A page of the rack | the shared pager's own buttons; the strip re-measures and repaints, and nothing slides |
| Header → composer | `scrollIntoView` + `flash` on the band; `behavior: 'auto'` when motion is reduced |
| `prefers-reduced-motion: reduce` | every one of the above is skipped: nothing is left hidden, nothing moves |

There are no looping animations, no pulsing, and no animated widths.

## Where the data comes from

One read builds the whole page: `GET /api/proxies`.

| Band | Fact | Field on the list document |
| --- | --- | --- |
| Rack | the slots, and their order | `proxies[]`, in the array's own order |
| Rack | lit or hollow | `inUse[]` (reserved proxy ids) and `owners[]` (`proxyId`, `sessionId`, `ownerKey`, `at`) |
| Rack | dim | `proxies[].enabled === false` |
| Rack | the default's bar | `selected` (the settings' `selectedProxyId`) |
| Rack | the scheme chips | `proxies[].scheme`, counted — no scheme is invented for a record that has none |
| Register | identity, address, credential marker | `label`, `scheme`, `host`, `port`, `line`/`url`, `hasPassword` |
| Register | state and holder | `enabled`, `inUse`, `owners` |
| Register | every fact in the dialog | `id`, `source` (`manual`/`import`), `updatedAt` |
| Composer | the shapes it may offer | `formats[]` (`id`, `label`, `example`, `scheme`, `credentials`, `decoded`) |

**The page publishes nothing the backend does not.** It has no health, no latency and no "working" claim:
`inUse` is a reservation, not a verdict. That is why the rack's description says so in one sentence instead of
drawing a fifth state nothing can fill.

## Rules

- **The operator says which shape the data is in.** The formats are the server's list; the textarea shows an
  example of the selected one; the selection travels with the request. The page never guesses a format.
- **A submission replaces the pool.** It is checked first (`POST /api/proxies/replace/preview`, which writes
  nothing), confirmed with the number going, the number coming and the format it was read as, and only then
  applied (`POST /api/proxies/replace`). Only the server's own `ok: true` clears the textarea.
- **A refusal is reported per line**, by number and reason, and nothing is written. The textarea keeps its text
  so the operator can fix it, and the stored pool is untouched.
- **Removal is explicit**: one proxy from its row (or its dialog), or every proxy from the panel's one page
  action. Both ask first, both name what goes and who is holding it, and both are refused while a run is in
  flight — a payload's egress is never deleted underneath it.
- **The record's dialog is a read.** It shows the address, the state, the default, the holder, the credential
  marker, the source (imported or added by hand), when it last changed and its record id, plus the same
  **Remove** the row offers (the confirmation opens on top of it, in the shared layer stack).
- **No password ever reaches the page** — only `hasPassword`, rendered as *Stored* / *None* — and no refusal
  quotes one.
- **There is no count cap**, no "Use as default", no rotation and no Test. A session's own egress is chosen on
  its own card; a payload's rotation is the proxy component's decision.

## States

| State | What is shown |
| --- | --- |
| Loading | `loadingState('Reading proxies…')` in the register's band — the page header is already there |
| Empty pool | **no rack at all** (and no count line), and the register's empty state: *No proxy is stored*, with a **Paste a pool** action that puts the cursor in the composer |
| Read failure, nothing shown | `errorState('Proxies could not be read')` with **Try again** |
| Read failure, a pool already shown | the last good pool stays; nothing is replaced by an error the operator did not ask for |
| Replacement refused | the composer's refusal list + *nothing was changed: …*; the pool and the textarea are untouched |
| Replacement cancelled | *replacement cancelled — nothing was changed.* |
| Removal refused (`session_active`) | the server's own sentence, as a toast; the row stays and the pool is re-read |
| A pool that fits on one page | no pager in the rack: `pagination()` renders nothing and its host takes no space |
| A re-read that found the same pool | nothing repaints: the galleries keep every row and slot whose mark is unchanged |

## Accessibility

- The rack is a **picture**, not a control: each page of it is `role="img"` with one `aria-label` stating the
  pool in words (*"6 stored proxies: 2 in use, 3 idle, 1 disabled"*); the pager beside it says which page of that
  pool is drawn. Each slot is a `div` with a `title` (its address, its state, its holder) and nothing in the rack
  is focusable, so the tab order starts in the register.
- The pager is the shared `components/pagination.js` control: a labelled `nav`, `disabled` ends, and
  `aria-current="page"` on the page it is on.
- The register's rows are `card-shell` cards: the shared hover border, `:focus-within` ring and token padding
  apply, and every action is a real `button` with a `title`.
- The composer's format picker is the shared `components/dropdown.js` (real listbox: arrows, Enter, Escape,
  `aria-expanded`, `aria-activedescendant`), the textarea has an `aria-label`, and every message is written into a
  `role="status"` slot.
- Dialogs are `role="dialog"` `aria-modal="true"`, labelled by their own title, focus moves in and is restored to
  the button that opened them, and Escape closes the top layer only.
- Colour is never the only signal: every state also carries its word in the register (`In use`, `Idle`,
  `Disabled`, `default`) and in the key beside the rack.


## The composition boundary (what this page is not)

- It is not a table: a proxy is a record, and the register is paginated by the shared gallery.
- It is not the Sessions page: it names a proxy's holder but never starts, stops or edits a session, and it
  cannot assign an egress to one.
- It is not settings: the *default* proxy is read here (`selected`) and written through the settings API
  elsewhere.

## Verified in a real browser

Real Chrome, `public/js/pages/proxies.js` as the panel serves it, fixtures for the API. Screenshots live in
`docs/screenshots/proxies/`:

| File | What it shows |
| --- | --- |
| `proxies-1440x900.png` | the page at 1440×900: the composer, then the pool, then the register |
| `proxies-1920x1080.png` | the same at 1920×1080 |
| `proxies-1280x800.png` | the same at 1280×800, where the register row still holds one line per proxy |
| `proxies-paged-1440x900.png` | a pool of 240: **three rows of marks** and the shared pager (*Page 1 of 3 · 240 proxies in the pool*) |
| `proxies-paged-2-1440x900.png` | the same pool on page 2 — the counts still describe all 240 |
| `proxies-row-focus-1440x900.png` | a register row hovered, with one of its actions focused |
| `proxies-details-1440x900.png` | the record's dialog: every fact, and the one action |
| `proxies-import-format-1440x900.png` | the composer with its format list open (six of the seven shapes) |
| `proxies-invalid-1440x900.png` | a refused list: the line numbers, the reasons, *nothing was changed* |
| `proxies-confirm-1440x900.png` | the confirmation a usable list earns |
| `proxies-empty-1440x900.png` | an empty pool: no rack, and the register points at the composer above |
| `proxies-reduced-1440x900.png` | `prefers-reduced-motion: reduce`: the same page, nothing moving |

## What is pinned, and where

| Rule | Test |
| --- | --- |
| The page renders one format selector, one textarea, and none of the removed controls (tabs, file picker, Add/Import/Export, default/rotate actions, Test) | `test/integration/proxies-page.test.js` §[1] |
| **The rack**: one slot per stored proxy, in the pool's order, with lit/hollow/dim/default, the four counts and the schemes present | §[1b] |
| **The page reads composer → pool → records**, and the strip is mounted on the shared gallery | §[1b] |
| The register: a row per proxy with its address, its credential marker and its holder; a re-read keeps unchanged rows as the same DOM nodes | §[2], §[2b] |
| The format selector decides the shape and travels with the request | §[2c] |
| **The record's dialog** reads the API's own facts and offers the one action | §[2d] |
| A refused list names its lines and writes nothing | §[3] |
| A usable list is confirmed before anything is replaced; a cancel writes nothing | §[4] |
| A confirmed replacement replaces the pool and only then clears the textarea | §[5] |
| **The rack is paged by the shared control, three rows at a time**, and its counts describe the whole pool | §[9] |
| The paste grammar and every advertised format | `test/unit/proxy-paste.test.js`, `test/unit/proxy-import.test.js` |
| The motion helpers, including the reduced-motion no-op | `test/unit/motion.test.js` |
| The shared shell, gallery, pager and dropdown this page composes | `test/unit/card-shell.test.js`, `test/unit/gallery.test.js`, `test/unit/dropdown.test.js` |

