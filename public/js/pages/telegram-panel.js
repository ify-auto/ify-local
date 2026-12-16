/**
 * THE TELEGRAM TAB — the connected bot, its chat, the manifest event subscriptions and the delivery
 * ledger, all against the LOCAL server (the bot token never reaches this page).
 *
 * THE FIRST VISIT WITHOUT A BOT OPENS THE WIZARD. A configured bot goes straight to management. The
 * wizard is opened automatically only once per mount, so closing it to finish later does not nag; the
 * "Resume setup" action is how it comes back.
 *
 * WHAT IT NEVER DOES: it never sends a message itself (only the server's Test action does), never shows
 * the bot token (the server returns a masked hint), and never names a manifest event by literal — the
 * list it renders IS the active manifest's declarations.
 */

import { api } from "../core/api.js";
import { el, badge, notice, plural } from "../core/ui.js";
import { fmtDate, fmtAgo } from "../core/format.js";
import { pageColumns, column, panel, recordCard } from "../components/card.js";
import {
  actionButton,
  formActions,
  messageSlot,
  setMessage,
} from "../components/form.js";
import { selectRow } from "../components/select-row.js";
import { pagination, pageOf, PAGE_SIZE } from "../components/pagination.js";
import { emptyState, errorState, loadingState } from "../components/states.js";
import { confirmModal } from "../core/dialog.js";
import { ok, failed } from "../core/notify.js";
import { openTelegramOnboarding } from "./telegram-onboarding.js";

/** What a delivery's status word means, in the badge vocabulary the panel already uses. */
const DELIVERY_TONE = { sent: "success", failed: "danger", pending: "warning" };

/** The setup life cycle, in words a user can read. */
const SETUP_LABEL = {
  not_configured: "Not connected",
  creating: "Setup in progress",
  awaiting_token: "Waiting for the bot token",
  validating: "Checking the bot token",
  branding: "Applying IFY branding",
  awaiting_start: "Waiting for Start",
  testing: "Testing the connection",
  completed: "Connected",
  error: "Needs attention",
};

/** The connection state, as ONE word and one tone (configured, tested, enabled are different facts). */
function connectionOf(telegram) {
  if (!telegram) return { label: "Unavailable", tone: "idle" };
  if (telegram.problem === "token_unreadable")
    return { label: "Token unreadable", tone: "danger" };
  if (!telegram.tokenStored) return { label: "Not connected", tone: "idle" };
  if (telegram.problem === "chat_not_linked")
    return { label: "Waiting for your chat", tone: "warning" };
  if (!telegram.configured) return { label: "Not connected", tone: "idle" };
  if (telegram.lastTest?.ok === true)
    return { label: "Connected", tone: "success" };
  if (telegram.lastTest && telegram.lastTest.ok === false)
    return { label: "Connection failed", tone: "danger" };
  return { label: "Linked, not tested", tone: "warning" };
}

/** A stored test result's sentence, prefixed by what it was. */
function testLine(test) {
  if (!test) return "The connection has not been tested yet.";
  const when = test.at ? fmtAgo(test.at) : "just now";
  return `${test.message ?? (test.ok ? "Telegram confirmed delivery." : "The test failed.")} (${when})`;
}

/** The profile photo, name, username and description of the bot — as one block. */
function profileBlock(telegram, onboarding) {
  const profile = onboarding?.profile ?? {};
  const name =
    onboarding?.bot?.name ??
    telegram?.botName ??
    profile.name ??
    "IFY Notifications";
  const username = onboarding?.bot?.username ?? telegram?.botUsername ?? null;

  return el(
    "div",
    { class: "telegram-profile" },
    el("img", {
      class: "telegram-profile-photo",
      src: profile.photo ?? "/assets/brand/ify-bot.jpg",
      alt: "Bot profile photo",
      width: "56",
      height: "56",
    }),
    el(
      "div",
      { class: "telegram-profile-identity" },
      el("span", { class: "telegram-profile-name", text: name }),
      el("span", {
        class: "telegram-profile-username mono",
        text: username ? `@${username}` : "Not verified yet",
      }),
      profile.description
        ? el("p", {
            class: "telegram-profile-description",
            text: profile.description,
          })
        : null,
    ),
  );
}

/**
 * Mounts the Telegram tab into `host` (one tab panel) and returns the read that fills it.
 *
 * @param {HTMLElement} host
 * @returns {{load: (options?: { auto?: boolean }) => Promise<void>}}
 */
export function mountTelegramPanel(host) {
  /** The configuration document the server returned (never a token). */
  let config = null;
  /** The onboarding document the server returned (never a token). */
  let onboarding = null;
  /** The delivery ledger, newest first. */
  let deliveries = [];
  /** The page indices of the two paginated lists, kept apart. */
  let eventPage = 0;
  let historyPage = 0;
  /** The working selection (types) while it differs from what is saved. */
  let selection = new Set();
  let selectionDirty = false;
  /** The chats Telegram reported on the last lookup, so the page can offer them BY NAME. */
  let candidates = [];
  /** True while a lookup is in flight, so a re-read cannot start a second one. */
  let discovering = false;
  /** True while the wizard is open, and whether this mount already auto-opened it once. */
  let wizardOpen = false;
  let wizardOpened = false;

  const profileBody = el("div", { class: "page-stack" });
  const chatBody = el("div", { class: "page-stack" });
  const notifyBody = el("div", { class: "page-stack" });
  const manageBody = el("div", { class: "page-stack" });
  const chatMessage = messageSlot();
  const manageMessage = messageSlot();

  const eventsBody = el("div", { class: "telegram-events" });
  const eventsPager = el("div", {});
  const eventsMessage = messageSlot();
  const eventsCount = el("span", { class: "section-count", text: "\u2026" });
  const saveEventsButton = actionButton("Save subscriptions", {
    size: "sm",
    run: saveSelection,
  });

  const historyBody = el("div", {});
  const historyPager = el("div", {});
  const historyCount = el("span", { class: "section-count", text: "\u2026" });

  host.append(
    pageColumns(
      column(
        panel({
          title: "Bot Profile",
          desc: "The bot that sends your alerts, as Telegram reports it.",
          content: profileBody,
        }),
        panel({
          title: "Notification Settings",
          desc: "Whether Telegram is active, and which events of the active payload may produce a message.",
          content: el(
            "div",
            { class: "page-stack" },
            notifyBody,
            eventsBody,
            eventsPager,
            eventsMessage,
            formActions(saveEventsButton),
          ),
        }),
      ),
      column(
        panel({
          title: "Chat Configuration",
          desc: "The private chat that receives the messages, and the last real delivery Telegram confirmed.",
          content: chatBody,
        }),
        panel({
          title: "Bot Management",
          desc: "Refresh the bot, update its branding, resume an unfinished setup or disconnect it. The bot token is never shown here.",
          content: manageBody,
        }),
      ),
    ),
    panel({
      title: "Delivery Activity",
      desc: "Every event this local server considered for a Telegram alert, with the outcome of its delivery.",
      actions: [historyCount],
      content: el("div", { class: "page-stack" }, historyBody, historyPager),
    }),
  );

  /** Opens the wizard once per request; the panel behind it refreshes when it closes. */
  function openWizard({ mode = "setup" } = {}) {
    if (wizardOpen) return;
    wizardOpen = true;
    wizardOpened = true;
    void openTelegramOnboarding({
      mode,
      onChanged: () => {
        wizardOpen = false;
        void load({ auto: false });
      },
    });
  }

  /** Repaints the saved state into the four sections. */
  function applyConfig(next, nextOnboarding = onboarding) {
    config = next ?? null;
    onboarding = nextOnboarding ?? null;
    selection = new Set(
      (config?.events ?? [])
        .filter((entry) => entry.selected === true)
        .map((entry) => entry.type),
    );
    selectionDirty = false;
    setMessage(chatMessage, "");
    setMessage(manageMessage, "");
    paintProfile();
    paintChat();
    paintNotify();
    paintManage();
    paintEvents();
    paintHistory();
  }

  /** Bot Profile: the identity, the connection word, and the branding action. */
  function paintProfile() {
    if (!config) {
      profileBody.replaceChildren(
        errorState({
          title: "Telegram configuration unavailable",
          message: "The local runtime did not return a Telegram configuration.",
          onRetry: () => load(),
        }),
      );
      return;
    }

    const connection = connectionOf(config);
    const setup = {
      label:
        SETUP_LABEL[onboarding?.state] ??
        (config.configured ? "Connected" : "Not connected"),
      tone:
        onboarding?.state === "completed"
          ? "success"
          : onboarding?.state === "error"
            ? "danger"
            : config.configured
              ? "success"
              : "idle",
    };

    profileBody.replaceChildren(
      profileBlock(config, onboarding),
      el(
        "div",
        { class: "record-actions" },
        badge(connection.label, { tone: connection.tone }),
        badge(setup.label, { tone: setup.tone }),
      ),
      el(
        "dl",
        { class: "record-fields" },
        el("dt", { text: "Short description" }),
        el("dd", {
          text: onboarding?.profile?.shortDescription ?? "IFY Notifications",
        }),
        el("dt", { text: "Event alerts" }),
        el("dd", { text: config.enabled ? "Enabled" : "Disabled" }),
      ),
      config.tokenStored
        ? notice(
            `Bot token stored on this machine as ${config.tokenMasked ?? "a sealed value"}. It is never returned to this page.`,
            "info",
          )
        : null,
      formActions(
        refreshAction(),
        brandingAction(),
        onboarding?.required === true
          ? actionButton(
              onboarding?.suggestedUsername
                ? "Resume setup"
                : "Set up Telegram",
              {
                size: "sm",
                kind: "primary",
                run: async () => {
                  openWizard();
                  return { ok: true };
                },
              },
            )
          : null,
      ),
    );
  }

  /** The two actions that need a readable token; both are DISABLED, not refused on click. */
  function refreshAction() {
    const node = actionButton("Refresh information", {
      size: "sm",
      run: refreshBot,
    });
    node.disabled = !config?.tokenStored || !config?.tokenReadable;
    return node;
  }

  function brandingAction() {
    const node = actionButton("Update branding", {
      size: "sm",
      run: async () => {
        openWizard({ mode: "branding" });
        return { ok: true };
      },
    });
    node.disabled = !config?.tokenStored || !config?.tokenReadable;
    return node;
  }

  /** Chat Configuration: the chat by name AND id, the test, and a way to change the chat. */
  function paintChat() {
    if (!config) {
      chatBody.replaceChildren();
      return;
    }

    const linked = config.chatLinked ?? Boolean(config.chatId);
    const chat = linked
      ? `${config.chatLabel ?? "Linked chat"}${config.chatType ? ` (${config.chatType})` : ""}`
      : "Not linked yet";

    const testButton = actionButton("Test connection", {
      size: "sm",
      run: testConnection,
    });
    testButton.disabled = !linked;

    const connect = actionButton(
      linked
        ? "Change chat"
        : config.botUsername
          ? "Check again"
          : "Find my chat",
      {
        size: "sm",
        kind: linked ? "" : "primary",
        run: () => findChat(),
      },
    );
    connect.disabled = !config.tokenStored || !config.tokenReadable;

    chatBody.replaceChildren(
      el(
        "dl",
        { class: "record-fields" },
        el("dt", { text: "Chat" }),
        el("dd", { text: chat }),
        el("dt", { text: "Chat ID" }),
        el("dd", { class: "mono", text: config.chatId ?? "Not linked yet" }),
        el("dt", { text: "Linked" }),
        el("dd", {
          text: config.chatLinkedAt
            ? fmtAgo(config.chatLinkedAt)
            : config.chatId
              ? "Linked"
              : "Not yet",
        }),
        el("dt", { text: "Last test" }),
        el("dd", { text: testLine(config.lastTest) }),
      ),
      config.problem === "token_unreadable"
        ? notice(
            "The stored token can no longer be read on this machine. Enter it again through setup.",
            "error",
          )
        : "",
      config.tokenStored && !linked
        ? notice(
            config.botUsername
              ? `Open Telegram, find @${config.botUsername}, press Start, then click Check again.`
              : "Open your bot in Telegram, press Start, then click Find my chat.",
            "info",
          )
        : "",
      formActions(connect, testButton, ...candidateButtons()),
      chatMessage,
    );
  }

  /** The other chats Telegram reported, offered by name — never by asking for an id. */
  function candidateButtons() {
    const options = candidates.filter(
      (candidate) => candidate.id !== config?.chatId,
    );
    return options.slice(0, 3).map((candidate) =>
      actionButton(`Use ${candidate.title}`, {
        size: "sm",
        title: candidate.username ? `@${candidate.username}` : candidate.type,
        run: () => findChat({ chatId: candidate.id }),
      }),
    );
  }

  /** Notification Settings: the switch and its state. */
  function paintNotify() {
    const enabled = config?.enabled === true;
    const canToggle = config?.configured === true || enabled;

    const toggle = actionButton(
      enabled
        ? "Disable Telegram notifications"
        : "Enable Telegram notifications",
      {
        size: "sm",
        kind: enabled ? "danger" : "primary",
        run: toggleEnabled,
      },
    );
    toggle.disabled = !canToggle;

    notifyBody.replaceChildren(
      el(
        "div",
        { class: "record-actions" },
        badge(enabled ? "Enabled" : "Disabled", {
          tone: enabled ? "success" : "idle",
        }),
        el("span", {
          class: "section-count",
          text: `${plural(config?.selectedCount ?? 0, "event")} selected`,
        }),
      ),
      notice(
        enabled
          ? "The selected events are sent to the connected chat."
          : "No Telegram message is sent for any event.",
        enabled ? "success" : "info",
      ),
      formActions(toggle),
    );
  }

  /** Bot Management: the setup state, the resume path and the one destructive action. */
  function paintManage() {
    if (!config) {
      manageBody.replaceChildren();
      return;
    }

    const state =
      onboarding?.state ?? (config.configured ? "completed" : "not_configured");
    const error = onboarding?.error;

    const resume = actionButton(
      onboarding?.suggestedUsername ? "Resume setup" : "Set up Telegram",
      {
        size: "sm",
        kind: "primary",
        run: async () => {
          openWizard();
          return { ok: true };
        },
      },
    );

    const disconnect = actionButton("Disconnect bot", {
      size: "sm",
      kind: "danger",
      run: disconnectBot,
    });
    disconnect.disabled = !config.tokenStored;

    manageBody.replaceChildren(
      el(
        "dl",
        { class: "record-fields" },
        el("dt", { text: "Setup" }),
        el("dd", { text: SETUP_LABEL[state] ?? state }),
        el("dt", { text: "Bot token" }),
        el("dd", { class: "mono", text: config.tokenMasked ?? "Not stored" }),
        el("dt", { text: "Last change" }),
        el("dd", {
          text: config.updatedAt
            ? `${fmtDate(config.updatedAt)} UTC`
            : "Unavailable",
        }),
      ),
      error
        ? notice(
            `${error.message ?? "The setup needs attention."}${error.step ? ` (${error.step})` : ""}`,
            "warning",
          )
        : "",
      formActions(onboarding?.required === true ? resume : null, disconnect),
      manageMessage,
    );
  }

  /** Event Subscriptions: one selectable row per manifest event, one page at a time. */
  function paintEvents() {
    if (!config) {
      eventsBody.replaceChildren();
      eventsPager.replaceChildren();
      eventsCount.textContent = "";
      saveEventsButton.disabled = true;
      return;
    }

    if (config.eventsAvailable !== true || config.events.length === 0) {
      eventsBody.replaceChildren(
        emptyState({
          title: "No events available",
          message:
            config.eventsAvailable === true
              ? "Events appear here when the active payload declares them."
              : "The active payload is not ready, so its events cannot be listed.",
          iconName: "payload",
        }),
      );
      eventsPager.replaceChildren();
      eventsCount.textContent = plural(0, "event");
      saveEventsButton.disabled = true;
      return;
    }

    const window = pageOf(config.events, eventPage, PAGE_SIZE);
    eventPage = window.page;

    eventsBody.replaceChildren(
      ...window.items.map(
        (entry) =>
          selectRow({
            id: entry.type,
            title: entry.type,
            subtitle: entry.description ?? "",
            checked: selection.has(entry.type),
            onToggle: (checked, id) => {
              if (checked) selection.add(id);
              else selection.delete(id);
              selectionDirty = true;
              eventsCount.textContent = `${plural(selection.size, "event")} selected`;
              saveEventsButton.disabled = false;
            },
          }).root,
      ),
    );

    eventsCount.textContent = `${plural(selection.size, "event")} selected`;
    saveEventsButton.disabled = !selectionDirty;

    const control = pagination({
      page: window.page,
      pages: window.pages,
      total: window.total,
      label: "events",
      onPage: (next) => {
        eventPage = next;
        paintEvents();
      },
    });
    eventsPager.replaceChildren(...(control ? [control] : []));
  }

  /** Delivery Activity: the ledger, one page at a time. */
  function paintHistory() {
    historyCount.textContent = plural(
      deliveries.length,
      "delivery",
      "deliveries",
    );
    const window = pageOf(deliveries, historyPage, PAGE_SIZE);
    historyPage = window.page;

    if (deliveries.length === 0) {
      historyBody.replaceChildren(
        emptyState({
          title: "No deliveries yet",
          message:
            "A Telegram alert appears here once a selected event is sent.",
          iconName: "send",
        }),
      );
      historyPager.replaceChildren();
      return;
    }

    historyBody.replaceChildren(
      el(
        "div",
        { class: "record-list" },
        window.items.map((entry) =>
          recordCard({
            iconName: "send",
            title: entry.type,
            subtitle: entry.eventName ?? "",
            status: badge(entry.status, {
              tone: DELIVERY_TONE[entry.status] ?? "idle",
            }),
            fields: [
              ["Time", `${fmtDate(entry.at)} UTC`],
              ["Session", entry.sessionId ?? "Unavailable"],
              ["Attempts", String(entry.attempts ?? 0)],
              ...(entry.error ? [["Result", entry.error]] : []),
            ],
          }),
        ),
      ),
    );

    const control = pagination({
      page: window.page,
      pages: window.pages,
      total: window.total,
      label: "deliveries",
      onPage: (next) => {
        historyPage = next;
        paintHistory();
      },
    });
    historyPager.replaceChildren(...(control ? [control] : []));
  }

  /** Re-reads the bot identity from Telegram (name and username), without the token. */
  async function refreshBot() {
    setMessage(manageMessage, "");
    const answer = await api.post("/api/telegram/bot/refresh");
    if (answer?.ok !== true) {
      setMessage(
        manageMessage,
        answer?.message ?? "The bot information could not be refreshed.",
        "error",
      );
      return answer;
    }
    applyConfig(answer.telegram ?? config, answer.onboarding ?? onboarding);
    ok(
      "Bot information refreshed",
      answer.bot?.username ? `@${answer.bot.username}` : "",
    );
    return answer;
  }

  /** Forgets the bot and the chat, after saying exactly what disappears. */
  async function disconnectBot() {
    const confirmed = await confirmModal(
      "Disconnect Telegram",
      "The bot token, the chat and the bot identity will be removed from this machine, and Telegram alerts will stop. Your event selection is kept. This cannot be undone.",
      { confirmLabel: "Disconnect" },
    );
    if (!confirmed) return { ok: false, cancelled: true };

    setMessage(manageMessage, "");
    const answer = await api.post("/api/telegram/disconnect");
    if (answer?.ok !== true) {
      setMessage(
        manageMessage,
        answer?.message ?? "The bot could not be disconnected.",
        "error",
      );
      failed("Disconnect bot", {
        message: answer?.message ?? "the bot was not disconnected",
      });
      return answer;
    }

    candidates = [];
    // AFTER A DISCONNECT THE FIRST-VISIT RULE APPLIES AGAIN: the setup wizard may open itself.
    wizardOpened = false;
    applyConfig(answer.telegram ?? null, answer.onboarding ?? null);
    ok("Telegram disconnected", "The bot token and chat were removed.");
    return answer;
  }

  /**
   * FINDS AND LINKS THE CHAT.
   *
   * `chatId` is only used by the "Use <name>" buttons when Telegram reports several chats; the person
   * still never types an id. The server does the rest.
   */
  async function findChat({ chatId } = {}) {
    const previousLookup = discovering;
    discovering = true;
    try {
      setMessage(chatMessage, "");
      const answer = await api.post(
        "/api/telegram/chat",
        chatId ? { chatId } : {},
      );

      if (answer?.ok !== true) {
        if (Array.isArray(answer?.candidates)) candidates = answer.candidates;
        if (answer?.telegram) applyConfig(answer.telegram, onboarding);
        else await load({ auto: false });
        setMessage(
          chatMessage,
          answer?.message ?? "The chat could not be linked.",
          answer?.error === "telegram_no_chat" ? "warning" : "error",
        );
        return answer;
      }

      candidates = Array.isArray(answer.candidates) ? answer.candidates : [];
      applyConfig(answer.telegram ?? null, onboarding);
      setMessage(
        chatMessage,
        `Linked to ${answer.chat?.title ?? "your chat"}.`,
        "success",
      );
      ok("Telegram chat connected", answer.chat?.title ?? "");
      // The onboarding document changes when a chat is captured (state -> testing); re-read it so the
      // management badges describe the same destination the panel just linked.
      await load({ auto: false });
      return answer;
    } finally {
      discovering = previousLookup;
    }
  }

  /** Enable or disable delivery. The server refuses to enable an unusable configuration. */
  async function toggleEnabled() {
    const answer = await api.patch("/api/telegram", {
      enabled: !(config?.enabled === true),
    });
    if (answer?.ok !== true) {
      failed("Telegram notifications", {
        message: answer?.message ?? "the setting was refused",
      });
      return answer;
    }

    applyConfig(answer.telegram, onboarding);
    ok(
      answer.telegram?.enabled === true
        ? "Telegram notifications enabled"
        : "Telegram notifications disabled",
      "",
    );
    return answer;
  }

  /** Test the connection: the answer is Telegram's own, reported as it is. */
  async function testConnection() {
    setMessage(chatMessage, "");
    const answer = await api.post("/api/telegram/test");

    if (config) {
      config.lastTest = answer?.lastTest ?? {
        ok: answer?.ok === true,
        code: answer?.code ?? answer?.error ?? null,
        message: answer?.message ?? "",
        at: new Date().toISOString(),
      };
      paintProfile();
      paintChat();
    }

    if (answer?.ok === true)
      ok(
        "Telegram connected",
        answer.message ?? "The test message was delivered.",
      );
    else
      failed("Connection test", {
        message: answer?.message ?? "the test failed",
      });

    return answer;
  }

  /** Save the selected events. An unknown type is refused by the server. */
  async function saveSelection() {
    setMessage(eventsMessage, "");
    const answer = await api.put("/api/telegram/events", {
      events: [...selection],
    });
    if (answer?.ok !== true) {
      setMessage(
        eventsMessage,
        answer?.message ?? "The selection was refused.",
        "error",
      );
      return answer;
    }

    applyConfig(answer.telegram, onboarding);
    ok("Event subscriptions saved", `${selection.size} selected`);
    return answer;
  }

  /**
   * Reads the configuration, the setup state and the ledger together. A failed read paints a retryable
   * state, never an invented one. On the first visit without a connected bot, the wizard opens itself —
   * once. Closing it to finish later does not reopen it; "Resume setup" does.
   */
  async function load({ auto = true } = {}) {
    if (!config)
      profileBody.replaceChildren(
        loadingState("Reading the Telegram configuration\u2026"),
      );
    setMessage(chatMessage, "");
    try {
      const [statusAnswer, onboardingAnswer, historyAnswer] = await Promise.all(
        [
          api.get("/api/telegram"),
          api.get("/api/telegram/onboarding"),
          api.get("/api/telegram/deliveries"),
        ],
      );

      deliveries = Array.isArray(historyAnswer?.deliveries)
        ? historyAnswer.deliveries
        : [];
      config = statusAnswer?.telegram ?? null;
      onboarding = onboardingAnswer?.onboarding ?? null;

      selection = new Set(
        (config?.events ?? [])
          .filter((entry) => entry.selected === true)
          .map((entry) => entry.type),
      );
      selectionDirty = false;

      paintProfile();
      paintChat();
      paintNotify();
      paintManage();
      paintEvents();
      paintHistory();

      if (
        auto &&
        onboarding?.required === true &&
        !wizardOpen &&
        !wizardOpened
      ) {
        openWizard();
      }
    } catch (error) {
      const retry = () => load();
      profileBody.replaceChildren(
        errorState({
          title: "Telegram configuration could not be read",
          message: error?.message ?? "the request failed",
          onRetry: retry,
        }),
      );
      chatBody.replaceChildren();
      notifyBody.replaceChildren();
      manageBody.replaceChildren();
      eventsBody.replaceChildren();
      eventsPager.replaceChildren();
      historyBody.replaceChildren(
        errorState({
          title: "Delivery activity could not be read",
          message: error?.message ?? "the request failed",
          onRetry: retry,
        }),
      );
      historyPager.replaceChildren();
      historyCount.textContent = "";
      eventsCount.textContent = "";
      saveEventsButton.disabled = true;
    }
  }

  return { load };
}
