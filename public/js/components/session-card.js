/**
 * THE SESSION CARD — one session, as the operator reads it, and the ONE surface that can be updated IN
 * PLACE.
 *
 * WHAT A CARD IS: the session's name, the two facts that decide whether it can work (its lifecycle state
 * and whether ITS browser is up), what the browser will do (Chrome, headed or headless, its own
 * persistent profile), which profile's values it reads, the proxy it goes out through, the payload's
 * progress, and the actions it supports. Nothing else.
 *
 * WHY IT IS UPDATABLE. A session changes while its card is on screen: a progress frame, a state event, a
 * start that begins and then settles. Rebuilding the card for each of those would throw away its DOM —
 * the focused button, the bar's transition, the scroll position of a long step list — so `sessionCard`
 * returns a card with `update(patch)` attached, and an update touches ONLY what changed:
 *
 *   state badge · browser badge · each field's value · the error row · the transition line ·
 *   the progress region · the action row
 *
 * A STRUCTURAL change (the error row appearing, the transition line going away) re-renders that one
 * region; a VALUE change mutates the node it belongs to. The card itself, its actions and its progress
 * bar keep their identity throughout.
 *
 * WHAT IT NEVER DOES: fetch, start, stop, poll or cache. Every action it renders is a handler the page
 * hands over, already guarded by the page's lifecycle state, and every value comes from the snapshot it
 * was given.
 *
 * A TRANSITION AND A FAILURE ARE NOT STATES. `transition` ("starting", "stopping", "restarting") is shown
 * BESIDE the lifecycle badge with a spinner, and a failure is the body's `Message` row — so the persisted
 * state is never overwritten by an operational fact.
 */

import { el, button, setBusy } from "../core/ui.js";
import { cardShell, cardFields, setCardProgress } from "./card-shell.js";
import { actionButton } from "./form.js";
import { openStatusDialog } from "./status-dialog.js";
import { BrowserStatus } from "./browser-status.js";
import { patchSessionProgress, sessionProgress } from "./progress.js";
import { fmtTime, accountLabel } from "../core/format.js";


/** The three states, verbatim: the badge shows exactly what the backend reported. */
const IDLE = "IDLE";
const OPEN = "OPEN";
const STOP = "STOP";

/** One tone per state, so the badge is distinguishable without reading it. */
const TONES = { [IDLE]: "idle", [OPEN]: "success", [STOP]: "disabled" };

/** The words a transition shows, beside the lifecycle state. */
const TRANSITIONS = {
  starting: "Starting",
  stopping: "Stopping",
  restarting: "Restarting",
};

/** The one-line explanation of each lifecycle state, used as the badge's tooltip. */
const STATE_TITLES = {
  [OPEN]: "the browser is up and the payload is running in the page",
  [STOP]:
    "the browser is closed because the session was stopped; its data is kept",
  [IDLE]: "the session exists and its browser is not open",
};

/**
 * How long a failure message may be before the card clamps it and offers the whole one in the status
 * dialog. Two lines is what a 248px card holds, so the threshold sits inside that: anything the clamp can
 * cut is also a message the operator can open.
 */
export const MESSAGE_LIMIT = 60;

/** The lifecycle badge: the state the backend persisted, spelled out. */
export const stateBadge = (state) =>
  el("span", {
    class: `badge badge-${TONES[state] ?? "idle"} session-state`,
    text: state,
    title: STATE_TITLES[state] ?? STATE_TITLES[IDLE],
  });

/** The proxy, as a person reads it: its label and address, or an explicit "no proxy". */
export function proxyLine(session) {
  const proxy = session?.proxy ?? null;
  if (!proxy)
    return el("span", {
      class: "session-proxy is-none",
      text: "no proxy (runs direct)",
    });
  const address = `${proxy.host}:${proxy.port}`;
  const label = proxy.label ? proxy.label : address;
  return el(
    "span",
    { class: "session-proxy", title: `${proxy.scheme ?? "http"}://${address}` },
    el("span", { class: "session-proxy-label", text: label }),
    proxy.label
      ? el("span", { class: "session-proxy-host", text: ` ${address}` })
      : "",
  );
}

/** A transition in flight, UNDER the badges — never in place of the state. */
function transitionLine(transition) {
  if (!transition) return null;
  return el(
    "div",
    { class: "session-transition", role: "status" },
    el("span", { class: "spinner", "aria-hidden": "true" }),
    el("span", { text: `${TRANSITIONS[transition] ?? "Working"}\u2026` }),
  );
}

/** The whole message, in the shared status dialog: a title, its rows and its actions. */
function showMessage(text, code) {
  openStatusDialog({
    title: "Session message",
    desc: "What this session reported, in full.",
    iconName: "warning",
    rows: [
      ["Message", el("p", { class: "session-message-full", text })],
      [
        "Code",
        code
          ? el("span", { class: "session-error-code mono", text: code })
          : null,
      ],
    ],
    actions: [
      button("Copy", {
        size: "sm",
        title: "copy the message",
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(text);
          } catch {
            // The text stays selectable on the card; copying is a convenience, not the only way.
          }
        },
      }),
    ],
  });
}

/**
 * THE FAILURE AS THE BODY'S `Message` ROW — a labelled row, never bare text beside the fields.
 *
 * A sentence that does not fit is clamped to a few lines and offers the whole one in the shared status
 * dialog, so the card stays a card and the complete reason is still one click away. The code stays
 * beside it for diagnostics.
 */
export function errorRow(error) {
  if (!error || (!error.message && !error.code)) return null;

  const text = error.message ?? "the session hit an error";
  const code = typeof error.code === "string" && error.code ? error.code : null;
  const long = text.length > MESSAGE_LIMIT;

  const value = el(
    "div",
    {
      class: "session-message",
      "data-error-code": code ?? "",
      title: code ? `code: ${code}` : text,
    },
    el("span", {
      class: `session-message-text${long ? " is-clamped" : ""}`,
      text,
    }),
    code ? el("span", { class: "session-error-code mono", text: code }) : null,
    long
      ? button("Show", {
          size: "sm",
          kind: "ghost",
          title: "read the whole message",
          onclick: () => showMessage(text, code),
        })
      : "",
  );

  return ["Message", value];
}

/**
 * THE SUCCESSFUL APPOINTMENT PROXY of one session snapshot, or null.
 *
 * THE AUTHORITY IS `session.appointment` — the record the local server keeps, written only by a confirmed booking
 * and aggregated per account. `progress.appointmentProxy` is the LEGACY carrier of a payload that reports only an
 * id, and it is the fallback: a card that ignored it would print nothing for an appointment that plainly exists.
 */
export function appointmentOf(session) {
  const record = session?.appointment ?? null;
  if (record && typeof record === "object") {
    if (record.hasSuccess === true && (record.proxy || record.proxyId)) return record;
    if (record.attempt) return record;
  }
  const legacy = session?.progress?.appointmentProxy;
  if (typeof legacy === "string" && legacy) {
    return {
      hasSuccess: true,
      legacy: true,
      proxyId: legacy,
      proxy: legacy,
      usedAt: session?.progress?.at ?? null,
      updatedAt: null,
      account: null,
      result: "created",
      appointment: null,
      attempt: null,
    };
  }
  return null;
}

/**
 * ONE session card, with in-place updates.
 *
 * @param {object} options
 * @param {object} options.session - the snapshot from `GET /api/sessions` / the stream.
 * @param {(session: object) => string} [options.profileLabel] - how the page names a local profile.
 * @param {string|null} [options.transition] - the transition this session's action is running, or the snapshot's own.
 * @param {boolean} [options.busy] - disables the actions while a request is in flight.
 * @param {object} [options.handlers] - `{ start, stop, remove, changeProxy, copyProxy, action }`, each a
 *   function. `action(session, action)` is the payload's own button: the page sends its id back to the server.
 *   `copyProxy(session)` is the copy control beside the egress: the page fetches the row, the card never sees it.
 * @param {HTMLElement|null} [options.progress] - the payload's progress region; derived from `session.progress` when omitted.
 * @returns {HTMLElement} the card, with `update(patch)` attached.
 */
export function sessionCard({
  session = null,
  profileLabel = (entry) => entry?.localProfileId ?? "installation root",
  transition = null,
  busy = false,
  handlers = {},
  progress = null,
} = {}) {
  /** The live snapshot the card renders. `update` replaces it; the handlers always read it. */
  const view = {
    session,
    profileLabel,
    transition,
    busy,
    handlers,
    progress,
  };

  /**
   * THE BROWSER, AS THE CARD SEES IT — `open` (the runtime's context exists) or `running` (the process is
   * alive). Either one says "up".
   */
  const browserUp = () => {
    const browser = view.session?.browser ?? null;
    return browser !== null && (browser.open === true || browser.running === true);
  };
  /**
   * RUNNING IS OPEN **OR** A LIVE BROWSER.
   *
   * The persisted lifecycle is the authority for the RUN, but a browser that IS up cannot be presented as
   * idle: a stale state (a missed state frame, a reconcile) used to leave the card reading IDLE with a live
   * Chrome behind it — and offering Start, with no way to stop it.
   */
  const isOpen = () => view.session?.state === OPEN || browserUp();
  const pendingOf = () => view.transition ?? view.session?.transition ?? null;
  /**
   * A START THAT IS STILL IN FLIGHT IS CANCELLABLE.
   *
   * The toggle is a STOP while the browser is up AND while a launch is still coming up: "stop" is the one
   * instruction an operator may need at any moment, and a start that takes ten seconds must not leave them
   * with a disabled button. The server cancels that launch when the stop arrives (`force`).
   */
  const isStarting = () => pendingOf() === "starting";
  const isStopAction = () => isOpen() || isStarting();
  /** A stop that is already running (or a restart) is the only transition that makes the toggle unavailable. */
  const toggleLocked = () => pendingOf() !== null && pendingOf() !== "starting";
  /**
   * THE STOP ALWAYS WINS. A start in flight must leave the toggle ENABLED — that is the cancel — so a
   * page-level `busy` disables it only when no transition explains it.
   */
  const isDisabled = () => toggleLocked() || (view.busy === true && pendingOf() === null);
  /** Everything that is not the toggle stays unavailable for the WHOLE transition. */
  const isLocked = () => view.busy === true || pendingOf() !== null;

  // ---- the identity --------------------------------------------------------
  const nameNode = el("span", {
    class: "session-name",
    text: session?.label || session?.id,
    title: session?.id,
  });

  // ---- the badges ----------------------------------------------------------
  const stateNode = stateBadge(isOpen() ? OPEN : session?.state);
  const status = (s) => new BrowserStatus(s?.browser ?? null);
  let browserNode = status(session).badge();

  // ---- the body's values: NODES that an update mutates in place ----------
  let browserValue = status(session).summary();
  const profileValue = el("span", {
    class: "session-profile",
    text: profileLabel(session),
  });
  const proxyValue = el("span", { class: "session-proxy-cell" });
  const errorValue = el("div", { class: "session-error-cell" });
  /**
   * THE EGRESS THAT CREATED THE APPOINTMENT this session holds — `progress.appointmentProxy`, reported by the
   * payload when a booking succeeds (and re-reported after a repair).
   *
   * It is a DIFFERENT FACT from the Proxy above: that one is where the browser goes out NOW, and a rotation
   * changes it; this one is where the appointment was made, and the payload KEEPS that appointment across
   * rotations. Two different addresses on the two rows is therefore normal, not a contradiction.
   */
  const appointmentProxyValue = el("div", { class: "session-appointment-cell" });
  fillProxyCell();
  fillErrorCell();
  fillAppointmentProxyCell();

  /** Whether THIS snapshot has an appointment fact to show (a success, or at least an attempt). */
  function hasAppointmentProxy(session = view.session) {
    const record = appointmentOf(session);
    return Boolean(record);
  }

  /** The LEGACY carrier's own id, when the payload reported only that. */
  function legacyAppointmentProxy() {
    if (view.session?.progress?.appointmentProxy) return view.session.progress.appointmentProxy;
    return null;
  }

  // ---- the actions ---------------------------------------------------------
  const toggle = actionButton(isStopAction() ? "Stop" : "Start", {
    size: "sm",
    kind: isStopAction() ? "danger" : "primary",
    title: actionTitle(),
    /* THE CALLER OWNS THE PENDING STATE: the page's lifecycle layer decides when this button is busy,
       because a start can still be running after this click's request has answered. */
    managed: true,
    run: async () =>
      isStopAction()
        ? view.handlers.stop?.(view.session)
        : view.handlers.start?.(view.session),
  });
  const remove = actionButton("Delete", {
    size: "sm",
    kind: "ghost",
    title:
      "delete this session and the Chrome profile it owns; its profile row and Gmail stay",
    run: async () => view.handlers.remove?.(view.session),
  });
  // A RUNNING SESSION'S PROXY CANNOT CHANGE UNDER THE PAYLOAD: the control is still offered (so the
  // operator learns the rule), and the dialog it opens says the browser must be restarted.
  const proxyAction = view.handlers.changeProxy
    ? actionButton("Proxy", {
        size: "sm",
        kind: "ghost",
        title: "choose the proxy this session goes out through",
        run: async () => view.handlers.changeProxy?.(view.session),
      })
    : null;

  // ---- the payload's own buttons -------------------------------------------
  //
  // A payload may ask for buttons on ITS OWN card (`actions / ui / render`). They are NOT cPanel
  // operations: the server stored them for this session, the card only draws them, and a click goes back
  // to the payload's own handler. The nodes are reconciled BY ID, so an update that touches one action
  // leaves every other node (and its focus, its spinner) exactly where it was.
  const actionNodes = new Map();
  let actionsNode = null;

  /** ONE payload button. The id — not the label — is what it runs, so a rename never re-binds anything. */
  function payloadButton(id, label) {
    const node = actionButton(label, {
      size: "sm",
      kind: "ghost",
      busyLabel: label,
      title: `run “${label}” in this session’s payload`,
      run: async () => {
        const current =
          (view.session?.actions ?? []).find((entry) => entry.id === id) ?? { id };
        return view.handlers.action?.(view.session, current);
      },
    });
    node.dataset.action = id;
    node.classList.add("session-payload-action");
    node.dataset.restLabel = label;
    return node;
  }

  /**
   * Reconciles the payload's row with the snapshot's `actions`.
   *
   * WHAT IT NEVER DOES: rebuild the row (or any button that is still wanted), so a session update that
   * only changes a label cannot make the card blink, and a click in flight keeps its spinner. A button
   * the payload no longer lists — `disappear: 'on'` after a trigger, or a new document — is removed.
   */
  function renderActions() {
    const list = Array.isArray(view.session?.actions) ? view.session.actions : [];

    if (list.length === 0) {
      if (actionsNode) {
        actionsNode.remove();
        actionsNode = null;
      }
      actionNodes.clear();
      return;
    }

    if (!actionsNode) {
      actionsNode = el("div", {
        class: "session-payload-actions",
        role: "group",
        "aria-label": "payload actions",
      });
      bodyNode.append(actionsNode);
    }

    const wanted = new Set(list.map((entry) => entry.id));
    for (const [id, node] of [...actionNodes]) {
      if (wanted.has(id)) continue;
      node.remove();
      actionNodes.delete(id);
    }

    for (const entry of list) {
      let node = actionNodes.get(entry.id) ?? null;
      if (!node) {
        node = payloadButton(entry.id, entry.label);
        actionNodes.set(entry.id, node);
      }
      const labelNode = node.querySelector(".btn-label");
      if (labelNode && labelNode.textContent !== entry.label) labelNode.textContent = entry.label;
      // `setBusy` restores the RESTING label from this, so it has to follow the payload's own text.
      node.dataset.restLabel = entry.label;
      node.title = `run “${entry.label}” in this session’s payload`;
    }

    // The ORDER is the payload's. Nodes are moved only when the order really differs.
    const wantedOrder = list.map((entry) => entry.id).join("|");
    const currentOrder = [...actionsNode.children].map((node) => node.dataset.action).join("|");
    if (wantedOrder !== currentOrder) {
      for (const entry of list) actionsNode.append(actionNodes.get(entry.id));
    }

    for (const node of actionNodes.values()) {
      // A button that is running owns its own disabled state until its request settles.
      if (node.getAttribute("aria-busy") !== "true") node.disabled = isDisabled();
    }
  }

  // ---- the card ------------------------------------------------------------
  let fieldsNode = buildFields();
  let transitionNode = transitionLine(pendingOf());

  const card = cardShell({
    class: ["session-card", ...stateClasses()].join(" "),
    attrs: { "data-session": session?.id, role: "listitem" },
    header: { start: nameNode },
    badges: [stateNode, browserNode],
    body: [fieldsNode, transitionNode],
    progress: progress ?? sessionProgress(session?.progress ?? null),
    footer: { class: "session-actions", end: [proxyAction, toggle, remove] },
  });

  const bodyNode = card.querySelector(":scope > .card-shell-body");
  // THE PAYLOAD'S BUTTONS ARE PART OF THE BODY, drawn once and then reconciled in place.
  renderActions();

  // ---- rendering the parts ------------------------------------------------

  /** Every class ONE session state may put on the card. Nothing else is ever touched. */
  const STATE_CLASSES = Object.freeze([
    "is-idle",
    "is-open",
    "is-stop",
    "is-starting",
    "is-stopping",
    "is-restarting",
    "has-error",
  ]);

  /** The state classes this session earns RIGHT NOW — the page's own, never the shell's. */
  function stateClasses() {
    const state = String(view.session?.state ?? "").toLowerCase();
    const pending = pendingOf();
    return [
      state ? `is-${state}` : "",
      pending ? `is-${pending}` : "",
      view.session?.error ? "has-error" : "",
    ].filter(Boolean);
  }

  /**
   * Applies the state classes WITHOUT touching the rest of the card's class list.
   *
   * THE SHELL OWNS ITS OWN CLASSES (`card-shell`, and `is-divided` when a page asks for it). Assigning
   * `card.className` wholesale — which is what this used to do — silently DROPPED `card-shell` on the
   * first update, so the card lost its padding, gaps, surface and region layout: the design shell broke
   * the moment a session changed state. Toggling only the seven classes above keeps every class the shell
   * (or the page) put there.
   */
  function applyClasses() {
    const wanted = new Set(stateClasses());
    for (const name of STATE_CLASSES)
      card.classList.toggle(name, wanted.has(name));
  }

  /** The toggle's tooltip, which says what the NEXT click does. */
  function actionTitle() {
    if (isStarting())
      return "cancel this start and close the browser — the session and its data stay";
    return isOpen()
      ? "close its browser; the session and its browser data stay"
      : "launch its browser on the manifest's target and run the payload";
  }

  /**
   * THE PROXY CELL: the egress IN FORCE, the copy control, and — when a change is waiting — the egress the
   * operator asked for.
   *
   * `session.proxy` is the one the browser is really going out through (`src/session/session.js` decides
   * that), so a rotation that has not reached the relay never makes this line claim a new address.
   * `session.selectedProxy` is the one waiting to be applied; naming it here is what tells the operator which
   * change is pending instead of leaving them to guess.
   */
  function fillProxyCell() {
    const current = view.session;
    const copy =
      current?.proxy && view.handlers.copyProxy
        ? el("button", {
            class: "session-proxy-copy",
            type: "button",
            text: "Copy",
            title:
              "copy this session's proxy row — host:port:user:pass — for another tool",
            onclick: () => view.handlers.copyProxy?.(view.session),
          })
        : "";
    const pending = current?.selectedProxy ?? null;
    const pendingLabel = pending
      ? pending.label || `${pending.host}:${pending.port}`
      : "";
    proxyValue.replaceChildren(
      proxyLine(current),
      copy,
      pending
        ? el("span", {
            class: "session-proxy-note",
            text: `→ ${pendingLabel} (applies at the next start)`,
            title: `${pending.scheme ?? "http"}://${pending.host}:${pending.port} is selected but not applied yet`,
          })
        : "",
    );
  }

  /** The Message cell, or nothing when the session has no failure. */
  function fillErrorCell() {
    const row = errorRow(view.session?.error);
    errorValue.replaceChildren(...(row ? [row[1]] : []));
    return Boolean(row);
  }

  /**
   * THE APPOINTMENT-PROXY CELL — the egress the booking was made through, the account it belongs to, when it was
   * last used successfully, and the one control that hands over the EXACT string.
   *
   * THE VALUE IS A CONFIRMED ONE. `session.appointment` is written only by a report of a successful booking (the
   * local server owns the rules), so a rotation that has not booked anything, and an attempt that failed, never
   * become the value of this row — a failure is named as a failure, under the success it did not replace.
   *
   * THE EXACT PROXY IS NEVER IN THE SNAPSHOT. `record.proxy` is already masked by the server, and the Copy control
   * asks the one route that answers the credential (`GET /api/sessions/:id/appointment-proxy`), which is `no-store`
   * and about THIS session alone. A role that cannot copy still reads the address it needs.
   *
   * The row exists only when there is something to show — the same rule the Message row follows — because most of a
   * session's life has no appointment behind it yet, and an "Appointment proxy — not reported" row on every card is
   * noise.
   */
  function fillAppointmentProxyCell() {
    const record = appointmentOf(view.session);
    const nodes = [];

    if (record?.hasSuccess === true) {
      const shown = record.proxy || record.proxyId || "";
      const id = record.proxyId ?? legacyAppointmentProxy() ?? shown;
      const copy =
        view.handlers.copyAppointmentProxy && (record.proxyId || record.legacy)
          ? el("button", {
              class: "session-proxy-copy session-appointment-copy",
              type: "button",
              text: "Copy",
              title: "copy the exact proxy that created this appointment",
              onclick: () => view.handlers.copyAppointmentProxy?.(view.session),
            })
          : "";

      nodes.push(
        el(
          "div",
          { class: "session-appointment-line" },
          el("span", {
            class: "session-appointment-proxy",
            text: shown,
            title: `the appointment this session holds was created through ${id} — the payload keeps it when it rotates`,
          }),
          copy,
        ),
      );

      const meta = [];
      if (record.usedAt) meta.push(`Last successful use: ${fmtTime(record.usedAt)}`);
      meta.push(`Account: ${accountLabel(record.account)}`);
      nodes.push(el("div", { class: "session-appointment-meta", text: meta.join(" \u00b7 ") }));

      if (record.appointment?.id) {
        const date = record.appointment.date ? ` \u00b7 ${record.appointment.date}` : "";
        const number = record.appointment.number ? ` \u00b7 ${record.appointment.number}` : "";
        nodes.push(
          el("div", {
            class: "session-appointment-meta",
            text: `Appointment: ${record.appointment.id}${date}${number}`,
          }),
        );
      }
    } else {
      nodes.push(el("span", { class: "session-appointment-none", text: "no successful booking reported yet" }));
    }

    /** A FAILED (or pending) attempt is NAMED, under the success it did not replace — never as the success. */
    const attempt = record?.attempt ?? null;
    if (attempt && attempt.result !== "created" && attempt.result !== "existing") {
      const what = attempt.proxy || attempt.proxyId || "a proxy";
      const why = attempt.reason ? `: ${attempt.reason}` : "";
      nodes.push(
        el("div", {
          class: `session-appointment-attempt is-${attempt.result}`,
          text: `Last attempt through ${what} ${attempt.result === "failed" ? "failed" : "is pending"}${why}`,
          title: attempt.at ? `reported at ${attempt.at}` : "",
        }),
      );
    }

    appointmentProxyValue.replaceChildren(...nodes);
    return Boolean(record);
  }

  /** The body's field list. The Message row exists ONLY when there is a message to show. */
  function buildFields() {
    const entries = [
      ["Browser", browserValue],
      ["Profile", profileValue],
      ["Proxy", proxyValue],
    ];
    // THE APPOINTMENT'S OWN EGRESS: shown the moment a payload reports it, and never invented otherwise.
    if (hasAppointmentProxy()) {
      entries.push(["Appointment proxy", appointmentProxyValue]);
    }

    if (view.session?.error) entries.push(["Message", errorValue]);
    return cardFields(entries);
  }

  /** Disables what must not be clicked while this session is starting/stopping. */
  function applyDisabled() {
    const pending = pendingOf();

    /**
     * THE TOGGLE IS A STOP THAT IS ALWAYS THERE.
     *
     * While a start is in flight it stays ENABLED (and reads "Stop"): that is the cancel. Only a stop of its
     * own — or a restart — takes the button away, and only `busy` (a request this page is waiting on) disables
     * it outright.
     */
    const spinner = pending !== null && pending !== "starting";
    setBusy(toggle, spinner, { label: TRANSITIONS[pending] ?? "" });
    toggle.disabled = isDisabled();
    retuneToggle();

    // EVERYTHING ELSE follows the whole transition: deleting a session, changing its proxy or triggering a
    // payload button while it is starting or stopping is what the operator must not do.
    const locked = isLocked();
    remove.disabled = locked;
    if (proxyAction) proxyAction.disabled = locked;
    // The payload's buttons follow the same rule: a session that is starting or stopping cannot be
    // triggered, and a button already running its own request keeps that state until it answers.
    for (const node of actionNodes.values()) {
      if (node.getAttribute("aria-busy") !== "true") node.disabled = locked;
    }
  }

  applyDisabled();

  /**
   * Updates the card IN PLACE — the whole reason this component is not a plain builder.
   *
   * Each patch member is optional; a member whose value did not change is not touched at all. That keeps
   * the focused action, the progress bar's transition and the step list's identity across a stream of
   * events.
   *
   * @param {{ session?: object, transition?: string|null, busy?: boolean, progress?: object|HTMLElement|null }} patch
   * @returns {HTMLElement} the same card
   */
  function update(patch = {}) {
    const nextSession =
      patch.session === undefined ? view.session : patch.session;
    const nextTransition =
      patch.transition === undefined ? view.transition : patch.transition;
    const nextBusy = patch.busy === undefined ? view.busy : patch.busy;

    const before = view.session;
    const stateChanged = String(before?.state) !== String(nextSession?.state);
    const browserChanged = !same(before?.browser, nextSession?.browser);
    const profileChanged =
      before?.localProfileId !== nextSession?.localProfileId;
    const proxyChanged =
      !same(before?.proxy, nextSession?.proxy) ||
      !same(before?.selectedProxy, nextSession?.selectedProxy) ||
      before?.proxyId !== nextSession?.proxyId ||
      before?.appliedProxyId !== nextSession?.appliedProxyId;
    const errorChanged = !same(before?.error, nextSession?.error);
    /**
     * A BOOKING'S EGRESS IS NEWS ONLY ONCE. The record is replaced on every report that touches it (an attempt, a
     * corroboration), so the comparison is on the VALUE — otherwise every step of the run would rebuild the field
     * list for nothing. The LEGACY carrier is compared too: a payload that reports only an id must still move the
     * row it is the value of.
     */
    const appointmentProxyChanged =
      !same(before?.appointment ?? null, nextSession?.appointment ?? null) ||
      (before?.progress?.appointmentProxy ?? null) !==
        (nextSession?.progress?.appointmentProxy ?? null);
    const appointmentRowBefore = hasAppointmentProxy(before);

    const actionsChanged = !same(before?.actions, nextSession?.actions);
    const nameChanged =
      (before?.label || before?.id) !== (nextSession?.label || nextSession?.id);
    const transitionChanged =
      pendingOf() !== (nextTransition ?? nextSession?.transition ?? null);

    view.session = nextSession;
    view.transition = nextTransition;
    view.busy = nextBusy;

    // The identity.
    if (nameChanged) {
      nameNode.textContent = nextSession?.label || nextSession?.id || "";
      nameNode.title = nextSession?.id ?? "";
    }

    // The lifecycle badge, and the action it labels. A LIVE BROWSER READS AS RUNNING: the badge follows the
    // browser when it is up, so a stale persisted state can never hide a session that is actually running.
    if (stateChanged || browserChanged) {
      const shown = isOpen() ? OPEN : nextSession?.state ?? IDLE;
      stateNode.textContent = shown;
      stateNode.className = `badge badge-${TONES[shown] ?? "idle"} session-state`;
      stateNode.title = STATE_TITLES[shown] ?? STATE_TITLES[IDLE];
      retuneToggle();
    }

    // The browser badge is a reading of one object: replaced in place only when that object changed.
    if (browserChanged) {
      const nextBrowser = status(nextSession).badge();
      browserNode.replaceWith(nextBrowser);
      browserNode = nextBrowser;
      const summary = status(nextSession).summary();
      browserValue.replaceWith(summary);
      browserValue = summary;
    }

    if (profileChanged)
      profileValue.textContent = view.profileLabel(nextSession);
    if (proxyChanged) fillProxyCell();

    /** A booking's egress moved: the cell is re-filled, and the ROW LIST is rebuilt only if the row came or went. */
    if (appointmentProxyChanged) fillAppointmentProxyCell();
    if (errorChanged) fillErrorCell();

    if (errorChanged || (appointmentProxyChanged && appointmentRowBefore !== hasAppointmentProxy())) {
      /**
       * The ROW LIST changes shape (a failure appeared, a booking row came or went): ONLY the fields region is
       * rebuilt. A newer success, a corroboration or a failed attempt inside a row that is already on screen is a
       * VALUE change, handled above — so the field list (with its focus and the Copy control) keeps its identity.
       */
      const nextFields = buildFields();
      fieldsNode.replaceWith(nextFields);
      fieldsNode = nextFields;
    }



    if (transitionChanged || stateChanged) renderTransition();
    // THE PAYLOAD'S BUTTONS: reconciled only when their own list changed — never rebuilt with the card.
    if (actionsChanged) renderActions();
    // The classes the card OWNS are toggled; the shell's own (card-shell, is-divided) are never rewritten.
    applyClasses();
    applyDisabled();

    // Progress: a value patches the region that is already there (the bar keeps its node); null clears it.
    if (patch.progress !== undefined) setProgress(patch.progress);

    return card;
  }

  /** The toggle, relabelled for the state it now describes. */
  /** Re-labels the toggle: Stop while the browser is up OR while a start can still be cancelled. */
  function retuneToggle() {
    const stop = isStopAction();
    const label = stop ? "Stop" : "Start";
    const labelNode = toggle.querySelector(".btn-label");
    if (labelNode) labelNode.textContent = label;
    // `setBusy` restores the RESTING label from this, so it must follow the state.
    toggle.dataset.restLabel = label;
    toggle.classList.toggle("btn-danger", stop);
    toggle.classList.toggle("btn-primary", !stop);
    toggle.title = actionTitle();
  }

  /** The transition line: added, refreshed or removed without touching the rest of the body. */
  function renderTransition() {
    const next = transitionLine(pendingOf());

    if (transitionNode) {
      transitionNode.remove();
      transitionNode = null;
    }
    if (next) {
      // The payload's buttons stay last: the transition line describes the session, not the payload.
      bodyNode.insertBefore(next, actionsNode ?? null);
      transitionNode = next;
    }
  }

  /**
   * The progress region: a NODE when the caller hands one over, a progress VALUE when it hands the
   * payload's own object (patched in place), or `null` to remove the region.
   */
  function setProgress(next) {
    view.progress = next;

    if (next === null || next === undefined) {
      setCardProgress(card, null);
      return;
    }

    if (next.nodeType) {
      setCardProgress(card, next);
      return;
    }

    // A PROGRESS VALUE: patch the region that is already there, so the bar keeps its width transition.
    const region = card.querySelector(":scope > .card-shell-progress");
    if (region && patchSessionProgress(region, next)) return;
    setCardProgress(card, sessionProgress(next));
  }

  card.update = update;
  return card;
}

/** Structural equality for the nested snapshot objects, without pulling in a library. */
function same(a, b) {
  if (a === b) return true;
  try {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  } catch {
    return false;
  }
}
