/**
 * THE SESSION GROUP CARD — ONE PARENT container, drawn as a SESSION CARD.
 *
 * WHAT A PARENT IS. A management row over a batch of sessions created in one operation. It owns NO browser, NO
 * proxy and NO run: the children do, individually, exactly as a standalone session does.
 *
 * WHAT THE CARD SHOWS, and nothing else:
 *
 *   Sessions · Running · Idle · Stopped · Failed · Profile · Proxy   (seven facts)
 *   Start/Stop · Delete · Manage · Open                            (one toggle + three actions)
 *
 * THE DESIGN IS THE SESSION CARD'S. It is built with the same `cardShell`: the same header, the same BADGE
 * STRIP (a parent carries one state badge, derived from its children), the same label-over-value field list,
 * the same footer of shared buttons — and, since the group now has work of its own to report, the same
 * progress region: the SERVER's aggregate of every child's steps (`groupStatus().progress`), drawn by
 * `groupProgressRegion`. That is what makes a parent read as a sibling of the sessions under it instead of a
 * differently-shaped panel above them.
 *
 * The region is the SERVER's number, never a sum computed here: a child's step counts appear once, a step
 * that was already successful and was met again is `done` (not a second unit), and there is no percentage
 * until there is a denominator.
 *
 * There is no child list and NO PROXY ROTATION here: a rotation belongs to the payload of an individual
 * child (`actions / proxy / rotation`), and everything about a child — its card, its steps, its own
 * actions — lives in the full-screen **Manage** view.
 *
 * WHY THE COUNTS ARE DERIVED HERE. They are computed from the child snapshots the page already holds
 * (`groupCounts`), so a child's change moves exactly one number and the card never claims a state its children
 * contradict. `update(patch)` patches those numbers in place — it never rebuilds the card, so the DOM identity of the
 * card (and of its four buttons) survives every child update.
 */

import { badge, el, setBusy } from '../core/ui.js';
import { cardFields, cardShell, setCardProgress } from './card-shell.js';
import { actionButton } from './form.js';
import { groupProgressRegion, teamStepsRegion } from './progress.js';
import { accountLabel, fmtTime } from '../core/format.js';

/** The summary states a parent may report, with the word and the tone of each. */
export const GROUP_STATES = Object.freeze({
  running: { label: 'Running', tone: 'success' },
  partial: { label: 'Partly running', tone: 'warning' },
  attention: { label: 'Needs attention', tone: 'danger' },
  stopped: { label: 'Stopped', tone: 'disabled' },
  idle: { label: 'Idle', tone: 'idle' }
});

/** The one-line explanation of each summary, used as the badge's tooltip. */
const GROUP_STATE_TITLES = Object.freeze({
  running: 'every session of this group is running',
  partial: 'some sessions of this group are running, and some are not',
  attention: 'a session failed, or one already completed the workflow',
  stopped: 'every session of this group is stopped; their data is kept',
  idle: 'the sessions of this group exist and none is running'
});

/** The lifecycle vocabulary the children use, mirrored (never invented here). */
const OPEN = 'OPEN';
const STOP = 'STOP';
const IDLE = 'IDLE';

/**
 * THE PARENT'S FACTS, DERIVED FROM ITS CHILDREN.
 *
 * `failed` counts children carrying an error that are not running and did NOT complete: a session that failed
 * and was then started successfully is not "failed", and a workflow that finished successfully is never counted
 * as a failure because its browser was closed afterwards.
 *
 * @param {object[]} children
 * @returns {{ total: number, running: number, idle: number, stopped: number, failed: number, completed: number, state: string }}
 */
export function groupCounts(children = []) {
  const list = Array.isArray(children) ? children : [];
  const running = list.filter((child) => child?.state === OPEN).length;
  const stopped = list.filter((child) => child?.state === STOP).length;
  const idle = list.filter((child) => child?.state === IDLE).length;
  const completed = list.filter((child) => child?.completed === true).length;
  const failed = list.filter(
    (child) => child?.error && child?.state !== OPEN && child?.completed !== true
  ).length;

  const state =
    completed > 0
      ? 'attention'
      : list.length > 0 && running === list.length
        ? 'running'
        : running > 0
          ? 'partial'
          : failed > 0
            ? 'attention'
            : list.length > 0 && stopped === list.length
              ? 'stopped'
              : 'idle';

  return { total: list.length, running, idle, stopped, failed, completed, state };
}

/** One line of text an update replaces in place. */
const textNode = (className, value, title = null) =>
  el('span', { class: className, text: value === null || value === undefined ? '' : String(value), title });

/**
 * ONE parent card, with in-place updates.
 *
 * @param {object} options
 * @param {object} options.group - the parent snapshot (`id`, `label`, `mode`, `localProfileId`, `includeProxy`).
 * @param {object[]} [options.children] - its child session snapshots, for the derived counts.
 * @param {object} [options.handlers] - `{ start, stop, remove, manage, open }`, each called with the group.
 * @param {boolean} [options.busy] - true while a parent-wide operation is in flight.
 * @param {'start'|'stop'|'delete'|null} [options.operation] - WHICH operation is in flight, so a Stop can win a start.
 * @returns {HTMLElement} the card, with `update(patch)` attached.
 */
export function sessionGroupCard({ group = null, children = [], handlers = {}, busy = false, operation = null } = {}) {
  const view = { group, children: Array.isArray(children) ? children : [], handlers, busy, operation, canOpen: false };

  // ---- the identity --------------------------------------------------------
  const nameNode = textNode('session-name', view.group?.label || view.group?.id, view.group?.id ?? '');

  // ---- the state badge: the SAME strip a session card carries --------------
  // The word and the tone come from the DERIVED summary (`groupCounts`), never from a stored field: a parent
  // has no state of its own, and a badge that disagreed with its children would be a second truth.
  const stateNode = badge('Idle', { tone: 'idle' });
  stateNode.classList.add('session-state');

  // ---- the seven facts, each a node an update mutates in place -------------
  const valueNodes = {
    total: textNode('session-group-value'),
    running: textNode('session-group-value'),
    idle: textNode('session-group-value'),
    stopped: textNode('session-group-value'),
    failed: textNode('session-group-value'),
    profile: textNode('session-group-value'),
    proxy: textNode('session-group-value'),
    /**
     * THE PROXY THAT CREATED THE APPOINTMENT(S) — a CELL, not a line of text: the masked address, the Copy control
     * and the account it belongs to (see `renderAppointments`).
     */
    appointmentProxy: el('div', { class: 'session-group-value session-appointment-cell' })
  };


  // SEVEN FACTS, IN TWO COLUMNS. Each pair stays a label-over-value stack (the shared card contract), and the
  // two columns are what keeps a summary SHORT while it carries more facts than a session card does.
  const fieldsNode = cardFields(
    [
      ['Sessions', valueNodes.total],
      ['Running', valueNodes.running],
      ['Idle', valueNodes.idle],
      ['Stopped', valueNodes.stopped],
      ['Failed', valueNodes.failed],
      ['Profile', valueNodes.profile],
      ['Proxy', valueNodes.proxy],
      ['Appointment proxy', valueNodes.appointmentProxy]
    ],
    { columns: 2 }
  );

  // ---- the toggle, and the other three actions ------------------------------
  // EACH IS `managed`: the PENDING state is the parent's (it lasts until the server reports the operation's own
  // result), not the click's — a start of five browsers, or a browser process being replaced for Open, outlives the
  // request that asked for it.
  const START_TITLE = 'start every session in this group that is not already running';
  const STOP_TITLE = 'stop every session of this group — a start still coming up is cancelled; their data is kept';

  /** A child whose start is STILL IN FLIGHT — a launch a Stop must be able to cancel. */
  const childStarting = (child) => child?.transition === 'starting' && child?.state !== OPEN;
  /** Anything a Stop would act on: a child that is up, or one still coming up. */
  const canStop = () => view.children.some((child) => child?.state === OPEN || childStarting(child));
  /** A start is in flight for this parent: its own operation, or a child still coming up. */
  const isStarting = () => view.operation === 'start' || view.children.some(childStarting);
  /**
   * ONE TOGGLE — the SAME single action a session card carries, never two buttons.
   *
   * "Stop" while there is anything to stop OR a start is still coming up (that is the cancel); "Start" otherwise.
   * A parent's Stop is authoritative: the server cancels a child whose start is in flight (`force`) and only ever
   * names THIS parent's children, so a sibling parent is untouched.
   */
  const isStopAction = () => canStop() || isStarting();
  /** A STOP (or delete) already running is the only parent-wide operation that takes the toggle away. */
  const toggleLocked = () => view.busy === true && view.operation !== 'start';

  const toggle = actionButton(isStopAction() ? 'Stop' : 'Start', {
    size: 'sm',
    kind: isStopAction() ? 'danger' : 'primary',
    managed: true,
    title: isStopAction() ? STOP_TITLE : START_TITLE,
    run: async () => (isStopAction() ? view.handlers.stop?.(view.group) : view.handlers.start?.(view.group))
  });
  const remove = actionButton('Delete', {
    size: 'sm',
    kind: 'ghost',
    managed: true,
    title: 'stop and delete every session in this group, with its Chrome profile',
    run: async () => view.handlers.remove?.(view.group)
  });
  const manage = actionButton('Manage', {
    size: 'sm',
    kind: 'secondary',
    managed: true,
    title: 'open the sessions of this group, by status',
    run: async () => view.handlers.manage?.(view.group)
  });
  /**
   * OPEN — show the completed child's browser in a window.
   *
   * WHICH child is not this card's decision: the server resolves the group's successful completion (its persisted
   * winner, or the earliest completed child when history left more than one) and opens THAT browser. The button is
   * therefore only enabled when this card can see a completed child; the server refuses by name if it disagrees.
   */
  const open = actionButton('Open', {
    size: 'sm',
    kind: 'secondary',
    managed: true,
    title: 'show the completed session’s browser in a window',
    run: async () => view.handlers.open?.(view.group)
  });

  const card = cardShell({
    class: 'session-group',
    attrs: { 'data-group': view.group?.id ?? '', role: 'listitem' },
    header: { start: nameNode },
    // THE BADGE STRIP IS THE SESSION CARD'S: one badge, the parent's derived state.
    badges: [stateNode],
    body: fieldsNode,
    /**
     * THE GROUP'S OWN PROGRESS — the server's aggregate of every child's steps, in the same region a session
     * card uses. It is a NODE here (not a value): `render()` replaces it whenever the aggregate moved, and
     * `cardShell` puts it where the session card puts its own, so the two cards line up.
     */
    progress: groupProgressRegion(view.group?.progress ?? null),
    // THE FOUR ACTIONS, right-aligned. Read left to right they are Delete · Manage · Open · Start/Stop; the array is
    // in DOM order, which is what a surface (and a test) can rely on.
    footer: { class: 'session-actions session-group-actions', end: [remove, manage, open, toggle] }
  });

  /** The fingerprint of the LAST aggregate this card drew, so an unchanged one is never re-rendered. */
  let progressStamp = null;

  /** The counts, the classes the card owns, and the proxy line — patched, never rebuilt. */
  function render() {
    const summary = groupCounts(view.children);

    valueNodes.total.textContent = String(summary.total);
    valueNodes.running.textContent = String(summary.running);
    valueNodes.idle.textContent = String(summary.idle);
    valueNodes.stopped.textContent = String(summary.stopped);
    valueNodes.failed.textContent = String(summary.failed);

    valueNodes.profile.textContent = view.group?.localProfileId ?? 'installation root';

    // WHETHER PROXIES WERE INCLUDED, plus how many egresses the group has spent — only when the server says so:
    // a count is never invented for an answer that does not carry one.
    const used = Array.isArray(view.group?.proxies?.used) ? view.group.proxies.used.length : null;
    if (view.group?.includeProxy === true) {
      valueNodes.proxy.textContent = used === null ? 'one per session' : `one per session \u00b7 ${used} used`;
      valueNodes.proxy.title = used === null ? '' : `${used} unique proxies spent by this group`;
    } else {
      valueNodes.proxy.textContent = 'none (runs direct)';
      valueNodes.proxy.title = '';
    }
    valueNodes.failed.title = summary.completed > 0 ? `${summary.completed} completed` : '';

    /**
     * THE PROXY THAT HOLDS THE ACTIVE APPOINTMENT — the SERVER's per-account aggregate, with the children as a
     * fallback.
     *
     * An appointment belongs to the egress that created it, and the payload keeps that appointment across rotations
     * and says which proxy holds it. The authoritative answer is the main session's own `appointments`
     * (`groupStatus().appointments`, computed by the server from every child record it holds — including the stored
     * rows of children this page never received a snapshot for), so a group whose appointment predates the page, or
     * whose child is no longer loaded, still answers.
     *
     * IT IS PER ACCOUNT. The headline entry is chosen by the SERVER (`appointments.current`: a running member, then
     * the group's own profile, then the most recent), so a member that merely reported more recently can never
     * displace another account's record. `not reported` is therefore printed only when NOTHING knows: no success and
     * no attempt in the aggregate, and no legacy carrier on any child.
     */
    renderAppointments();

    for (const name of Object.keys(GROUP_STATES)) card.classList.toggle(`is-${name}`, name === summary.state);

    card.classList.toggle('has-winner', Boolean(view.group?.winner));

    // THE BADGE SAYS THE SAME THING THE CARD'S OWN CLASS DOES — one state, two readers (the eye and the tooltip).
    const spec = GROUP_STATES[summary.state] ?? GROUP_STATES.idle;
    stateNode.textContent = spec.label;
    stateNode.className = `badge badge-${spec.tone} session-state`;
    stateNode.title = GROUP_STATE_TITLES[summary.state] ?? '';

    /**
     * OPEN IS ONLY OFFERED WHEN THERE IS SOMETHING TO SHOW.
     *
     * A completed child is the ONLY qualification (the server applies the same rule, and it has the last word): the
     * group's persisted winner, or any child whose own outcome says it completed. A card that offered Open with no
     * completed child would be promising a window that cannot exist.
     */
    view.canOpen = Boolean(view.group?.winner) || summary.completed > 0;
    open.title =
      view.canOpen === true
        ? 'show the completed session’s browser in a window'
        : 'no session of this group has completed its workflow successfully yet';

    // The one toggle follows its children: "Stop" while anything is up or coming up, "Start" otherwise.
    retuneToggle();

    /**
     * THE GROUP'S PROGRESS — replaced only when the SERVER's aggregate actually moved.
     *
     * `setCardProgress` swaps the region's content, so calling it for an identical aggregate would throw away
     * the bar's node (and with it the CSS width transition). The fingerprint is the aggregate's own numbers —
     * `status`, `current/total` and the bucket counts — plus the TEAM's own state words: a step that moved from
     * `Retrying` to `Runner` is a change a card must show, and it is not in the children's counts.
     */
    const aggregate = view.group?.progress ?? null;
    const team = view.group?.team ?? null;
    const stamp =
      aggregate && typeof aggregate === 'object'
        ? `${aggregate.status}|${aggregate.current}/${aggregate.total}|${JSON.stringify(aggregate.steps)}|` +
          `${aggregate.appointmentProxy ?? ''}|${teamStamp(team)}`
        : '';
    if (stamp !== progressStamp) {
      progressStamp = stamp;
      setCardProgress(card, progressStack(aggregate, team));
    }
  }

  /** The team's own presentation words, as one comparable string. */
  function teamStamp(team) {
    const steps = Array.isArray(team?.steps) ? team.steps : [];
    return `${team?.state ?? ''}|${team?.waiting ?? ''}|` +
      steps.map((step) => `${step.id}:${step.state}:${step.presentation?.key ?? ''}:${step.needs ?? ''}`).join(',');
  }

  /** The stamp of the LAST appointment cell this card drew, so an unchanged one is never re-rendered. */
  let appointmentStamp = null;

  /**
   * THE APPOINTMENT-PROXY CELL of the main session.
   *
   * WHAT IT SHOWS, and in which order of authority:
   *
   *   0. `group.success.current` — the SUCCESSFUL MEMBER SESSION the server kept for this main session (the exact
   *      member that completed the application step, its account, its egress and when it was confirmed). The same
   *      value as (1), plus the session reference the card opens;
   *   1. `group.appointments.current` — the SERVER's per-account answer (a running member's success, else the group's
   *      own profile, else the most recent): the masked proxy, its Copy control, when it was last used successfully
   *      and WHICH ACCOUNT it belongs to. This is the entry an operator copies and acts on.
   *   2. the other accounts' successes as one additional line, so a group working several profiles stays explicit
   *      about all of them — never merged into one value, and never borrowed across accounts.
   *   3. the legacy carriers (`progress.appointmentProxy`) of the group and its children, for a payload that reports
   *      only an id;
   *   4. `not reported` — in words, and only when nothing at all is known.
   *
   * The Copy control names the MEMBER session that holds the appointment, so the request is always about the account
   * the value belongs to (`GET /api/sessions/<member>/appointment-proxy`, exact and `no-store`).
   */
  function renderAppointments() {
    const appointments = view.group?.appointments ?? null;
    /**
     * THE SERVER'S SUCCESSFUL-SESSION REFERENCE comes FIRST.
     *
     * `appointments.current` is the entry the headline describes; `success.current` adds what the card must also
     * state and act on — WHICH member session completed the application step, its account and when it was last
     * confirmed, preserved on the parent so it survives the group's completion. `appointments.current` remains the
     * fallback for a payload whose report predates the reference.
     */
    const success = view.group?.success ?? null;
    const current = success?.current ?? appointments?.current ?? null;
    const byProfile = Array.isArray(appointments?.byProfile) ? appointments.byProfile : [];
    const holders = [
      ...new Set(
        [
          view.group?.progress?.appointmentProxy,
          ...view.children.map((child) => child?.progress?.appointmentProxy)
        ].filter((one) => typeof one === 'string' && one)
      )
    ];

    const others = current
      ? byProfile.filter(
          (entry) =>
            entry.hasSuccess === true &&
            (entry.proxyId || entry.proxy) &&
            !(entry.sessionId === current.sessionId && (entry.proxyId === current.proxyId || entry.proxy === current.proxy))
        )
      : [];

    const stamp = JSON.stringify({ current, holders, sessionId: success?.sessionId ?? null });
    if (stamp === appointmentStamp) return;
    appointmentStamp = stamp;

    const nodes = [];
    if (current) {
      const shown = current.proxy || current.proxyId || '';
      const copy =
        view.handlers.copyAppointmentProxy && current.sessionId
          ? el('button', {
              class: 'session-proxy-copy session-appointment-copy',
              type: 'button',
              text: 'Copy',
              title: 'copy the exact proxy that created this account’s appointment',
              onclick: () => view.handlers.copyAppointmentProxy?.({ id: current.sessionId }, current)
            })
          : '';
      nodes.push(
        el(
          'div',
          { class: 'session-appointment-line' },
          el('span', {
            class: 'session-appointment-proxy',
            text: shown,
            /**
             * IT NAMES ITS ACCOUNT. The tooltip is where the full identity lives when the line is short: who booked,
             * through which proxy id, and which appointment it produced.
             */
            title:
              `the appointment of ${accountLabel(current.account)} was created through ${current.proxyId || current.proxy}` +
              (current.appointment?.id ? ` (appointment ${current.appointment.id})` : '')
          }),
          copy
        )
      );
      const meta = [];
      if (current.usedAt) meta.push(`Last successful use: ${fmtTime(current.usedAt)}`);
      meta.push(`Account: ${accountLabel(current.account)}`);
      nodes.push(el('div', { class: 'session-appointment-meta', text: meta.join(' \u00b7 ') }));

      /**
       * THE MEMBER SESSION ITSELF — the reference the operator acts on.
       *
       * It is the session that COMPLETED THE APPLICATION STEP (the server's own record, keyed by account), not a
       * session chosen by the page. The button opens exactly that one; the server refuses anything else by name, so
       * a card can never open "some member" and call it the successful one.
       */
      const member = success?.current?.sessionId ? success.current : null;
      const memberId = member?.sessionId ?? current.sessionId ?? null;
      if (memberId) {
        const openMember =
          view.handlers.openSuccessfulSession
            ? el('button', {
                class: 'session-proxy-copy session-appointment-open',
                type: 'button',
                text: 'Open successful session',
                title: 'open the member session that completed the application step and created this appointment',
                onclick: () => view.handlers.openSuccessfulSession?.({ id: view.group?.id }, member ?? current)
              })
            : '';
        nodes.push(
          el(
            'div',
            { class: 'session-appointment-meta session-appointment-session' },
            el('span', {
              class: 'session-appointment-session-id',
              text: `Session: ${member?.label || memberId}`,
              title: memberId
            }),
            openMember
          )
        );
      }

      if (others.length > 0) {
        nodes.push(
          el('div', {
            class: 'session-appointment-meta',
            text: `+${others.length} other account${others.length === 1 ? '' : 's'}: ` +
              others.map((entry) => `${entry.proxy || entry.proxyId} (${accountLabel(entry.account)})`).join(' \u00b7 '),
            title: 'each account keeps its own appointment proxy; the value above belongs to the account named'
          })
        );
      }
    } else if (holders.length > 0) {
      // THE LEGACY CARRIER: an id the payload reported, with no account attached. Shown as what it is.
      nodes.push(el('span', { class: 'session-appointment-proxy', text: holders.join(' \u00b7 ') }));
    } else {
      const pending = byProfile.filter((entry) => entry.attempt).length;
      nodes.push(
        el('span', {
          class: 'session-appointment-none',
          text: pending > 0 ? 'no successful booking yet' : 'not reported',
          title:
            pending > 0
              ? 'an attempt was reported, and no appointment was confirmed through it'
              : 'no payload has reported the proxy that created an appointment'
        })
      );
    }

    valueNodes.appointmentProxy.replaceChildren(...nodes);
  }

  /**
   * THE CARD'S PROGRESS REGION — the server's aggregate, and BELOW it the shared workflow in the server's own words.
   *
   * The aggregate answers "how much is done"; the step pills answer "is it stuck, and on what". They are separate
   * nodes for a reason: the aggregate is the same region every session card draws, while the workflow row exists only
   * for a main session that declared a plan.
   */
  function progressStack(aggregate, team) {
    const summary = groupProgressRegion(aggregate);
    const steps = teamStepsRegion(team, {
      onResume: typeof view.handlers.resume === 'function'
        ? (step) => view.handlers.resume(view.group, step)
        : null
    });
    // ONE REGION, NOT A WRAPPER FOR NOTHING: a group that declared no plan draws exactly the aggregate, in the same
    // node the session cards use — the stack exists only where there is a second thing to stack.
    if (!steps) return summary;
    if (!summary) return el('div', { class: 'session-progress-stack' }, steps);
    return el('div', { class: 'session-progress-stack' }, summary, steps);
  }

  /** Disables what must not be clicked while a parent-wide operation runs, and shows what is running. */
  function applyDisabled() {
    const busy = view.busy === true;
    const op = view.operation;

    // THE STOP ALWAYS WINS. While a START is in flight the toggle stays ENABLED and still reads "Stop" — that
    // is the cancel — so it is NOT shown as busy; only a stop (or delete) puts a spinner on it.
    const spinner = busy && op !== 'start';
    setBusy(toggle, spinner, { label: op === 'stop' ? 'Stopping' : 'Working' });
    toggle.disabled = toggleLocked();

    for (const button of [remove, manage]) {
      setBusy(button, busy, { label: op === 'delete' ? 'Deleting' : 'Working' });
      button.disabled = busy;
    }
    setBusy(open, busy, { label: 'Opening' });
    // OPEN's enablement is decided LAST, because `setBusy(node, false)` re-enables a button: it has one more reason to
    // be unavailable than the others — there is no completed child whose browser could be shown.
    open.disabled = busy || view.canOpen !== true;
  }

  /** The toggle, relabelled for what it would do now — in place, so a child's change never rebuilds it. */
  function retuneToggle() {
    const stop = isStopAction();
    const label = stop ? 'Stop' : 'Start';
    const labelNode = toggle.querySelector('.btn-label');
    if (labelNode) labelNode.textContent = label;
    // `setBusy` restores the RESTING label from this, so it must follow the state.
    toggle.dataset.restLabel = label;
    toggle.classList.toggle('btn-danger', stop);
    toggle.classList.toggle('btn-primary', !stop);
    toggle.title = stop ? STOP_TITLE : START_TITLE;
  }

  render();
  applyDisabled();

  /**
   * Updates the card IN PLACE.
   *
   * @param {{ group?: object, children?: object[], busy?: boolean }} patch
   * @returns {HTMLElement} the same card
   */
  function update(patch = {}) {
    if (patch.group !== undefined && patch.group !== null) {
      view.group = patch.group;
      card.dataset.group = view.group?.id ?? '';
      nameNode.textContent = view.group?.label || view.group?.id || '';
      nameNode.title = view.group?.id ?? '';
    }
    if (patch.children !== undefined) view.children = Array.isArray(patch.children) ? patch.children : [];
    if (patch.busy !== undefined) view.busy = patch.busy === true;
    if (patch.operation !== undefined) view.operation = patch.operation ?? null;

    render();
    applyDisabled();
    return card;
  }

  card.update = update;
  return card;
}
