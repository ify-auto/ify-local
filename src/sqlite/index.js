/**
 * The local SQLite database: one connection, one schema, small reusable helpers.
 *
 * Driver: the Node built-in `node:sqlite` module — the same driver the server uses
 * (`server/src/database/database.js`), so there is no native dependency and no build step.
 *
 * WHAT LIVES HERE, AND WHY
 * ------------------------
 * SQLite holds STRUCTURED LOCAL DATA only:
 *
 *   client_identity   the persisted device identity the `X-BLS-CLIENT` header is composed from
 *   auth_account      the NON-SECRET account record (never the access key)
 *   settings          the local application's own settings (one row per key)
 *   payloads          payload VERSION metadata (what was verified, when, by which key)
 *   payload_state     the active reference, the update and integrity lockouts
 *   client_data       the one `data` root the manifest's declared variables are stored under
 *   proxies           proxy configurations (credentials never leave the store)
 *   sessions          automation-run records, including the run that owns a document
 *   session_skips     the bounded record of navigations that did not run
 *
 * Payload CONTENT (manifest, scripts, hashes, signature) is NOT in the database: it lives on
 * the filesystem under `data/payloads/<id>/<version>/`, exactly as the extension kept it out
 * of `chrome.storage` and inside its own payload database. The database keeps the metadata
 * and the filesystem keeps the bytes; neither is a copy of the other.
 *
 * The access key is NOT stored here at all: the extension kept it in `chrome.storage.session`
 * (gone when the browser session ends), and the local equivalent is process memory.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { databaseFile } from '../paths.js';

/** SQLite default timestamp: UTC ISO-8601 with milliseconds. */
const NOW = "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))";

/** CHECK constraint rejecting values SQLite cannot read as a timestamp. */
const isTime = (column) => `datetime(${column}) IS NOT NULL`;

/** CHECK constraint for an optional timestamp column. */
const isNullableTime = (column) => `(${column} IS NULL OR datetime(${column}) IS NOT NULL)`;

let handle = null;
let depth = 0;

/** The path of the open database file. */
export function file() {
  return databaseFile;
}

const pragmas = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
`;

/**
 * The schema, as one migration chain. Every statement is additive and applied through the
 * `schema` version table below, so an existing local database is upgraded in place.
 */
export const migrations = [
  {
    version: 1,
    name: 'local-foundation',
    up: `
      CREATE TABLE client_identity (
        id               INTEGER PRIMARY KEY CHECK (id = 1),
        visitor_id       TEXT NOT NULL,
        profile_identity TEXT NOT NULL,
        client_id        TEXT NOT NULL,
        updated_at       TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('updated_at')})
      ) STRICT;

      -- The NON-SECRET account record. There is deliberately no column for the access
      -- key: the credential lives in auth_credential, SEALED, and never in clear text.
      CREATE TABLE auth_account (
        id              INTEGER PRIMARY KEY CHECK (id = 1),
        state           TEXT NOT NULL,
        connection      TEXT NOT NULL DEFAULT 'unknown',
        client_id       TEXT,
        profile_id      TEXT,
        registered      INTEGER,
        profile_status  TEXT,
        key_status      TEXT,
        key_expires     TEXT,
        owner_status    TEXT,
        last_checked_at TEXT,
        last_error      TEXT,
        updated_at      TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('updated_at')})
      ) STRICT;

      CREATE TABLE settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('updated_at')})
      ) STRICT;

      -- Payload VERSION metadata. The content is on disk; this row says what was verified.
      CREATE TABLE payloads (
        payload_id   TEXT NOT NULL,
        version      TEXT NOT NULL,
        key_id       TEXT,
        manifest     TEXT NOT NULL,
        script_names TEXT NOT NULL,
        hashes       TEXT NOT NULL,
        directory    TEXT NOT NULL,
        verified_at  TEXT NOT NULL CHECK (${isTime('verified_at')}),
        activated_at TEXT CHECK (${isNullableTime('activated_at')}),
        PRIMARY KEY (payload_id, version)
      ) STRICT;

      CREATE TABLE payload_state (
        payload_id     TEXT PRIMARY KEY,
        active_version TEXT,
        verified_at    TEXT CHECK (${isNullableTime('verified_at')}),
        key_id         TEXT,
        pending_update TEXT,
        integrity      TEXT,
        last_error     TEXT,
        last_check_at  TEXT CHECK (${isNullableTime('last_check_at')}),
        stream         TEXT,
        updated_at     TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('updated_at')})
      ) STRICT;

      -- The client-data root. ONE row: this is the extension's single 'data' key, and the
      -- declared variables live at the SAME nested paths inside the JSON it holds.
      CREATE TABLE client_data (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('updated_at')})
      ) STRICT;

      CREATE TABLE proxies (
        id          TEXT PRIMARY KEY,
        label       TEXT NOT NULL DEFAULT '',
        scheme      TEXT NOT NULL,
        host        TEXT NOT NULL,
        port        INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
        username    TEXT NOT NULL DEFAULT '',
        password    TEXT NOT NULL DEFAULT '',
        enabled     INTEGER NOT NULL DEFAULT 1,
        order_index INTEGER NOT NULL DEFAULT 0,
        status      TEXT NOT NULL DEFAULT 'pending',
        test        TEXT,
        source      TEXT NOT NULL DEFAULT 'manual',
        created_at  TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('created_at')}),
        updated_at  TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('updated_at')})
      ) STRICT;

      -- One row per automation RUN. 'tab_id' is the local page key and 'frame_id' is
      -- always 0 (the main frame), exactly as the extension keyed a run by tab+frame.
      CREATE TABLE sessions (
        id              TEXT PRIMARY KEY,
        run_id          TEXT NOT NULL,
        state           TEXT NOT NULL,
        page_id         TEXT,
        payload_id      TEXT,
        payload_version TEXT,
        profile_id      TEXT,
        proxy_id        TEXT,
        tab_id          INTEGER NOT NULL,
        frame_id        INTEGER NOT NULL DEFAULT 0,
        url             TEXT NOT NULL,
        execution_id    TEXT,
        source          TEXT,
        started_at      TEXT NOT NULL CHECK (${isTime('started_at')}),
        updated_at      TEXT NOT NULL CHECK (${isTime('updated_at')}),
        finished_at     TEXT CHECK (${isNullableTime('finished_at')}),
        error           TEXT,
        outcome         TEXT
      ) STRICT;

      CREATE INDEX idx_sessions_frame ON sessions (tab_id, frame_id, started_at DESC);
      CREATE INDEX idx_sessions_state ON sessions (state, started_at DESC);

      CREATE TABLE session_skips (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        at       TEXT NOT NULL CHECK (${isTime('at')}),
        tab_id   INTEGER,
        frame_id INTEGER,
        url      TEXT,
        reason   TEXT NOT NULL
      ) STRICT;

      CREATE INDEX idx_skips_at ON session_skips (at DESC);
    `
  },
  {
    version: 2,
    name: 'multi-session-rotation-gmail',
    up: `
      -- One row per LONG-LIVED automation session: the local browser context a user creates, drives
      -- and closes. 'sessions' above keeps recording the contract's per-RUN session (SESS-*), which
      -- is what the server sees; this row is what the local client owns between runs.
      CREATE TABLE automation_sessions (
        id         TEXT PRIMARY KEY,
        label      TEXT NOT NULL DEFAULT '',
        mode       TEXT NOT NULL CHECK (mode IN ('headful', 'headless')),
        state      TEXT NOT NULL,
        proxy_id   TEXT,
        payload_id TEXT,
        tab_id     INTEGER,
        url        TEXT,
        rotations  INTEGER NOT NULL DEFAULT 0 CHECK (rotations >= 0),
        created_at TEXT NOT NULL CHECK (${isTime('created_at')}),
        updated_at TEXT NOT NULL CHECK (${isTime('updated_at')}),
        closed_at  TEXT CHECK (${isNullableTime('closed_at')}),
        error      TEXT
      ) STRICT;

      CREATE INDEX idx_automation_state ON automation_sessions (state, created_at DESC);

      -- A per-session override of the DECLARED variables, at the same manifest path the profile-level
      -- value uses. The session's own value wins; the profile root remains the fallback, so a session
      -- that overrides nothing behaves exactly like the single-session client.
      CREATE TABLE session_variables (
        session_id TEXT NOT NULL,
        path       TEXT NOT NULL,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL CHECK (${isTime('updated_at')}),
        PRIMARY KEY (session_id, path)
      ) STRICT;

      -- Which proxy a session last ran on, and how many rotations it has asked for. Rotation is a
      -- POLICY input (the next eligible proxy) and a BOUND (a payload cannot rotate forever).
      CREATE TABLE proxy_usage (
        session_id TEXT PRIMARY KEY,
        proxy_id   TEXT,
        rotations  INTEGER NOT NULL DEFAULT 0 CHECK (rotations >= 0),
        used_at    TEXT NOT NULL CHECK (${isTime('used_at')})
      ) STRICT;

      -- The Gmail connection. The tokens are CIPHERTEXT (AES-256-GCM, key in data/config), so the
      -- database file alone is not enough to read a mailbox. No column ever holds a plaintext token.
      CREATE TABLE gmail_account (
        id           INTEGER PRIMARY KEY CHECK (id = 1),
        email        TEXT,
        scope        TEXT,
        token_cipher TEXT NOT NULL,
        expires_at   TEXT CHECK (${isNullableTime('expires_at')}),
        connected_at TEXT NOT NULL CHECK (${isTime('connected_at')}),
        updated_at   TEXT NOT NULL CHECK (${isTime('updated_at')}),
        last_error   TEXT
      ) STRICT;
    `
  },
  {
    version: 3,
    name: 'device-identity-from-windows',
    up: `
      -- The client identifier is now the Windows installation's own: node-machine-id's default
      -- output (the SHA-256 of the registry MachineGuid), read on demand and never stored. The
      -- per-installation random identity this client used before is removed, and the account row
      -- keeps no copy of the device id -- there is exactly one, and it belongs to the machine.
      DROP TABLE IF EXISTS client_identity;
      UPDATE auth_account SET client_id = NULL;
    `
  },
  {
    version: 4,
    name: 'saved-access-key',
    up: `
      -- The BLS access key is REMEMBERED so a launch can restore the session, and it is sealed with
      -- AES-256-GCM (key in data/config/access-key.key, outside this database) rather than stored in
      -- clear text. One row: a saved credential, or none.
      CREATE TABLE auth_credential (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        key_cipher TEXT NOT NULL,
        saved_at   TEXT NOT NULL CHECK (${isTime('saved_at')})
      ) STRICT;
    `
  },
  {
    version: 5,
    name: 'session-profile-retention',
    up: `
      -- A session says WHICH profile it runs as. The profile is the account's authorized one, so a
      -- session can never silently borrow another profile's variables or mailbox.
      ALTER TABLE automation_sessions ADD COLUMN profile_id TEXT;

      -- What happens to this session's own data when it reaches a terminal state. 'keep' is the old
      -- behaviour and stays the default, so nothing is deleted unless the user asked for it.
      ALTER TABLE automation_sessions ADD COLUMN retention TEXT NOT NULL DEFAULT 'keep'
        CHECK (retention IN ('keep', 'delete'));

      -- When that deletion ran. Non-null means it already happened, which makes the policy idempotent.
      ALTER TABLE automation_sessions ADD COLUMN purged_at TEXT CHECK (${isNullableTime('purged_at')});
    `
  },
  {
    version: 6,
    name: 'local-profiles',
    up: `
      -- LOCAL PROFILES. These are the agency owner's own identities, created on this machine — NOT the
      -- profile the main server returns for this installation. The id is generated here
      -- (PROFILE-XXX-XXX-XXX), never typed, and never sent to the main server.
      CREATE TABLE profiles (
        id         TEXT PRIMARY KEY CHECK (length(id) BETWEEN 8 AND 64),
        label      TEXT NOT NULL DEFAULT '',
        gmail      TEXT NOT NULL,
        created_at TEXT NOT NULL CHECK (${isTime('created_at')}),
        updated_at TEXT NOT NULL CHECK (${isTime('updated_at')})
      ) STRICT;

      CREATE INDEX idx_profiles_created ON profiles (created_at DESC);

      -- One Google OAuth configuration per profile. The secret is CIPHERTEXT (AES-256-GCM, key in
      -- data/config), so a copy of the database alone cannot read it, and it is never returned to a page.
      CREATE TABLE profile_oauth (
        profile_id    TEXT PRIMARY KEY,
        client_id     TEXT NOT NULL,
        secret_cipher TEXT NOT NULL,
        updated_at    TEXT NOT NULL CHECK (${isTime('updated_at')})
      ) STRICT;

      -- The declared-variable values of ONE profile, in exactly the shape the client-data root uses
      -- (\`{ schema: { variables: … } }\`), so the existing manifest validation applies unchanged.
      CREATE TABLE profile_data (
        profile_id TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL CHECK (${isTime('updated_at')})
      ) STRICT;
    `
  },
  {
    version: 7,
    name: 'session-local-profile',
    up: `
      -- TWO DIFFERENT PROFILES, and now two columns. \`profile_id\` (v5) is the CONTRACT profile: the
      -- identity the main server returns for this installation, which a run reports and the client is
      -- authorized for. This one is the LOCAL profile — a row of \`profiles\`, PROFILE-XXX-XXX-XXX, which
      -- owns this machine's declared-variable values, Gmail and OAuth configuration.
      --
      -- Nullable on purpose: a session created before profiles existed (or created without a profile)
      -- keeps reading the installation root, so nothing changes for it.
      ALTER TABLE automation_sessions ADD COLUMN local_profile_id TEXT;
    `
  },
  {
    version: 8,
    name: 'session-chrome-profile',
    up: `
      -- The DISPOSABLE Chrome user data directory this session owns: a fresh directory per session,
      -- named after the session id, created before the browser starts. Persisting it is what makes a
      -- crash recoverable: the next process can find the directory it must clean up (or resume with).
      ALTER TABLE automation_sessions ADD COLUMN chrome_profile_dir TEXT;

      -- ONE directory per session, enforced by the database as well as by the filesystem. A partial
      -- index because a session without a directory (a legacy row) is legitimate.
      CREATE UNIQUE INDEX idx_automation_sessions_chrome_dir
        ON automation_sessions (chrome_profile_dir)
        WHERE chrome_profile_dir IS NOT NULL;
    `
  },
  {
    version: 9,
    name: 'profile-gmail',
    up: `
      -- ONE MAILBOX PER PROFILE. The unit of Gmail authorization is a local profile, not the
      -- installation: profile A may be a@gmail.com and profile B b@gmail.com at the same time, behind the
      -- one agency OAuth application (the 'agencyOAuth' settings row). Keying the row by profile_id is
      -- what makes "profile A reads profile B's mail" impossible instead of merely unlikely.
      --
      -- Tokens stay CIPHERTEXT (AES-256-GCM, key in data/config), so the database alone reads nothing.
      -- 'client_fingerprint' records WHICH OAuth application issued them, so a later client-id change can
      -- be reported as "reconnect required" instead of failing on the next refresh.
      CREATE TABLE profile_gmail (
        profile_id         TEXT PRIMARY KEY,
        email              TEXT,
        scope              TEXT,
        token_cipher       TEXT NOT NULL,
        expires_at         TEXT CHECK (expires_at IS NULL OR datetime(expires_at) IS NOT NULL),
        connected_at       TEXT NOT NULL CHECK (${isTime('connected_at')}),
        updated_at         TEXT NOT NULL CHECK (${isTime('updated_at')}),
        last_error         TEXT,
        client_fingerprint TEXT
      ) STRICT;

      -- The installation-wide connection that existed before profiles owned mailboxes is ADOPTED only
      -- when there is exactly one profile, because then there is no other profile it could belong to.
      -- With two or more profiles the row stays in 'gmail_account', untouched and unused: guessing whose
      -- mailbox it is would hand one profile another profile's mail. No profile is disconnected by this
      -- migration, and no token is modified.
      INSERT INTO profile_gmail
        (profile_id, email, scope, token_cipher, expires_at, connected_at, updated_at, last_error, client_fingerprint)
      SELECT (SELECT id FROM profiles), email, scope, token_cipher, expires_at, connected_at, updated_at, last_error, NULL
        FROM gmail_account
       WHERE id = 1
         AND (SELECT COUNT(*) FROM profiles) = 1;
    `
  },
  {
    version: 10,
    name: 'extension-registry',
    up: `
      -- THE BROWSER BRIDGE. A Chrome extension instance is the one thing that executes anything in a
      -- browser now, so its identity is a stored fact: the server ISSUES the id on the first
      -- connection, and the extension sends it back forever after. It is NOT a session id — one
      -- extension instance may carry several sessions, and a session outlives a dropped stream.
      CREATE TABLE extensions (
        id              TEXT PRIMARY KEY,
        label           TEXT,
        chrome_profile  TEXT,
        version         TEXT,
        first_seen_at   TEXT NOT NULL CHECK (${isTime('first_seen_at')}),
        last_seen_at    TEXT NOT NULL CHECK (${isTime('last_seen_at')}),
        connection_id   TEXT,
        connected_at    TEXT CHECK (connected_at IS NULL OR datetime(connected_at) IS NOT NULL),
        disconnected_at TEXT CHECK (disconnected_at IS NULL OR datetime(disconnected_at) IS NOT NULL),
        meta            TEXT
      ) STRICT;

      -- EVERY COMMAND THIS SERVER SENT, and how far it got. This is the reconciliation record: a
      -- command that was SENT or ACKNOWLEDGED but never SETTLED is an UNCERTAIN outcome, and it is
      -- never replayed — the next process (or the next connection) reads this row and decides with
      -- the extension, instead of guessing. The payload of the result is bounded before it is stored.
      CREATE TABLE extension_commands (
        id            TEXT PRIMARY KEY,
        extension_id  TEXT NOT NULL,
        session_id    TEXT,
        type          TEXT NOT NULL,
        lane          TEXT NOT NULL,
        connection_id TEXT,
        state         TEXT NOT NULL,
        attempts      INTEGER NOT NULL DEFAULT 1,
        sent_at       TEXT NOT NULL CHECK (${isTime('sent_at')}),
        acked_at      TEXT CHECK (acked_at IS NULL OR datetime(acked_at) IS NOT NULL),
        settled_at    TEXT CHECK (settled_at IS NULL OR datetime(settled_at) IS NOT NULL),
        error         TEXT,
        result        TEXT
      ) STRICT;

      CREATE INDEX idx_extension_commands_session ON extension_commands (session_id, sent_at DESC);
      CREATE INDEX idx_extension_commands_open ON extension_commands (state, sent_at);

      -- WHICH extension instance carries a session. NULL for a session created before this column
      -- existed: it is bound on its next start (or when an operator picks one), never invented here.
      ALTER TABLE automation_sessions ADD COLUMN extension_id TEXT;
    `
  },
  {
    version: 11,
    name: 'session-started-at',
    up: `
      -- WHEN THIS SESSION WAS ACTUALLY STARTED, as opposed to created. The panel shows Started, Ended and
      -- a Duration; deriving "started" from created_at would be a different fact stated as this one — a
      -- session is created first and started later, and it may never be started at all.
      --
      -- Nullable on purpose: a session that has never started has no start time, and a row from before
      -- this column existed reports none rather than a guess.
      ALTER TABLE automation_sessions ADD COLUMN started_at TEXT
        CHECK (started_at IS NULL OR datetime(started_at) IS NOT NULL);
    `
  },
  {
    version: 12,
    name: 'three-session-states',
    up: `
      -- THE THREE PUBLIC SESSION STATES, IN THE DATABASE ITSELF.
      --
      -- Rows written before this hotfix say idle / starting / open / failed / closed. They are rewritten
      -- to the three states that describe a session's COMMUNICATION STREAM, so no reader has to guess
      -- and no query has to know about a state that no longer exists:
      --
      --   IDLE  the stream is not open        OPEN  the stream is established        STOP  it was stopped
      --
      -- A row left OPEN by the previous process is corrected to IDLE at boot (store.closeAbandoned),
      -- because the stream never survives a restart.
      UPDATE automation_sessions
         SET state = CASE
               WHEN lower(state) = 'open'              THEN 'OPEN'
               WHEN lower(state) IN ('closed', 'stop') THEN 'STOP'
               ELSE 'IDLE'
             END;

      -- The data policy is gone: a session is kept until it is explicitly deleted. The column is left in
      -- place — dropping it would rewrite a table that holds operator data — but nothing reads or writes
      -- it any more, and no route accepts it.
    `
  },
  {
    version: 13,
    name: 'profile-extensions',
    up: `
      -- ONE PROFILE -> MANY EXTENSIONS, ONE EXTENSION -> ONE PROFILE.
      --
      -- The assignment lives in its own table because it is a RELATIONSHIP, not an attribute of either
      -- side: a profile keeps its Gmail address whether it has one extension or five, and an extension
      -- keeps its identity whether it is assigned or waiting to be.
      --
      -- \`extension_id UNIQUE\` is the database-level half of "an extension belongs to exactly one
      -- profile": two rows naming the same extension cannot be inserted, whatever the application does.
      -- The primary key is the pair, so the same assignment cannot be written twice either.
      --
      -- The foreign keys state the intent (an assignment names a real profile and a real, registered
      -- extension). This build does not enable \`PRAGMA foreign_keys\`, so the application deletes the
      -- rows it owns explicitly inside the same transaction — the constraint is documentation and a
      -- guarantee for any tool that does enable it, not the mechanism the code relies on.
      --
      -- There is nothing to migrate: before this table there was NO link between a profile and an
      -- extension at all, so no existing row can be duplicated, orphaned or silently reassigned.
      CREATE TABLE profile_extensions (
        profile_id   TEXT NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
        extension_id TEXT NOT NULL UNIQUE REFERENCES extensions (id),
        assigned_at  TEXT NOT NULL CHECK (datetime(assigned_at) IS NOT NULL),
        PRIMARY KEY (profile_id, extension_id)
      ) STRICT;

      CREATE INDEX idx_profile_extensions_profile ON profile_extensions (profile_id);
    `
  },
  {
    version: 14,
    name: 'notifications',
    up: `
      -- THE LOCAL NOTIFICATION INBOX.
      --
      -- One row per notification the main server sent over the existing update socket. The
      -- five standard fields are stored as they arrived, and nothing else is invented:
      --
      --   id       the server's notification id — the dedupe key
      --   event    the event key, e.g. payload.updated
      --   title    the short display title
      --   message  the display message
      --   at       the server's ISO-8601 UTC timestamp
      --
      -- received_at is when THIS process accepted it, and expires_at is received_at + 24h.
      -- Expiry is measured from RECEIPT, not from the server's timestamp: a notification that
      -- arrives late must still be visible for a full 24 hours.
      --
      -- id is the PRIMARY KEY, so a repeated frame (a reconnect, a retried delivery) can
      -- never create a second inbox entry. The index on expires_at makes the sweep a range
      -- scan rather than a table scan.
      CREATE TABLE notifications (
        id          TEXT PRIMARY KEY CHECK (id <> ''),
        event       TEXT NOT NULL CHECK (event <> ''),
        title       TEXT NOT NULL CHECK (title <> ''),
        message     TEXT NOT NULL CHECK (message <> ''),
        at          TEXT NOT NULL CHECK (datetime(at) IS NOT NULL),
        received_at TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('received_at')}),
        expires_at  TEXT NOT NULL CHECK (${isTime('expires_at')})
      ) STRICT;

      CREATE INDEX idx_notifications_expires ON notifications (expires_at);
    `
  },
  {
    version: 15,
    name: 'notification-unread',
    up: `
      -- UNREAD STATE for the sidebar count. A notification is unread until the panel's
      -- Notifications page displays it (read_at is then set). Existing rows keep their
      -- content and become unread, which is the honest state: nobody has opened them yet
      -- through this build.
      --
      -- A separate timestamp — rather than a boolean — keeps WHEN it was read, and the
      -- partial index makes the unread count a tiny range scan.
      ALTER TABLE notifications ADD COLUMN read_at TEXT
        CHECK (read_at IS NULL OR datetime(read_at) IS NOT NULL);

      CREATE INDEX idx_notifications_unread ON notifications (read_at) WHERE read_at IS NULL;
    `
  },
  {
    version: 16,
    name: 'notification-data',
    up: `
      -- THE EVENT'S OWN DATA OBJECT, when the main-server rule that produced the
      -- notification is configured to include it.
      --
      -- The value is the JSON text that arrived over the existing notification socket, stored
      -- VERBATIM: the server neither filters nor reshapes it, and this column adds no shape of
      -- its own. Existing rows keep NULL, which is exactly "this notification carried no data"
      -- — the page renders it normally and never opens a data modal for it.
      ALTER TABLE notifications ADD COLUMN data TEXT;
    `
  },
  {
    version: 17,
    name: 'session-progress',
    up: `
      -- THE AUTOMATION'S PROGRESS RECORD, kept for as long as the session row exists.
      --
      -- The JSON holds the payload's own report (status, message, audio, current, total) plus the step
      -- list the local server accumulates (success/fail/skip). It is written by the session when a report
      -- arrives and read back into the same session when its card is rendered again, so a repaint, a
      -- start/stop and a process restart all show the same state. It is not a payload or a credential.
      ALTER TABLE automation_sessions ADD COLUMN progress TEXT;
    `
  },
  {
    version: 18,
    name: 'browser-owns-the-session',
    up: `
      -- THE CHROME EXTENSION ARCHITECTURE IS GONE: Playwright drives the installed Chrome, and every
      -- session owns its own persistent browser profile directory (named after the session id, under
      -- CHROME_PROFILE_ROOT). There is therefore no registered "extension instance" to hold, no command
      -- to address to one, and no profile-to-extension assignment to keep.
      --
      -- The three tables below existed ONLY for that architecture. Their rows describe a browser this
      -- client no longer addresses, so keeping them would leave a surface able to read a registration
      -- that can never connect again.
      DROP TABLE IF EXISTS profile_extensions;
      DROP TABLE IF EXISTS extension_commands;
      DROP TABLE IF EXISTS extensions;

      -- The column that named the instance a session was bound to. The BINDING is now the session's own
      -- profile directory, which is derived from the session id and needs no column.
      ALTER TABLE automation_sessions DROP COLUMN extension_id;

      -- The column a previous architecture wrote when a session's Chrome profile was allocated and
      -- deleted with the session. The directory is still per session, but it is WORKFLOW STATE — kept by
      -- a stop and removed by a delete — so it is derived from the session id instead of stored. Its
      -- index goes first: SQLite refuses to drop a column an index still names.
      DROP INDEX IF EXISTS idx_automation_sessions_chrome_dir;
      ALTER TABLE automation_sessions DROP COLUMN chrome_profile_dir;
    `
  },
  {
    version: 19,
    name: 'site-cooldown',
    up: `
      -- THE SITE'S OWN COOLDOWN: the instant before which a session must not navigate again.
      --
      -- A portal that answers "unusual activity detected" is counting requests, and a client that keeps
      -- trying is what turns a soft block into a permanent one. The value is derived from the refusal the
      -- site gave (browser/signals.js) and is PERSISTED, so a process restart does not erase a wait that is
      -- still in force. NULL — the state of every existing row — means no hold.
      ALTER TABLE automation_sessions ADD COLUMN blocked_until TEXT
        CHECK (blocked_until IS NULL OR datetime(blocked_until) IS NOT NULL);
    `
  },
  {
    version: 20,
    name: 'session-groups',
    up: `
      -- A PARENT SESSION CONTAINER: one row that GROUPS several child sessions created in one operation.
      --
      -- The parent is a MANAGEMENT entity and nothing else: it owns no browser, no proxy and no run. It
      -- exists so a batch of sessions ("create 5") stays one thing an operator can start, stop, rotate and
      -- watch together — and so that grouping survives a page refresh, a panel navigation and a process
      -- restart, which is why it is a row and not a rendering detail.
      --
      -- No browser state, proxy assignment, lifecycle state or execution context is stored here: those
      -- belong to the child sessions, and a parent's counts are always DERIVED from them. A parent can
      -- therefore never claim a status its children contradict.
      CREATE TABLE session_groups (
        id               TEXT PRIMARY KEY,
        label            TEXT NOT NULL DEFAULT '',
        mode             TEXT NOT NULL CHECK (mode IN ('headful', 'headless')),
        local_profile_id TEXT,
        include_proxy    INTEGER NOT NULL DEFAULT 0 CHECK (include_proxy IN (0, 1)),
        created_at       TEXT NOT NULL CHECK (${isTime('created_at')}),
        updated_at       TEXT NOT NULL CHECK (${isTime('updated_at')})
      ) STRICT;

      CREATE INDEX idx_session_groups_created ON session_groups (created_at DESC);

      -- WHICH GROUP A SESSION BELONGS TO. Nullable on purpose: every session created before this build
      -- (and every single-session creation) has no parent and therefore keeps behaving exactly as it did —
      -- it is listed and controlled on its own, standalone. No historical row is rewritten or removed.
      ALTER TABLE automation_sessions ADD COLUMN group_id TEXT;

      CREATE INDEX idx_automation_sessions_group ON automation_sessions (group_id, created_at DESC);
    `
  },
  {
    version: 21,
    name: 'group-proxy-history-and-completion',
    up: `
      -- THE EGRESSES A GROUP HAS SPENT, and the child that finished the workflow first.
      --
      -- WHY A TABLE AND NOT A COLUMN. A group's rotation rule is "no child of this group may come out through
      -- an egress another child of the group has already used", and that must survive a restart. The existing
      -- \`proxy_usage\` row keeps only the LAST proxy of a session (it is overwritten on every rotation), so it
      -- cannot answer the question: a session that rotated three times leaves one address behind. This table is
      -- the HISTORY, one row per (group, proxy), and it is independent of the live reservations — a proxy may
      -- no longer be reserved and still be excluded for that group.
      CREATE TABLE session_group_proxies (
        group_id   TEXT NOT NULL,
        proxy_id   TEXT NOT NULL,
        session_id TEXT,
        used_at    TEXT NOT NULL CHECK (${isTime('used_at')}),
        PRIMARY KEY (group_id, proxy_id)
      ) STRICT;

      CREATE INDEX idx_session_group_proxies_group ON session_group_proxies (group_id, used_at);

      -- THE HISTORY OF GROUPS THAT ALREADY EXIST is adopted from what is known: every proxy a grouped session
      -- still holds or last ran through. It is not the full history of those groups (it could not be), but it
      -- is the truth this database has, and it prevents an immediate re-use of the egresses in use today.
      INSERT OR IGNORE INTO session_group_proxies (group_id, proxy_id, session_id, used_at)
        SELECT s.group_id, s.proxy_id, s.id, s.updated_at
          FROM automation_sessions s
         WHERE s.group_id IS NOT NULL
           AND s.proxy_id IS NOT NULL;

      INSERT OR IGNORE INTO session_group_proxies (group_id, proxy_id, session_id, used_at)
        SELECT s.group_id, u.proxy_id, u.session_id, u.used_at
          FROM proxy_usage u
          JOIN automation_sessions s ON s.id = u.session_id
         WHERE s.group_id IS NOT NULL
           AND u.proxy_id IS NOT NULL;

      -- THE WINNER. When one child completes its whole workflow the group is decided: this records WHICH child
      -- won and WHEN, so the completion flow runs exactly once — not again after a restart, and never twice for
      -- two children that finish at nearly the same moment (the update below is conditional on it being empty).
      ALTER TABLE session_groups ADD COLUMN winner_session_id TEXT;
      ALTER TABLE session_groups ADD COLUMN completed_at TEXT
        CHECK (completed_at IS NULL OR datetime(completed_at) IS NOT NULL);
    `
  },
  {
    version: 22,
    name: 'telegram-deliveries',
    up: `
      -- THE TELEGRAM DELIVERY LEDGER: one row per LOCAL-SERVER EVENT that was considered for a
      -- Telegram alert, and how far its delivery got.
      --
      -- WHY A TABLE. Two requirements can only be met with a persisted record:
      --
      --   DEDUPLICATION  the primary key is the event's STABLE IDENTITY (a hash of the type, the
      --                  emission's own name, and the session/execution that produced it). A claim is
      --                  an INSERT ... ON CONFLICT DO NOTHING, so the same event delivered twice — a
      --                  retried frame, a reconnect, a restart — can never send a second message.
      --   DIAGNOSTICS    'pending' / 'sent' / 'failed' plus the attempt count and a safe error code
      --                  are what the Telegram tab reads. The record is separate from the automation
      --                  event's own outcome, so a delivery failure changes nothing about the run.
      --
      -- NOTHING SENSITIVE IS STORED: no message text, no chat id, no bot token, no event data. The
      -- columns are the event's type/name, the session/execution reference, a timestamp and the
      -- delivery's own status.
      CREATE TABLE telegram_deliveries (
        id           TEXT PRIMARY KEY CHECK (id <> ''),
        type         TEXT NOT NULL CHECK (type <> ''),
        event_name   TEXT,
        session_id   TEXT,
        execution_id TEXT,
        at           TEXT NOT NULL CHECK (datetime(at) IS NOT NULL),
        status       TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'sent', 'failed')),
        attempts     INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        error        TEXT,
        created_at   TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('created_at')}),
        updated_at   TEXT NOT NULL DEFAULT ${NOW} CHECK (${isTime('updated_at')})
      ) STRICT;

      CREATE INDEX idx_telegram_deliveries_at ON telegram_deliveries (at DESC, created_at DESC);
      CREATE INDEX idx_telegram_deliveries_status ON telegram_deliveries (status, created_at DESC);
    `
  },
  {
    version: 23,
    name: 'appointment-proxy',
    up: `
      -- THE PROXY THAT ACTUALLY CREATED THIS ACCOUNT'S APPOINTMENT — one JSON record per session.
      --
      -- WHY A COLUMN AND NOT A PROGRESS FIELD. The successful appointment proxy is a fact about the ACCOUNT's
      -- appointment, not about the run that happened to report it: a rotation changes the egress, a later failed
      -- attempt must not erase it, and the card must still show it after the run finished, the browser was
      -- stopped, or this process restarted. It is therefore kept beside the session's own record, written only by
      -- a confirmed booking report (\`session/appointment.js\` owns the merge rules), and it survives every
      -- progress change.
      --
      -- THE RECORD holds: the main session, the member session, the account/profile, the proxy the payload used
      -- (id AND the exact string the server resolved at report time), the appointment reference, the result, the
      -- usage instant and the last successful update. The exact string is stored so the copy route can answer it
      -- after the proxy record itself has been edited or removed; NO SNAPSHOT ever carries it unmasked.
      ALTER TABLE automation_sessions ADD COLUMN appointment TEXT;
    `
  },
  {
    version: 24,
    name: 'group-successful-session',
    up: `
      -- THE MEMBER SESSION THAT COMPLETED THE APPLICATION STEP, as the MAIN SESSION remembers it.
      --
      -- WHY IT IS PERSISTED ON THE PARENT. The member's own row already carries the appointment proxy record
      -- (migration 23), and the parent aggregates its children on every read. But the identity of the successful
      -- member must survive the things that make a child unreadable — the group reaching its final target, a member
      -- whose row a later process has not loaded, a restart — and it must be stated PER AUTHENTICATED ACCOUNT,
      -- because one main session may work several profiles and each keeps its own appointment. A derived-only
      -- answer would lose the reference exactly when the operator needs it.
      --
      -- 'success_by_profile' is a JSON map keyed by the account (the address the payload authenticated as, else the
      -- local profile, else the contract profile). Each value names the member session, its proxy id, the MASKED
      -- proxy address, the appointment reference, the result word and the instant. NOTHING SECRET IS STORED HERE:
      -- the exact egress string stays in the member's own appointment record, and the copy route reads it there.
      ALTER TABLE session_groups ADD COLUMN success_session_id TEXT;
      ALTER TABLE session_groups ADD COLUMN success_at TEXT
        CHECK (success_at IS NULL OR datetime(success_at) IS NOT NULL);
      ALTER TABLE session_groups ADD COLUMN success_by_profile TEXT;
    `
  }
];

/** Applies any migration the database has not yet recorded. Idempotent. */
function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema (version INTEGER PRIMARY KEY) STRICT');

  const { version } = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema').get();

  for (const migration of migrations) {
    if (migration.version <= version) continue;

    db.exec('BEGIN');
    try {
      db.exec(migration.up);
      db.prepare('INSERT INTO schema (version) VALUES (?)').run(migration.version);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw new Error(`migration ${migration.version} (${migration.name}) failed: ${error.message}`, {
        cause: error
      });
    }
  }
}

/**
 * Opens the database, applies pragmas and migrates. Idempotent.
 *
 * `:memory:` is accepted for tests, and a test that wants an isolated file passes its own
 * path — exactly the seam the server's own suites use.
 */
export function open(target = databaseFile) {
  if (handle) return handle;

  if (target !== ':memory:') mkdirSync(dirname(target), { recursive: true });

  handle = new DatabaseSync(target);
  handle.exec(pragmas);
  migrate(handle);
  return handle;
}

/** The open handle. Throws if the database was never opened. */
export function get() {
  if (!handle) throw new Error('database is not open');
  return handle;
}

/** Runs `fn` inside a write transaction. Rolls back and rethrows on error. */
export function tx(fn) {
  const db = get();

  if (depth > 0) return fn(db); // already inside a transaction

  db.exec('BEGIN IMMEDIATE');
  depth += 1;

  try {
    const result = fn(db);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The connection already unwound.
    }
    throw error;
  } finally {
    depth -= 1;
  }
}

/** Closes the database. Safe to call when it was never opened. */
export function close() {
  if (!handle) return;
  handle.close();
  handle = null;
  depth = 0;
}

/** A JSON column read as a value, or `fallback` when it is absent or unreadable. */
export function readJson(text, fallback = null) {
  if (typeof text !== 'string' || text.length === 0) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** A value written as a JSON column. */
export function writeJson(value) {
  return JSON.stringify(value ?? null);
}
