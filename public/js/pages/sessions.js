/**
 * Sessions — the sessions this client runs.
 *
 * WHAT A SESSION IS. One local profile, one proxy policy and ONE persistent browser: the local server
 * launches the installed Google Chrome through Playwright, on a profile directory that belongs to the
 * session, and the payload runs in the page's main world before the site's own scripts.
 *
 * THE STATE IS THE BROWSER, and it is the backend's, never the page's:
 *
 *   IDLE   the session exists and its browser is closed
 *   OPEN   the browser is up and the payload is running in the page
 *   STOP   the operator stopped it; the record (and its data) are kept
 *
 * Starting / Stopping / Error are shown BESIDE that state, from the lifecycle layer's own pending action
 * and the snapshot's `error` field. They are operational facts about a request, not lifecycle states, so
 * a card can say "Starting…" while the persisted state is still IDLE — and a failure never silently
 * becomes IDLE.
 *
 * WHAT THIS PAGE OWNS, AND WHAT IT BORROWS:
 *
 *   BORROWED  the records, their progress and each in-flight action — `core/session-state.js`;
 *             the transport — `core/session-stream.js`;
 *             the card — `components/session-card.js` (updated in place);
 *             the strip — `components/tabs.js`; the grid and pager — `components/gallery.js`.
 *   OWNS      what a session card can DO (start, stop, delete, change proxy), the profile/proxy lookups
 *             those dialogs need, and the sounds a progress report asks for.
 *
 * WHY A CARD IS UPDATED IN PLACE. A progress frame arrives several times a minute; rebuilding the card for
 * each one would replace its actions, its focus and its bar. `card.update(...)` patches the fields that
 * changed, so only the affected component moves — and the page never rebuilds the grid for one event.
 *
 * NOTHING HERE POLLS. The shell reads `/api/sessions` once when it is asked to, the stream carries every
 * change, and pagination capacity is measured from the rendered grid with a ResizeObserver.
 */

import { api, seg } from '../core/api.js';
import { sessionState } from '../core/session-state.js';
import * as sessionStream from '../core/session-stream.js';
import { confirmDelete, formModal } from '../core/dialog.js';
import { ok, toast } from '../core/notify.js';
import { el, input, notice } from '../core/ui.js';
import { store } from '../core/state.js';
import { navigate } from '../core/router.js';
import { pageHeader } from '../components/card.js';
import { createCardGallery } from '../components/gallery.js';
import { createTabs } from '../components/tabs.js';
import { actionButton } from '../components/form.js';
import { createDropdown } from '../components/dropdown.js';
import { createChoice } from '../components/choice.js';
import { VISIBILITY, VISIBILITY_OPTIONS } from '../components/browser-status.js';
import { createProxySelect } from '../components/proxy-select.js';
import { sessionCard } from '../components/session-card.js';
import { sessionGroupCard } from '../components/session-group.js';
import { openSessionManage } from '../components/session-manage.js';
import { openStatusDialog } from '../components/status-dialog.js';
import { loadingState, emptyState, errorState } from '../components/states.js';
import { createAudioService, shouldPlayProgressAudio, silentProgress } from '../core/audio.js';

/** The ONE state the page compares against: anything else is "not open". */
const OPEN = 'OPEN';

/**
 * HOW MANY SESSIONS, AND HOW THEY LOOK WHEN THE DIALOG OPENS.
 *
 * THERE IS NO MAXIMUM. The operator's count is theirs — the server accepts any safe positive whole number, and this
 * dialog therefore has no `max` and no ceiling of its own to explain or enforce. A number that is not a whole count
 * (a fraction, zero, a negative, a non-number) is refused here BEFORE a request is made; the server refuses it too.
 *
 * THE DEFAULTS ARE THE MEANING OF THE FEATURE: a batch is a set of independent, unattended browsers, so each one
 * gets its own egress and runs in the background unless the operator says otherwise.
 */
const DEFAULT_COUNT = 1;
const DEFAULT_INCLUDE_PROXY = true;
const DEFAULT_VISIBILITY = 'headless';

/**
 * THE PARENT'S OPERATIONS THE PAGE MAY ASK FOR.
 *
 * `start` and `stop` only: a proxy rotation is the PAYLOAD's ask for ONE child (`actions / proxy / rotation`),
 * and a delete is its own route. There is deliberately no parent-level rotation here.
 */
const GROUP_ACTIONS = Object.freeze({ start: 'start', stop: 'stop' });

/**
 * HOW LONG A PARENT-WIDE OPERATION MAY SHOW ITSELF AS RUNNING.
 *
 * The request answers immediately and the manager reports per child, so this is only the safety net that keeps a
 * button from spinning if a result frame is lost (a dropped stream, a closed page). It never invents a result.
 */
const GROUP_OPERATION_TIMEOUT_MS = 20000;

/**
 * THE TWO LISTS OF THE SESSIONS PAGE, and they are never mixed.
 *
 * **Sessions GR** holds the MAIN sessions: a management row over a batch, which owns no browser, holds members and
 * draws the group card. **Sessions SN** holds the SINGLE sessions: one local profile, one proxy, one persistent
 * browser each.
 *
 * THEY ARE CLASSIFIED BY THE SERVER'S OWN FACT — `groupId` — and by nothing else: not a label, not a name prefix, not
 * which list happened to arrive first. One predicate (`standaloneSessions`) decides the SN tab and the complement
 * decides GR, so a session cannot appear in both.
 */
const TABS = [
  { id: 'groups', title: 'Sessions GR', iconName: 'sessions' },
  { id: 'sessions', title: 'Sessions SN', iconName: 'sessions' }
];

/**
 * THE GALLERY'S CARD BOX — one width for every card, and the stylesheet's `.session-gallery` modifier
 * states the minimum. HOW MANY cards a page holds is not decided here: the shared gallery measures the
 * columns the browser actually laid out and holds `columns × 2`.
 */
const CARD = { min: 248, gap: 12, rows: 2 };

export default {
  title: "Sessions",

  async render(root) {
    root.append(
      pageHeader({
        eyebrow: "Runtime",
        title: "Sessions",
        desc:
          "Each session is one workflow: a local profile, a proxy and its OWN persistent Chrome profile. " +
          "Start launches the browser on the manifest's target and runs the payload; Stop closes it and keeps the session.",
        actions: [
          actionButton("New session", {
            kind: "primary",
            run: async () => openCreate(),
          }),
        ],
      }),
    );

    // ---- the tab strip: ONE shared component, the same one Profiles and Proxies use -----------
    /**
     * THE TWO GALLERIES ARE ASSIGNED, NOT CONST-DECLARED, because the strip is created first (its panels are where
     * they live) and `createTabs` selects its initial tab immediately — which calls `onSelect` before those
     * declarations would have run. A `let` that starts null makes that ordering explicit instead of a temporal dead
     * zone, and every use below is after the assignment.
     */
    let groupsGallery = null;
    let sessionsGallery = null;

    const tabs = createTabs({
      tabs: TABS,
      ariaLabel: 'Session sections',
      initial: 'sessions',
      /**
       * A HIDDEN PANEL CANNOT BE MEASURED, so the gallery it holds must be re-measured the moment its tab becomes
       * visible — otherwise the page it shows keeps the capacity it had while it was invisible (one column), and its
       * pager would be wrong for the width it now has. Selecting is the only event that can make that true.
       */
      onSelect: (id) => {
        const target = id === 'groups' ? groupsGallery : sessionsGallery;
        target?.resize();
      }
    });
    root.append(tabs.element);

    // ---- page-local state: what the DIALOGS need, never a copy of a session -------------------
    const state = {
      profiles: [],
      // THE PROXY POOL, read once with everything else: the create dialog and the card's proxy dialog
      // both offer it, and a proxy is never invented on the client.
      proxies: [],
      owners: [],
      inUse: [],
      /**
       * WHICH PARENTS HAVE AN OPERATION IN FLIGHT (`start` / `stop` / `delete`), and what each is doing.
       *
       * The POST is accepted immediately and the work continues on the server, so the busy state lives until the
       * operation's own result frame arrives (or the bounded wait expires). `state.groupOps` is the same lock with
       * the operation's name and timer, so a stale entry can never spin forever.
       */
      groupBusy: new Set(),
      groupOps: new Map(),
      /** The OPEN full-screen Manage view, and the parent it belongs to — or null. */
      manage: null,
      manageGroupId: null,
      /**
       * THE GROUPS WHOSE WINNER THIS PAGE HAS ALREADY ACTED ON (`groupId:sessionId`).
       *
       * A reloaded page records the winners it finds in the collection WITHOUT acting on them, and a frame that
       * repeats one is ignored, so the Profile window opens exactly once per completion.
       */
      won: new Set()
    };

    /**
     * THE PROGRESS SOUNDS, shared by every card: one Audio element per logical type, created on first use
     * and reused for every event and every re-render.
     */
    const audio = createAudioService();

    // Autoplay is unlocked ONCE, on the first gesture, silently. No timer, no polling, no audible sound.
    const unlock = () => audio.prime();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointerdown', unlock, { once: true, passive: true });
      window.addEventListener('keydown', unlock, { once: true });
    }

    const sessionsPanel = tabs.panels.get('sessions');
    const groupsPanel = tabs.panels.get('groups');
    const noticeHost = el('div', { class: 'session-notice' });

    /**
     * A MAIN SESSION IS A CARD LIKE ANY OTHER — inside its own gallery, with the SAME pagination component.
     *
     * This used to be a plain list above the session gallery, which meant a group had no page of its own and the two
     * lists shared a scroll. Two galleries of the SAME component (`createCardGallery`) is the one implementation:
     * the same capacity measurement, the same pager, the same clamping when the dataset shrinks, and the same
     * "nothing here yet" slot. Each tab pages its OWN collection, so a count on one tab can never be read from the
     * other's dataset.
     *
     * `groupNodes` is kept because a group is UPDATED in place (`node.update(...)`) far more often than the
     * collection changes: the gallery's signature for a group is its id, so a repaint keeps the node it already has
     * and the card's own `update` moves the numbers.
     */
    const groupNodes = new Map();

    groupsGallery = createCardGallery({
      className: 'card-gallery session-gallery session-group-gallery',
      pagerClassName: 'card-gallery-pager session-pager',
      ariaLabel: 'Main sessions',
      minCard: CARD.min,
      gap: CARD.gap,
      rowsPerPage: CARD.rows,
      label: 'main sessions',
      key: (group) => group.id,
      signature: (group) => group.id,
      card: (group) => {
        const node = groupCardOf(group);
        groupNodes.set(group.id, node);
        return node;
      },
      empty: () =>
        emptyState({
          title: 'No main sessions yet',
          message:
            'A main session is created by starting more than one session at once: it holds them, and it runs their shared workflow.',
          action: actionButton('New session', {
            size: 'sm',
            kind: 'primary',
            run: async () => openCreate()
          })
        })
    });

    groupsPanel.append(groupsGallery.element);

    /**
     * THE GALLERY: the shared component, with its own page index and capacity. A card is ADDED or REMOVED
     * through it; an UPDATE never goes through it, because the card patches itself in place.
     */
    sessionsGallery = createCardGallery({
      className: 'card-gallery session-gallery session-single-gallery',
      pagerClassName: 'card-gallery-pager session-pager',
      ariaLabel: 'Sessions',
      minCard: CARD.min,
      gap: CARD.gap,
      rowsPerPage: CARD.rows,
      label: 'sessions',
      key: (session) => session.id,
      // A card whose session is unchanged keeps its NODE when the gallery reconciles (a creation or a

      // removal elsewhere), so a focused action is never rebuilt out from under the operator.

      signature: (session) => JSON.stringify(session),
      card: (session) => cardOf(session),
      /**
       * THE EMPTY STATE IS THIS TAB'S OWN. The gallery holds only the STANDALONE sessions and pages only them, so
       * "nothing here yet" is exactly "no single session exists" — the main sessions are another tab's collection and
       * cannot fill this slot (or be hidden by it).
       */
      empty: () =>
        emptyState({
          title: 'No sessions yet',
          message:
            'Create one: it gets its own persistent Chrome profile, so its cookies and sign-ins survive a stop.',
          action: actionButton('New session', {
            size: 'sm',
            kind: 'primary',
            run: async () => openCreate()
          })
        })
    });

    /**
     * THE SAME CLASSIFICATION, TWICE — and it is the SERVER's `groupId` that decides it.
     *
     * `standaloneSessions()` is the SN tab's whole dataset; a main session is what the group list holds. One session
     * can never be in both, because the two predicates are `!groupId` and "the group row's own children".
     */
    function standaloneSessions() {
      return sessionState.list().filter((session) => !session.groupId);
    }

    const gallery = sessionsGallery.grid;
    sessionsPanel.append(noticeHost, sessionsGallery.grid, sessionsGallery.pager);
    gallery.append(loadingState('Loading sessions\u2026'));

    // ---- the ONE initial read --------------------------------------------------------------
    // The read's sequence is taken FIRST, so a frame the stream delivers while it is in flight is not
    // overwritten by an answer that predates it.
    const since = sessionState.seq();
    try {
      const [sessions, profileList, proxyPool] = await Promise.all([
        api.get('/api/sessions'),
        api.get('/api/profiles'),
        api.get('/api/proxies').catch(() => null)
      ]);
      sessionState.applyDocument(sessions ?? {}, { since });
      // A WINNER THAT ALREADY EXISTED IS NOT NEWS. A group whose completion happened before this page was opened
      // (a reload, another tab, a restart) is remembered as "already handled" — the Profile window must not be
      // forced open again by a page that merely arrived late.
      for (const group of sessionState.groups()) {
        if (group?.winner?.sessionId) state.won.add(`${group.id}:${group.winner.sessionId}`);
      }
      state.profiles = Array.isArray(profileList?.profiles) ? profileList.profiles : [];
      state.proxies = Array.isArray(proxyPool?.proxies) ? proxyPool.proxies : [];
      state.owners = Array.isArray(proxyPool?.owners) ? proxyPool.owners : [];
      state.inUse = Array.isArray(proxyPool?.inUse) ? proxyPool.inUse : [];
    } catch {
      gallery.replaceChildren(
        errorState({
          title: 'Sessions are unavailable',
          message: 'The list could not be read. Try again.',
          onRetry: () => render(root)
        })
      );
      return;
    }

    // ---- the ONE subscription: every change the state layer writes arrives here --------------
    const unsubscribeState = sessionState.subscribe(({ change, sessionId, session }) => {
      // A page the router has already replaced owns nothing: its listeners are dropped here, which is
      // what keeps a navigation from leaving a subscription (and a card reference) behind.
      if (!sessionsPanel.isConnected) {
        teardown();
        return;
      }

      if (change === 'reset' || change === 'init' || change === 'removed') {
        // The COLLECTION changed under the page (a fresh read, a deletion): the gallery repaints, and
        // with it the pager. That is the only time more than one card is touched.
        // A FRESH DOCUMENT IS AUTHORITATIVE: a parent operation the page was waiting on either finished (its
        // result is on the stream) or is still running — and the SERVER refuses a second one by name. So the
        // pending state is dropped here, because a card must never sit disabled on a frame that may have been
        // missed while the connection was down.
        if (change !== 'removed') settleAllGroupOperations();
        paint();
        return;
      }

      if (change === 'created') {
        // A creation touches ONE card — or one parent, when the new session belongs to a group.
        const created = sessionId ? sessionState.get(sessionId) : null;
        if (created?.groupId) {
          // A NEW CHILD CAN ALSO HAVE CREATED ITS MAIN SESSION: the group gallery is re-read (one page of it), and
          // that group's card is patched in place if it is already on screen.
          paintGroups();
          updateGroupCard(created.groupId);
          return;
        }
        // A STANDALONE session is APPENDED by the gallery, so the cards already on screen keep their DOM (and
        // the focus, scroll and progress they hold). If the new card belongs on another page the gallery
        // reconciles instead — either way the collection is the state layer's.
        sessionsGallery.render({
          items: standaloneSessions(),
          change: sessionId ? { type: 'add', id: sessionId } : null
        });
        return;
      }

      // A MAIN SESSION appeared, changed or went: only the GR gallery is touched — it is its own collection,
      // paged by its own pager, so the SN tab's cards and counts are untouched by it.
      if (change === 'groups') {
        paintGroups();
        if (sessionId) updateGroupCard(sessionId);
        return;
      }

      // A PARENT-WIDE OPERATION finished: the busy state ends, and what it did is reported.
      if (change === 'group-result') {
        settleGroupOperation(sessionId, session, session?.operation ?? null);
        return;
      }

      // ONE CHILD WON ITS GROUP: the operator is shown that child's profile (the existing Profile window).
      if (change === 'won') {
        announceWinner(sessionId);
        return;
      }

      // EVERYTHING ELSE touches ONE card: patch it, and only it — and its parent's counts.
      if (sessionId) patchCard(sessionId);

      // A request that never answered: the card stops loading, and the TRUTH is re-read from the server.
      if (change === 'timeout') recover(sessionId);
    });

    // ---- the stream: the sound of a frame, and a re-read after a reconnection ---------------
    const unsubscribeFrames = sessionStream.subscribeFrames((payload, result) => {
      if (!payload || payload.type !== 'session.progress') return;
      const progress = payload.progress ?? null;
      /**
       * THE SOUND TRAVELS WITH THE REPORT, AND ONLY WHEN THE REPORT IS NEWS.
       *
       * Three things silence it, and each is a different fact:
       *   - a republished frame (`silent`) is the record changing shape (a reopen, a clear) — the payload
       *     said nothing, so nothing is heard;
       *   - a frame the state layer answered `unchanged` for is the SAME progress value arriving again (a
       *     reconnect, a replay, a duplicate report): the sound it named was already played for that event;
       *   - an event that names no sound the client ships is simply not played (the audio service answers
       *     `unknown_type`), because rendering never invents audio.
       *
       * `audio.play` resolves with a result and never throws, so a refused autoplay cannot break the frame
       * that carried it — and the frame has already been applied by the time this runs.
       */
      const changed = result === null || result === undefined ? true : result.change !== 'unchanged';
      if (progress && changed && silentProgress(payload) !== true && shouldPlayProgressAudio(progress)) {
        audio.play(progress.audio);
      }
    });

    const unsubscribeConnection = sessionStream.subscribeConnection(({ state: live, reconnected }) => {
      if (!sessionsPanel.isConnected) return;
      if (live === sessionStream.CONNECTION.error) {
        noticeHost.replaceChildren(
          notice('Live updates are not arriving right now; the list is re-read when the connection returns.', 'warning')
        );
      } else {
        noticeHost.replaceChildren();
      }
      // A RECONNECT MEANS FRAMES WERE MISSED: they cannot be replayed, so the collection is re-read.
      if (reconnected) replenish();
    });

    // The stream may already be open (the shell starts it with the session); `start` is idempotent.
    sessionStream.start();
    paint();

    /**
     * THE VISIBILITY HOOK. A tab that was hidden may have missed frames (a browser can suspend a
     * background page), so becoming visible re-arms the stream and re-reads the collection. ONE listener
     * per render, removed by `teardown`.
     */
    let wakeHandler = null;
    /**
     * THE RESIZE HOOK. The gallery measures the grid it renders (a ResizeObserver), and a window resize is exactly the
     * event that changes how many columns fit. Asking it to re-measure here is a second, explicit path to the same
     * answer — cheap, and it means a resized window never leaves a stale page capacity behind.
     */
    let resizeHandler = null;
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      wakeHandler = wake;
      document.addEventListener('visibilitychange', wakeHandler);

      resizeHandler = () => {
        if (!sessionsPanel.isConnected) return;
        // BOTH galleries: a window resize changes the columns of whichever tab is on screen, and the other one is
        // re-measured when it is selected again (`onSelect`).
        sessionsGallery.resize();
        groupsGallery.resize();
      };
      window.addEventListener('resize', resizeHandler);
    }

    // ---- sessions tab: the facts one card shows -------------------------------------------

    /** The profile a session belongs to, as a person reads it. */
    function profileLabel(session) {
      if (!session?.localProfileId) return "installation root";
      const found = state.profiles.find(
        (entry) => entry.id === session.localProfileId,
      );
      if (!found) return session.localProfileId;
      return found.label ? found.label : found.id;
    }

    /**
     * Re-reads the proxy pool after something reserved or released a proxy.
     *
     * THE BACKEND IS THE AUTHORITY on eligibility, so a failure here changes nothing except the hints the
     * dialogs show: it is never surfaced as an error and never blocks the operation that succeeded.
     */
    async function refreshProxyPool() {
      try {
        const pool = await api.get("/api/proxies");
        state.proxies = Array.isArray(pool?.proxies) ? pool.proxies : state.proxies;
        state.owners = Array.isArray(pool?.owners) ? pool.owners : [];
        state.inUse = Array.isArray(pool?.inUse) ? pool.inUse : [];
      } catch {
        // Keep the last known pool; the server still refuses an unavailable proxy by name.
      }
    }

    // ---- the card, and the ONE way a card changes ------------------------------------------

    /** ONE card, built by the shared component: the page decides only WHAT it can do. */
    function cardOf(session) {
      const transition = sessionState.pendingOf(session.id);
      return sessionCard({
        session,
        profileLabel,
        transition,
        busy: transition !== null || session.busy === true,
        handlers: {
          start: startSession,
          stop: stopSession,
          remove: deleteSession,
          changeProxy: openProxyChange,
          // THE EGRESS ROW: the card shows an address, and this is the one thing that asks for the credential.
          copyProxy,
          // THE APPOINTMENT'S OWN EGRESS: the exact proxy the payload used, from the booking route.
          copyAppointmentProxy,

          // THE PAYLOAD'S OWN BUTTON: the page sends the id back and lets the payload decide.
          action: runPayloadAction
        }
      });
    }

    /**
     * THE CHILDREN OF ONE PARENT, as the page renders them.
     *
     * The LIVE record wins over the parent's own copy (it is the newest thing the page knows: progress, state,
     * error, completion), and a child the parent lists but the page has never received a snapshot for is still
     * rendered from the parent's copy — which is what keeps a parent's children visible after a restart.
     */
    function childrenOf(group) {
      const listed = Array.isArray(group?.children) ? group.children : [];
      return listed
        .map((child) => sessionState.get(child?.id) ?? child)
        .filter((child) => child && typeof child.id === 'string' && child.id);
    }

    /**
     * ONE parent card — COMPACT: seven facts and the five actions (Start · Stop · Delete · Manage · Open).
     *
     * The children are not drawn here at all: they are what **Manage** opens. A rotation is not offered here
     * either, because it belongs to the payload of an individual child (`actions / proxy / rotation`). **Open** shows
     * the completed child's browser in a window; which child that is, is the server's decision.
     */
    /**
     * THE PATCH a parent card is built AND updated with — the derived facts PLUS which operation is in flight,
     * because a Stop must be able to win a start (the toggle stays enabled while `operation` is 'start').
     */
    function groupPatch(group) {
      return {
        group,
        children: childrenOf(group),
        busy: state.groupBusy.has(group.id),
        operation: state.groupOps.get(group.id)?.operation ?? null
      };
    }

    function groupCardOf(group) {
      return sessionGroupCard({
        ...groupPatch(group),
        handlers: {
          start: (target) => runGroupAction(target, 'start'),
          stop: (target) => runGroupAction(target, 'stop'),
          remove: (target) => deleteGroup(target),
          manage: (target) => openManage(target),
          open: (target) => openCompletedChild(target),
          // THE SUCCESSFUL MEMBER SESSION: the one that completed the application step, from the server's record.
          openSuccessfulSession: (target, member) => openSuccessfulSession(target, member),
          // THE MAIN CARD'S COPY: it always names the MEMBER that holds the account's appointment.
          copyAppointmentProxy,

          // THE OPERATOR'S HALF OF `action_required`: the server hands the SAME step back to the workflow.
          resume: (target, step) => resumeGroupStep(target, step)
        }
      });
    }

    /**
     * Paints the MAIN sessions from the state layer — one page of them, through the shared gallery.
     *
     * A parent that is still there keeps its NODE and is `update`d (its numbers are patched); only a parent that
     * appeared or disappeared touches the gallery's structure, and only a change that pushes a card onto another page
     * moves the pager. The collection is the state layer's, and the page size is the SAME as the single sessions'.
     */
    function paintGroups() {
      const groups = sessionState.groups();
      groupsGallery.render({ items: groups });
      /**
       * EVERY CARD IS BROUGHT UP TO DATE WITHOUT BEING REBUILT. The gallery keeps the node it already had for a
       * group id (its signature is the id), so the numbers, the proxy line and the workflow row move through the
       * card's own `update` — a focused button or an open control on that card survives the paint.
       */
      for (const group of groups) updateGroupCard(group.id);
      // A node the gallery no longer draws (a deleted group, a page it left) is not kept alive by this map.
      for (const [id, node] of groupNodes) {
        if (node.isConnected !== true) groupNodes.delete(id);
      }
    }

    /** Patches ONE parent in place — its numbers, its proxy line, its busy state. */
    function updateGroupCard(groupId) {
      const node = groupId ? groupNodes.get(groupId) : null;
      const group = groupId ? sessionState.group(groupId) : null;
      if (!node || !group || node.isConnected !== true) return false;
      node.update(groupPatch(group));
      return true;
    }

    /**
     * Paints the whole page from the state layer.
     *
     * Used only when the COLLECTION changes — a fresh read, a creation, a deletion. Each tab paints its OWN gallery,
     * so a change to one collection never repaints (or re-pages) the other.
     */
    function paint() {
      paintGroups();
      repaintGallery();
    }

    /**
     * Re-renders the single-session gallery from the state layer WITHOUT rebuilding its cards.
     *
     * The gallery reconciles by signature, so a card whose session did not change keeps its node — no flicker, no lost
     * focus, no lost scroll — and a page that merely received a parent frame does not repaint its cards at all.
     */
    function repaintGallery() {
      sessionsGallery.render({ items: standaloneSessions() });
    }

    /** The card currently on screen for a session, or null when it is on another gallery page. */
    function cardFor(sessionId) {
      for (const panel of [sessionsPanel, groupsPanel]) {
        for (const node of panel.querySelectorAll('.session-card')) {
          if (node.dataset.session === sessionId) return node;
        }
      }
      return null;
    }

    /**
     * Patches ONE card from the state layer — the whole point of the card's `update`.
     *
     * A session that is not on the visible gallery page keeps its state; the next render of that page takes it
     * from there. A grouped child is patched through the Manage view when it is the one on screen, and its parent's
     * numbers are always brought up to date from it.
     */
    function patchCard(sessionId) {
      const session = sessionId ? sessionState.get(sessionId) : null;
      if (!session) return;

      const card = cardFor(sessionId) ?? state.manage?.cardFor(sessionId) ?? null;
      if (card && typeof card.update === 'function') {
        const transition = sessionState.pendingOf(sessionId);
        const patch = { session, transition, busy: transition !== null || session.busy === true };
        // `progress` is sent only when the snapshot actually carries it: a snapshot that says nothing about
        // progress must not wipe the steps an earlier event already reported.
        if (Object.prototype.hasOwnProperty.call(session, 'progress')) patch.progress = session.progress;
        card.update(patch);
      }

      // THE PARENT'S NUMBERS ARE DERIVED: one child's change moves one count, in place — and the Manage view's
      // category badges with it (its list is only re-fed when the membership really changed).
      if (session.groupId) {
        updateGroupCard(session.groupId);
        if (state.manage?.isOpen?.() === true && state.manageGroupId === session.groupId) {
          state.manage.update({ sessions: childrenOf(sessionState.group(session.groupId)) });
        }
      }
    }

    /** Re-reads the whole collection and applies it to the state layer (a missed-event recovery). */
    async function replenish() {
      const startAt = sessionState.seq();
      try {
        const document_ = await api.get('/api/sessions');
        sessionState.applyDocument(document_ ?? {}, { since: startAt });
      } catch {
        // The runtime is unreachable: the state layer keeps what it has, and the page shows what it knew.
      }
    }

    /** ONE session re-read: what a request that never answered falls back to. */
    async function recover(sessionId) {
      if (!sessionId) return;
      try {
        const answer = await api.get(`/api/sessions/${seg(sessionId)}`);
        if (answer?.session?.id) sessionState.upsert(answer.session);
      } catch {
        // Nothing else to do: the card is no longer loading, which was the part that mattered.
      }
      patchCard(sessionId);
      toast('the session did not answer', 'its state was read again from the runtime', 'warning');
    }

    /** The page is visible again: make sure nothing was missed while it was hidden. */
    function wake() {
      if (!sessionsPanel.isConnected && !groupsPanel.isConnected) return;
      if (typeof document !== 'undefined' && document.hidden === true) return;
      sessionStream.start();
      replenish();
    }

    /**
     * Drops every listener this render added.
     *
     * Called on the first change the panel sees after the router has replaced it — the moment at which
     * this page owns nothing any more. Without it, a navigation would leave a subscription (and the DOM
     * it points at) alive for the rest of the session.
     */
    let torn = false;
    function teardown() {
      if (torn) return;
      torn = true;
      unsubscribeState();
      unsubscribeFrames();
      unsubscribeConnection();
      if (wakeHandler) document.removeEventListener('visibilitychange', wakeHandler);
      wakeHandler = null;
      if (resizeHandler) window.removeEventListener('resize', resizeHandler);
      resizeHandler = null;
      // THE MANAGE OVERLAY BELONGS TO THIS PAGE: navigating away closes it (and drops its gallery observer and
      // tab listeners), so no screen outlives the page that opened it.
      state.manage?.close?.();
      state.manage = null;
      state.manageGroupId = null;
      for (const entry of state.groupOps.values()) {
        if (entry?.timer) clearTimeout(entry.timer);
      }
      state.groupOps.clear();
      sessionsGallery.destroy();
      groupsGallery.destroy();
      tabs.destroy();
    }


    // ---- the lifecycle actions -------------------------------------------------------------

    /** Opens THIS session's browser: the only action that touches the lifecycle. */
    async function startSession(session) {
      return runAction(session, 'start');
    }

    /** Closes it, keeping the session and everything it owns. */
    async function stopSession(session) {
      return runAction(session, 'stop');
    }

    /**
     * RESUMES ONE STEP THE MAIN SESSION'S WORKFLOW IS WAITING ON A PERSON FOR.
     *
     * The card shows the step as `Action required` and offers this one action, because nothing automatic may move it:
     * a CAPTCHA, a one-time code or an account challenge is the operator's to clear. The answer carries the group as
     * the server now sees it, so the card that offered the button is re-read from the SAME snapshot every other
     * update uses — and if the scheduling pass already handed the step out, that is visible at once.
     */
    async function resumeGroupStep(group, step) {
      const id = group?.id;
      const name = typeof step === 'string' ? step : '';
      if (!id || !name) return null;

      let answer = null;
      try {
        answer = await api.post(`/api/session-groups/${seg(id)}/steps/${seg(name)}/resume`, {});
      } catch (error) {
        toast(
          'the step was not resumed',
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '',
          'error'
        );
        return null;
      }

      if (answer?.ok !== true) {
        toast('the step was not resumed', answer?.message ?? 'the server refused it', 'warning');
        return answer ?? null;
      }

      if (answer.group) absorbGroup(answer.group);
      paintGroups();
      updateGroupCard(id);
      ok('step resumed', `${name} is back in the workflow; the main session will hand it out again`);
      return answer;
    }

    /**
     * ONE start or stop, driven by the lifecycle layer.
     *
     * THE ORDER IS THE POINT:
     *   1. `sessionState.begin` sets the pending action SYNCHRONOUSLY, before the request is sent, so the
     *      card shows "Starting…" immediately and a second click is refused by the state rather than by a
     *      race in the DOM;
     *   2. the request runs;
     *   3. the answer SETTLES that exact token: the authoritative snapshot is written, the loading state
     *      ends, and a refusal is reported without pretending the operation happened;
     *   4. a transport failure releases the token too, so the card cannot stay stuck.
     *
     * A late answer for an older token cannot clear a newer request: `settle` ignores a token that is no
     * longer current.
     */
    async function runAction(session, action) {
      const id = session?.id;
      if (!id) return null;

      const begun = sessionState.begin(id, action);
      // Already starting or stopping: the first click owns the lifecycle until it settles.
      if (!begun) return null;
      patchCard(id);
      noticeHost.replaceChildren();

      let result = null;
      try {
        // A STOP IS A CANCEL, and the server is told so explicitly: a start that is still in flight is ended
        // (`force`) instead of being refused as busy. Nothing else needs a body.
        const body = action === 'stop' ? { force: true } : {};
        result = await api.post(`/api/sessions/${seg(id)}/${action}`, body);
      } catch (error) {
        const message =
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '';
        sessionState.fail(id, begun.token, message);
        patchCard(id);
        toast(action === 'start' ? 'the session did not start' : 'the session was not stopped', message, 'error');
        return null;
      }

      const run = result?.result ?? {};
      const succeeded = result?.ok === true;
      const next = result?.session ?? null;

      sessionState.settle(id, begun.token, {
        ok: succeeded,
        session: next,
        message: run.message ?? result?.message ?? result?.error ?? ''
      });

      if (succeeded !== true) {
        /**
         * A START THAT A STOP CANCELLED IS NOT A FAILURE TO REPORT: the stop's own answer describes the
         * session, and a second "it did not start" toast would contradict the card that just said stopped.
         */
        const cancelled = run.cancelled === true || run.error === 'session_stopped';
        if (cancelled !== true) {
          // A start that never ran is reported with its own reason — including `browser_unavailable`, whose
          // message says the session was kept and can be started again.
          toast(
            action === 'start' ? 'the session did not start' : 'the session was not stopped',
            run.message ?? result?.message ?? result?.error ?? '',
            action === 'start' ? 'error' : 'warning'
          );
        }
        // A record the server no longer has leaves the collection.
        if (run.removed === true || result?.session === null) sessionState.remove(id);
      } else if (action === 'start' && next?.state !== OPEN) {
        toast('the stream did not open', next?.error?.message ?? run.message ?? '', 'warning');
      } else {
        ok(action === 'start' ? 'session started' : 'session stopped', session.label || id);
      }

      patchCard(id);
      return result;
    }

    /**
     * ONE PAYLOAD BUTTON (`actions / ui / trigger`).
     *
     * THE PAGE NEVER DECIDES WHAT AN ACTION DOES. It sends the id the payload registered and shows what the
     * server answered; the payload's own handler runs in the browser. The card's button owns its own
     * loading state (the shared `actionButton`), so a second action stays clickable while this one runs.
     *
     * THE ANSWER IS AUTHORITATIVE: it carries the session snapshot, which is what makes `disappear: 'on'`
     * remove the button without waiting for anything else. A refusal re-reads the session, so a button the
     * server no longer holds cannot stay on screen claiming it can be run.
     */
    async function runPayloadAction(session, action) {
      const id = session?.id;
      const actionId = action?.id;
      if (!id || !actionId) return null;

      let answer = null;
      try {
        answer = await api.post(`/api/sessions/${seg(id)}/actions`, { id: actionId });
      } catch (error) {
        const message = error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '';
        toast(`“${action.label ?? actionId}” did not run`, message, 'error');
        recover(id);
        return null;
      }

      if (answer?.session?.id) sessionState.upsert(answer.session);
      patchCard(id);

      if (answer?.ok !== true) {
        const reason = answer?.result?.message ?? answer?.result?.error ?? answer?.message ?? '';
        toast(`“${action.label ?? actionId}” did not run`, reason, 'warning');
        // A trigger that reached nothing leaves the registry and the card able to disagree; re-read it.
        if (answer?.result?.delivered !== true) recover(id);
      }

      return answer;
    }

    /**
     * THE PROXY ROW, COPIED — `host:port:user:pass`.
     *
     * THE CARD SHOWS AN ADDRESS, NEVER A CREDENTIAL. `session.proxy` carries a label, a scheme, a host and a
     * port, and no snapshot on this server carries more, so the row the operator wants to paste into another
     * tool is asked for AT THE CLICK, from the one route that answers it (`GET /api/sessions/:id/proxy`,
     * `no-store`), and goes straight to the clipboard. Nothing of it is stored in the page, kept in the
     * snapshot or written to a toast unless the clipboard itself refuses — in which case the row is shown so
     * it can still be selected by hand.
     */
    async function copyProxy(session) {
      const id = session?.id;
      if (!id) return null;

      let row = null;
      try {
        row = await api.get(`/api/sessions/${seg(id)}/proxy`);
      } catch (error) {
        toast(
          'the proxy was not copied',
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '',
          'error',
        );
        return null;
      }

      if (row?.ok !== true || !row.line) {
        toast(
          'no proxy to copy',
          row?.message ?? 'this session runs direct from this machine',
          'warning',
        );
        return row;
      }

      try {
        await navigator.clipboard.writeText(row.line);
        toast(
          'proxy copied',
          row.applied === false
            ? 'the recorded egress — the browser keeps the previous one until it restarts'
            : 'host:port:user:pass is on your clipboard',
          row.applied === false ? 'warning' : 'success',
        );
      } catch {
        // A clipboard the browser refuses is not a failed copy: show the row, it stays selectable.
        toast('proxy row', row.line, 'warning');
      }
      return row;
    }

    /**
     * THE PROXY THAT CREATED THE APPOINTMENT — the EXACT string, from the one route that answers it.
     *
     * The card shows the MASKED address the server put in the snapshot; the credential is only ever handed over here,
     * for the session the value belongs to (the member that actually booked), and the answer is `no-store`. Copying
     * is a convenience on the value, so a refusal is reported in words and never as a silent no-op.
     */
    async function copyAppointmentProxy(session) {
      const id = session?.id;
      if (!id) return null;

      let row = null;
      try {
        row = await api.get(`/api/sessions/${seg(id)}/appointment-proxy`);
      } catch (error) {
        toast(
          'the appointment proxy was not copied',
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '',
          'error',
        );
        return null;
      }

      if (row?.ok !== true || !row.proxy) {
        toast(
          'no appointment proxy to copy',
          row?.message ?? 'no confirmed booking has been reported for this session yet',
          'warning',
        );
        return row;
      }

      try {
        await navigator.clipboard.writeText(row.proxy);
        toast(
          'appointment proxy copied',
          'the exact proxy the payload used is on your clipboard',
          'success',
        );
      } catch {
        // A clipboard the browser refuses is not a failed copy: show the row, it stays selectable.
        toast('appointment proxy', row.proxy, 'warning');
      }
      return row;
    }

    /** The proxy pool's availability, as a hint (the SERVER is the authority; this never vetoes). */
    function availableProxies() {
      const reserved = new Set([
        ...(Array.isArray(state.owners) ? state.owners.map((entry) => entry.proxyId) : []),
        ...(Array.isArray(state.inUse) ? state.inUse : [])
      ]);
      return (Array.isArray(state.proxies) ? state.proxies : []).filter(
        (proxy) => proxy.enabled === true && !reserved.has(proxy.id)
      ).length;
    }

    /**
     * Adopts ONE parent snapshot (and its children) from an API answer.
     *
     * The answer is authoritative for the parent's identity, and each child snapshot goes through the SAME
     * state layer every other update uses — so a group-wide operation settles the cards exactly as the
     * stream would, and nothing is kept in a second copy.
     */
    function absorbGroup(group) {
      if (!group?.id) return;
      sessionState.applyEvent({ type: 'session.group', groupId: group.id, group });
      for (const child of Array.isArray(group.children) ? group.children : []) {
        if (child?.id) sessionState.upsert(child);
      }
    }

    /** What a parent-wide operation did, per child — a toast when all is well, a dialog when it is not. */
    function showGroupResult(operation, group, result) {
      const name = group?.label || group?.id || 'the group';
      const label =
        operation === 'start'
          ? 'Group started'
          : operation === 'stop'
            ? 'Group stopped'
            : operation === 'delete'
              ? 'Group deleted'
              : operation === 'open'
                ? 'Browser opened'
                : 'Session completed';

      if (!result) {
        toast(label, `${name}: the server did not report a result`, 'warning');
        return;
      }

      const results = Array.isArray(result.results) ? result.results : [];
      const failed = results.filter((entry) => entry.ok !== true);
      const done =
        operation === 'start'
          ? result.started
          : operation === 'stop'
            ? result.stopped
            : operation === 'delete'
              ? result.deleted
              : result.stopped;

      if (failed.length === 0) {
        ok(label.toLowerCase(), `${name}: ${Number(done) || 0} of ${results.length}`);
        return;
      }

      // A PARTIAL RESULT IS THE OPERATOR'S BUSINESS: one child that failed must be named, with its reason,
      // instead of disappearing behind a count. The shared status dialog carries the rows.
      openStatusDialog({
        title: label,
        desc: `${name}: ${Number(done) || 0} of ${results.length} done, ${failed.length} not.`,
        iconName: 'warning',
        rows: failed.map((entry) => [
          entry.sessionId ?? 'session',
          el('p', {
            class: 'session-message-full',
            text: entry.message || entry.error || 'the session did not answer'
          })
        ])
      });
    }

    /**
     * CLEARS EVERY PARENT'S PENDING STATE.
     *
     * A re-read (`init`) means the stream may have missed a result frame — a reconnect, a suspended tab — so the
     * pending flags are dropped and every card is repainted from the authoritative document. The server still
     * refuses a duplicate operation (`group_busy`), so this can never start two.
     */
    function settleAllGroupOperations() {
      for (const entry of state.groupOps.values()) {
        if (entry?.timer) clearTimeout(entry.timer);
      }
      state.groupOps.clear();
      if (state.groupBusy.size === 0) return;
      state.groupBusy.clear();
    }

    /** Ends the busy state of one parent's operation and reports what it did. */
    function settleGroupOperation(groupId, result, expected = null) {
      const key = String(groupId ?? '');
      const entry = key ? state.groupOps.get(key) : null;
      // A SUPERSEDED OPERATION DOES NOT SETTLE THE ONE THAT REPLACED IT. A Stop issued during a Start makes the
      // Start's own result stale, and its frame (or timer) must not clear the Stop's pending state.
      if (expected && entry && entry.operation !== expected) return;
      if (entry?.timer) clearTimeout(entry.timer);
      if (key) {
        state.groupOps.delete(key);
        state.groupBusy.delete(key);
      }
      updateGroupCard(key);
      if (result) showGroupResult(result.operation ?? 'start', sessionState.group(key), result);
    }

    /**
     * OPEN — SHOW THE COMPLETED CHILD'S BROWSER IN A WINDOW.
     *
     * THE CLICK NAMES THE PARENT AND NOTHING ELSE. Which child is shown is the SERVER's decision (its persisted
     * winner, or the earliest completed child when history left more than one), so this page cannot ask for a child
     * of another group — or for one that did not complete.
     *
     * IT WAITS, because "opened" must mean the window exists: the server closes the headless browser, relaunches the
     * same profile headful and only then answers. The card shows "Opening" for that time, a second click is refused
     * while it runs, and the result — or the structured refusal — is what the operator is told.
     */
    async function openCompletedChild(group) {
      const id = group?.id;
      if (!id) return null;
      // ONE Open per parent: the browser process must never be swapped twice at once.
      if (state.groupBusy.has(id)) return null;

      state.groupBusy.add(id);
      updateGroupCard(id);
      noticeHost.replaceChildren();

      let answer = null;
      try {
        answer = await api.post(`/api/session-groups/${seg(id)}/open`, {});
      } catch (error) {
        state.groupBusy.delete(id);
        updateGroupCard(id);
        toast(
          'the browser was not opened',
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '',
          'error'
        );
        return null;
      }

      state.groupBusy.delete(id);

      const result = answer?.result ?? null;
      if (answer?.ok !== true || result?.ok !== true) {
        updateGroupCard(id);
        // A REFUSAL IS THE ANSWER: no completed child, a browser that is not running, a group that is busy. Say which.
        toast(
          'the browser was not opened',
          result?.message ?? answer?.message ?? answer?.error ?? 'the local runtime refused',
          'warning'
        );
        return answer;
      }

      // THE CHILD'S SNAPSHOT CHANGED (a window is open now), so the state layer is told; the card and its parent's
      // numbers are patched from it, and the Manage view follows if it is the one on screen.
      absorbGroup(result.group ?? null);
      updateGroupCard(id);
      if (result.sessionId) patchCard(result.sessionId);

      ok(
        'browser opened',
        result.alreadyVisible === true
          ? `${result.label || result.sessionId} was already in a window`
          : `${result.label || result.sessionId}: the same profile, now in a window`
      );
      return answer;
    }

    /**
     * OPEN THE MEMBER SESSION THAT COMPLETED THE APPLICATION STEP.
     *
     * THE CLICK NAMES THE PARENT AND, WHEN THE CARD HAS ONE, THE MEMBER THE SERVER RECORDED AS THE SUCCESS. The page
     * never picks a session itself: the server resolves the reference from the successes it kept per account and
     * refuses a name that is not one of them, so "the successful session" can never be an arbitrary member.
     *
     * WHAT THE OPERATOR SEES. The Manage view opens ON that member (its category selected, its card marked), so the
     * session is displayed even when its browser is closed or the process no longer holds it. When the server could
     * also show that browser — a finished workflow whose Chrome is still up — it says so and the toast reports it.
     */
    async function openSuccessfulSession(group, member = null) {
      const id = group?.id;
      if (!id) return null;

      let answer = null;
      try {
        answer = await api.post(`/api/session-groups/${seg(id)}/successful-session/open`, {
          sessionId: member?.sessionId ?? null
        });
      } catch (error) {
        toast(
          'the successful session was not opened',
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '',
          'error'
        );
        return null;
      }

      const result = answer?.result ?? null;
      if (answer?.ok !== true || result?.ok !== true) {
        toast(
          'the successful session was not opened',
          result?.message ?? answer?.message ?? answer?.error ?? 'the local runtime refused',
          'warning'
        );
        return answer;
      }

      // THE GROUP (AND THE MEMBER'S NEW VISIBILITY) IS ADOPTED FROM THE SERVER'S ANSWER.
      if (answer.group) absorbGroup(answer.group);
      else if (result.group) absorbGroup(result.group);
      if (result.sessionId) patchCard(result.sessionId);

      // THE SESSION ITSELF IS DISPLAYED: the Manage view, on that member's own card.
      const current = sessionState.group(id) ?? group;
      openManage(current, result.sessionId);
      updateGroupCard(id);

      toast(
        'successful session',
        result.revealed === true
          ? `${result.label || result.sessionId}: the session that created the appointment, now in a window`
          : `${result.label || result.sessionId}: the session that created the appointment`,
        'success'
      );
      return answer;
    }


    /**
     * ONE PARENT-WIDE OPERATION — `start` or `stop`, never a rotation.
     *
     * THE SERVER DECIDES WHICH CHILDREN those are: the id names the parent and nothing else, so a click can never
     * reach a session of another group. The request answers IMMEDIATELY (the server issues every child's start or
     * stop concurrently and reports per child), so the card goes busy at once and clears when the operation's own
     * result frame arrives — with a bounded wait, so a missed frame can never leave a button spinning.
     */
    async function runGroupAction(group, action) {
      const id = group?.id;
      if (!id) return null;
      const path = GROUP_ACTIONS[action];
      if (!path) return null;
      // One operation per parent — EXCEPT A STOP, WHICH ALWAYS WINS. A Stop issued while a Start is still in
      // flight is ACCEPTED: the server cancels every child whose start has not finished (force) and stops the
      // rest, so the operator's "not now" is never ignored.
      const inFlight = state.groupOps.get(id)?.operation ?? null;
      const supersede = state.groupBusy.has(id) && action === 'stop' && inFlight === 'start';
      if (state.groupBusy.has(id) && !supersede) return null;

      // A superseded start loses its own bound: its timer must not settle the Stop that replaced it.
      if (supersede) {
        const previous = state.groupOps.get(id);
        if (previous?.timer) clearTimeout(previous.timer);
        state.groupOps.delete(id);
      }

      state.groupBusy.add(id);
      updateGroupCard(id);
      noticeHost.replaceChildren();

      // The wait is bounded: the `group-result` frame normally ends it long before this.
      const timer = setTimeout(() => settleGroupOperation(id, null, action), GROUP_OPERATION_TIMEOUT_MS);
      state.groupOps.set(id, { operation: action, at: Date.now(), timer });

      let answer = null;
      try {
        answer = await api.post(`/api/session-groups/${seg(id)}/${path}`, {});
      } catch (error) {
        settleGroupOperation(id, null, action);
        toast(
          action === 'start' ? 'the group was not started' : 'the group was not stopped',
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '',
          'error'
        );
        return null;
      }

      // A REFUSAL (busy, completed, unknown) is final and lands now; an ACCEPTED operation settles from its frame.
      if (answer?.ok !== true) {
        settleGroupOperation(id, null, action);
        toast(
          action === 'start' ? 'the group was not started' : 'the group was not stopped',
          answer?.message ?? answer?.error ?? '',
          'warning'
        );
        return null;
      }

      absorbGroup(answer.group ?? null);
      updateGroupCard(id);
      return answer;
    }

    /**
     * DELETES the parent and every child — stop first, then remove, and only then the parent.
     *
     * The confirmation says exactly what disappears; the server does the ordering (see `deleteGroup`) and reports
     * a partial failure instead of pretending. The card goes with the `session.group` frame that follows.
     */
    async function deleteGroup(group) {
      const id = group?.id;
      if (!id) return null;
      const children = childrenOf(group);
      const confirmed = await confirmDelete({
        title: 'Delete session group',
        what: `the group ${group.label || id} and its ${children.length} session${children.length === 1 ? '' : 's'}`,
        detail:
          'Running sessions are stopped first, then each session is deleted with the Chrome profile it owns, so ' +
          'their cookies are gone. The local profile, its values and its Gmail stay.',
        confirmLabel: 'Delete group'
      });
      if (!confirmed) return null;
      if (state.groupBusy.has(id)) return null;

      state.groupBusy.add(id);
      updateGroupCard(id);

      let answer = null;
      try {
        answer = await api.del(`/api/session-groups/${seg(id)}`);
      } catch (error) {
        state.groupBusy.delete(id);
        updateGroupCard(id);
        toast(
          'the group was not deleted',
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '',
          'error'
        );
        return null;
      }

      state.groupBusy.delete(id);

      if (answer?.ok !== true) {
        // The parent is still there (children could not all be removed): say so, and keep the card.
        updateGroupCard(id);
        toast('the group was not deleted', answer?.message ?? answer?.error ?? '', 'error');
        if (answer?.result) showGroupResult('delete', group, answer.result);
        return answer;
      }

      // The children are gone and so is the parent: the state layer drops every record it was told about.
      for (const child of children) sessionState.remove(child.id);
      sessionState.removeGroup(id);
      ok('group deleted', `${group.label || id}: ${Number(answer.result?.deleted) || children.length} sessions`);
      return answer;
    }

    /**
     * OPENS the full-screen manager for one parent — the children, by the state their run reached.
     *
     * ONE overlay at a time: opening a second closes the first (the modal root holds one). Closing it drops its
     * gallery observer and its tab listeners, so nothing is left listening to a screen that is gone; reopening
     * reads the CURRENT authoritative state, never a cached list.
     */
    function openManage(group, focusSessionId = null) {
      const id = group?.id;
      if (!id) return null;
      if (state.manage?.isOpen?.() === true) state.manage.close();

      const current = sessionState.group(id) ?? group;
      state.manageGroupId = id;
      state.manage = openSessionManage({
        group: current,
        sessions: childrenOf(current),
        cardOf,
        /**
         * THE MEMBER THE ACTION NAMED IS THE ONE ON SCREEN. `focusSessionId` selects the category that member belongs
         * to and marks its card, so opening the successful session displays THAT session — never whichever card
         * happened to be first in the gallery.
         */
        focusSessionId
      });
      return state.manage;
    }

    /**
     * ONE CHILD COMPLETED ITS WHOLE WORKFLOW: show that child's profile.
     *
     * THE PROFILE WINDOW IS THE EXISTING ONE. The Profiles page already owns the view of a profile and its declared
     * values, so this selects that profile in the shared store, asks for its Variables tab and navigates there — no
     * second viewer, and nothing invented from an event.
     *
     * It happens ONCE per winner: the id is remembered here, so a re-delivered frame (a reconnect) or a group a
     * reloaded page already knows about never opens the window again.
     */
    function announceWinner(winnerSessionId) {
      const winner = winnerSessionId ? sessionState.get(String(winnerSessionId)) : null;
      if (!winner) return false;

      const key = `${winner.groupId ?? 'standalone'}:${winner.id}`;
      if (state.won.has(key)) return false;
      state.won.add(key);

      const profileId = winner.localProfileId ?? null;
      if (!profileId) {
        ok('session completed', `${winner.label || winner.id} finished the workflow`);
        return false;
      }

      ok('session completed', `${winner.label || winner.id} finished — opening its profile`);
      store.requestProfileView(profileId, 'variables');
      navigate('/profiles');
      return true;
    }

    async function deleteSession(session) {
      const confirmed = await confirmDelete({
        title: 'Delete session',
        what: `the session ${session.label || session.id}`,
        detail:
          'Its browser is closed and the Chrome profile it owns is deleted, so its cookies are gone. ' +
          'The local profile, its values and its Gmail stay.'
      });
      if (!confirmed) return;

      let result = null;
      try {
        result = await api.del(`/api/sessions/${seg(session.id)}`);
      } catch (error) {
        toast(
          'the session was not deleted',
          error?.name === 'NetworkError' ? 'the local runtime did not answer' : error?.message ?? '',
          'error'
        );
        return;
      }
      if (result?.ok !== true) {
        toast('the session was not deleted', result?.message ?? result?.error ?? '', 'error');
        return;
      }
      // The state layer is the one writer: dropping the record removes the card and the entry together.
      sessionState.remove(session.id);
      ok('session deleted', session.label || session.id);
    }

    /**
     * CHANGES the proxy a session goes out through.
     *
     * THE PROXY IS AN EGRESS, NOT A SWITCH: the local server applies it as a LAUNCH option, so a running
     * browser cannot change it under the payload. The dialog says that before the operator commits, and the
     * server answers `appliesTo: 'restart'` when it is true — this page then offers the restart it names
     * instead of pretending the change already took effect.
     */
    async function openProxyChange(session) {
      const open = session.state === OPEN;
      const select = createProxySelect({
        proxies: state.proxies,
        value: session.proxyId ?? "",
        owners: state.owners,
        inUse: state.inUse,
        heldBy: session.localProfileId ?? "root",
        label: "Proxy",
        description: open
          ? "a running browser restarts to change egress: Stop then Start afterwards"
          : "applied the next time this session starts",
      });
      select.root.querySelector(".dd-label")?.remove();

      const note = el("p", {
        class: "field-hint",
        text: open
          ? "This session's browser is OPEN. The new proxy is recorded now; the browser keeps the old egress until it is restarted."
          : "Leave it on “No proxy” to run direct from this machine.",
      });

      const current = el(
        "p",
        { class: "field-hint" },
        "Current: ",
        session.proxy
          ? `${session.proxy.label || `${session.proxy.host}:${session.proxy.port}`}`
          : "no proxy",
      );

      await formModal({
        title: "Session proxy",
        desc: "Which egress this session's browser uses.",
        submitLabel: "Save",
        fields: [current, { control: select.root }, note],
        validate: () =>
          select.value === (session.proxyId ?? "") ? "The proxy has not changed." : null,
        run: async () => {
          const next = select.value ? select.value : null;
          let answer = null;
          try {
            answer = await api.patch(`/api/sessions/${seg(session.id)}`, {
              proxyId: next,
            });
          } catch (error) {
            // The route answers 409 for a proxy another profile holds; that message is the one to show.
            throw new Error(error?.message || "The proxy could not be changed.");
          }
          if (answer?.ok !== true) {
            throw new Error(answer?.message ?? "The proxy could not be changed.");
          }

          if (answer.session?.id) sessionState.upsert(answer.session);
          // The pool's reservations moved with this change: the hints in the next dialog must not be stale.
          await refreshProxyPool();
          if (answer.appliesTo === "restart") {
            toast(
              "proxy recorded",
              "the browser is running on the old egress — restart the session to apply it",
              "warning",
            );
          } else {
            ok("proxy saved", next ? "applied at the next start" : "the session runs direct");
          }
        },
      });
    }

    // ---- the create dialog ------------------------------------------------------------------

    /**
     * CREATES a batch of sessions for a profile — one, or several under one parent container.
     *
     * THE OPERATOR DECIDES THREE THINGS and nothing else: which profile, how many sessions, and whether each
     * of them gets a proxy. There is NO proxy picker: which proxy a child runs through is the SERVER'S
     * decision, taken atomically from the pool at the moment of creation, so two children can never be given
     * the same egress and an operator never has to reason about availability.
     *
     * `count: 1` creates exactly the standalone session every earlier build created. A larger count produces
     * ONE parent container with that many children, each with its own persistent Chrome profile — and the
     * server either creates all of them or none (`createFromProfile`), which is what its structured refusal
     * reports.
     */
    async function openCreate() {
      const label = input({ placeholder: "what this session is for (optional)" });

      // The profile picker and its hint. The HOLDER comes first because `createDropdown` reads `onChange`
      // while it builds — a `const` declared after it would be a temporal-dead-zone error.
      let profilePicker = null;
      const profileHint = el("p", {
        class: "field-hint",
        text: state.profiles.length
          ? "the sessions read this profile's values and mailbox, each in its own Chrome profile"
          : "no profile yet \u2014 create one on the Profiles page first",
      });
      const describeProfile = () => {
        const chosen = state.profiles.find((entry) => entry.id === (profilePicker?.value ?? ""));
        profileHint.textContent = chosen
          ? `the sessions read ${chosen.label || chosen.id}'s values, each in its own Chrome profile`
          : state.profiles.length
            ? "the sessions read this profile's values and mailbox, each in its own Chrome profile"
            : "no profile yet \u2014 create one on the Profiles page first";
      };

      // ---- profile: REQUIRED. It decides whose variables and mailbox the payload reads.
      const profile = createDropdown({
        label: "Profile",
        options: state.profiles.map((entry) => ({
          value: entry.id,
          label: entry.label || entry.id,
          hint: entry.gmail || entry.id,
        })),
        value: "",
        placeholder: state.profiles.length ? "Select a profile\u2026" : "No profile yet",
        emptyLabel: "Create a profile first",
        onChange: describeProfile,
      });
      profilePicker = profile;
      // The modal's own `.field label` is the visible one; the dropdown keeps its label for aria.
      profile.root.querySelector(".dd-label")?.remove();

      // ---- HOW MANY SESSIONS. One by default, and NO upper bound: the operator's count is the request.
      const countInput = el("input", {
        class: "input",
        type: "number",
        min: "1",
        step: "1",
        value: String(DEFAULT_COUNT),
        autocomplete: "off",
      });
      /** The typed count, or NaN — the SAME shape the server validates. */
      const countValue = () => {
        const wanted = Number(countInput.value);
        return Number.isSafeInteger(wanted) ? wanted : NaN;
      };

      // ---- VISIBILITY: headless (the background browser a batch runs as) or headed (a window to watch).
      const visibility = createChoice({
        options: VISIBILITY_OPTIONS.map((option) => ({ ...option })),
        value:
          VISIBILITY_OPTIONS.find((option) => option.value === DEFAULT_VISIBILITY)?.value ??
          VISIBILITY.HEADLESS,
      });

      // ---- PROXY: one per session (the default), or none. WHICH proxy is never the operator's choice.
      const proxyChoice = createChoice({
        options: [
          { value: "no", label: "No proxy", hint: "every session runs direct from this machine" },
          {
            value: "yes",
            label: "Include proxy",
            hint: "the server reserves ONE distinct proxy for each session",
          },
        ],
        value: DEFAULT_INCLUDE_PROXY ? "yes" : "no",
        onChange: () => renderAvailability(),
      });

      // ---- AVAILABILITY FEEDBACK. A HINT, never a veto: the server decides, and this says what it is about
      // to be asked. Recomputed whenever the count or the proxy choice changes.
      const availabilityHint = el("p", { class: "field-hint", text: "" });
      function renderAvailability() {
        if (proxyChoice.value !== "yes") {
          availabilityHint.textContent = "no proxy is reserved; the sessions connect directly";
          availabilityHint.className = "field-hint";
          return;
        }
        const asked = Number.isInteger(countValue()) ? Math.max(1, countValue()) : 1;
        const available = availableProxies();
        availabilityHint.className = available < asked ? "field-hint is-warning" : "field-hint";
        availabilityHint.textContent =
          `${asked} session${asked === 1 ? "" : "s"} will each reserve its own proxy \u2014 ` +
          `${available} unique prox${available === 1 ? "y is" : "ies are"} available now.` +
          (available < asked ? " The server will refuse this creation until enough are free." : "");
      }
      countInput.addEventListener("input", renderAvailability);
      renderAvailability();

      await formModal({
        title: "Create Session",
        desc: "One session \u2014 or a parent container holding several, each with its own Chrome profile.",
        submitLabel: "Create",
        cancelLabel: "Cancel",
        fields: [
          {
            label: "Label",
            control: label,
            hint: "shown on every card; the session id is used when empty",
          },
          { label: "Profile", control: profile.root, hint: "" },
          profileHint,
          {
            label: "Sessions",
            control: countInput,
            hint: "1 or more; more than one creates a parent container with that many children",
          },
          {
            label: "Browser visibility",
            control: visibility.root,
            hint: "Headed opens a Chrome window you can watch; Headless runs it in the background",
          },
          {
            label: "Proxy",
            control: proxyChoice.root,
            hint: "the server hands out one unique proxy per session; nothing is chosen here",
          },
          availabilityHint,
        ],
        validate: () => {
          if (!profile.value) return "Select a profile.";
          const wanted = countValue();
          // A COUNT IS A WHOLE NUMBER OF ONE OR MORE, and that is the ONLY rule: there is no ceiling to explain.
          if (!Number.isSafeInteger(wanted) || wanted < 1) {
            return "Enter a whole number of 1 or more.";
          }
          return null;
        },
        run: async () => {
          // THE SERVER DECIDES EVERYTHING ELSE: the ids, the parent, the proxies, the mode. The dialog sends
          // the operator's three choices and reports the answer — including a structured refusal, whose own
          // numbers (requested / available) are what the operator needs to act on.
          const body = {
            label: label.value.trim(),
            localProfileId: profile.value,
            mode: visibility.value,
            count: countValue(),
            includeProxy: proxyChoice.value === "yes",
          };

          const created = await api.post("/api/sessions/from-profile", body);

          if (created.ok !== true) {
            const numbers =
              created.error === "insufficient_proxies"
                ? ` (requested ${created.requested ?? body.count}, available ${created.available ?? 0})`
                : "";
            throw new Error(
              `${created.message ?? created.error ?? "The session could not be created."}${numbers}`,
            );
          }

          // THE PARENT (when there is one) and EVERY child, through the ONE state layer: the same records the
          // `session.created` frames carry, so the group card and its child cards appear immediately.
          absorbGroup(created.group ?? null);
          for (const session of created.created ?? []) sessionState.upsert(session, { force: true });
          paint();

          const count = Number(created.count) || (created.created ?? []).length;
          ok(
            created.group ? "session group created" : "session created",
            created.group
              ? `${count} session${count === 1 ? "" : "s"} in ${created.group.label || created.group.id}`
              : `${count} session${count === 1 ? "" : "s"}`,
          );

          // Sessions RESERVED proxies: the next dialog must see the pool as it now is.
          await refreshProxyPool();
        },
      });
    }

    return sessionsPanel.parentElement ?? sessionsPanel;
  }
};
