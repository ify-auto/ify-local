/**
 * Profiles — the agency owner's own local identities, the configuration each one owns, and the ONE
 * selected profile every other surface reads.
 *
 * WHAT A PROFILE IS HERE (and is not): a locally created identity with its own label, Gmail address, Google
 * AUTHORIZATION and declared-variable values. It is NOT the profile the main server returns for this
 * installation — that one is the account's answer, shown on the Account page.
 *
 * TWO TABS, one subject:
 *
 *   Profiles   create and manage a profile, CHOOSE which one is active, and connect or disconnect THAT
 *              profile's own Google account. The selection and the authorization both live on the card.
 *   Variables  the payload's declared values for the SELECTED profile, grouped into one modal per direct
 *              key of `schema.variables`. There is no profile picker here: the choice is made on Profiles.
 *
 * The Google OAuth APPLICATION (client id and secret) is deliberately NOT here: it belongs to the agency
 * and is configured once, on Account -> OAuth. A profile only ever holds WHOSE account it is.
 */

import { api, seg } from "../core/api.js";
import { store } from "../core/state.js";
import { navigate } from "../core/router.js";
import {
  fieldLabel,
  fileReferenceName,
  groupDeclarations,
  normalizeValue,
} from "../core/variables-schema.js";
import { confirmDelete, formModal, openModal } from "../core/dialog.js";
import { displayLabel, enumChoices, offersChoices } from "../core/enums.js";
import { ok } from "../core/notify.js";
import { el, input, replace, button } from "../core/ui.js";
import { fmtDate, statusBadge } from "../core/format.js";
import { pageHeader, panel } from "../components/card.js";
import { createDatetimePicker } from "../components/datetime-picker.js";
import {
  cardShell,
  cardHeading,
  cardFields,
  cardEmpty,
} from "../components/card-shell.js";
import { createCardGallery } from "../components/gallery.js";
import { pagination, pageOf } from "../components/pagination.js";
import { actionButton } from "../components/form.js";
import { createDropdown } from "../components/dropdown.js";
import {
  emptyState,
  errorFor,
  loadingState,
  unavailableState,
} from "../components/states.js";
import { icon } from "../components/icon.js";

/** The two tabs this page is allowed to have. */
const TABS = [
  { id: "profiles", title: "Profiles", iconName: "profiles" },
  { id: "variables", title: "Variables", iconName: "variables" },
];

/**
 * The gallery's minimum card width, and the rows a page holds.
 *
 * HOW MANY cards a page holds is not decided here: the gallery measures how many columns the panel
 * actually laid the grid out in and holds `columns × 2` — two rows. A profile card carries a title, a
 * Gmail address, its own declared values and its own Google control, so it may be a
 * little wider than a session card.
 */
const PROFILE_GALLERY = { minCard: 336, gap: 12, rowsPerPage: 2 };

/**
 * Values whose NAME reads like a secret are typed into a masked field with a reveal control.
 *
 * A PRESENTATION decision only: the manifest declares `type: string`, so the value is stored exactly as it
 * is — but showing a password in clear text on a screen someone else may see is a choice, and the wrong
 * one. Nothing about the schema is invented or changed.
 */
const SECRET_NAME =
  /(password|passwd|secret|token|api[_-]?key|pin|passphrase)/i;

export default {
  title: "Profiles",

  async render(root) {
    root.append(
      pageHeader({
        eyebrow: "Client",
        title: "Profiles",
        desc: "The identities you manage on this machine: their values, their Gmail access, and the Chrome profile each of their sessions runs in. Select one to work on its variables.",
        // THE PAGE'S ONE ACTION lives here, beside the title, as it does on every
        // other page: the list it acts on is the page, not one panel.
        actions: [
          actionButton("New profile", {
            kind: "primary",
            run: async () => openCreate(),
          }),
        ],
      }),
    );

    const panels = new Map(
      TABS.map((tab) => [
        tab.id,
        el("div", { class: "tab-panel", role: "tabpanel" }),
      ]),
    );
    const tabBar = el("div", {
      class: "tabs",
      role: "tablist",
      "aria-label": "Profile sections",
    });

    function select(id) {
      for (const [key, node] of panels) node.hidden = key !== id;
      for (const button of tabBar.children) {
        const active = button.dataset.tab === id;
        button.setAttribute("aria-selected", active ? "true" : "false");
        button.tabIndex = active ? 0 : -1;
      }
    }

    for (const tab of TABS) {
      const button = el("button", {
        class: "tab",
        type: "button",
        role: "tab",
      });
      button.dataset.tab = tab.id;
      button.append(
        icon(tab.iconName, "tab-icon"),
        el("span", { text: tab.title }),
      );
      button.addEventListener("click", () => {
        select(tab.id);
        // The Variables tab always speaks for the profile selected RIGHT NOW, so opening it re-reads that
        // profile's values instead of trusting whatever was painted last time.
        if (tab.id === "variables") renderVariablesTab();
      });
      tabBar.append(button);
    }

    root.append(
      tabBar,
      el("div", { class: "tab-content" }, [...panels.values()]),
    );

    /**
     * The page's own state.
     *
     * `connections` holds ONE profile's Google answer each (`loading` / `ready` / `error`), and
     * `authSlots` is how a card's own control is repainted in place once that answer is known — so a
     * profile list never waits for N extra requests, and a running operation is never re-rendered away.
     * The selected profile is NOT here: it lives in the shell's store, because two tabs must agree on it.
     */
    const state = {
      profiles: [],
      connections: new Map(),
      authSlots: new Map(),
      // The profiles whose Google control has a request in flight. A repaint never replaces one of those
      // controls, which is what keeps a second click from starting a duplicate request.
      busyAuth: new Set(),
      page: 0,
      variablesPage: 0,
      /**
       * THE PROFILES PANEL, once it exists: `{ panel, paint }`.
       *
       * It is kept so a re-read (an action, a Google answer, a tab switch) updates the SAME panel and the
       * SAME gallery instead of replacing them — which is what stops the list blinking and losing focus.
       */
      profilesView: null,
    };

    // ---- the selected profile -------------------------------------------------

    /** THE ONE selected profile, read from the shell's store. This page never keeps a second copy. */
    const selectedId = () => store.selectedProfileId;

    /**
     * THE VARIABLES ACTION *IS* THE SELECTION — there is no separate Select control.
     *
     * Clicking Variables on a card means "show me this profile's values", so the shared store is written
     * FIRST (it is the only selection state), then the tab is activated and its data read. Selecting
     * before loading is what stops the tab from ever showing one profile's values under another's name.
     */
    function openVariables(profile) {
      store.selectProfile(profile.id);
      state.variablesPage = 0;
      select("variables");
      renderVariablesTab();
    }

    /**
     * The profiles, read ONCE.
     *
     * A profile is a self-contained bundle — its Gmail address, its declared values and its Google
     * authorization — and nothing is assigned to it: every SESSION owns its own browser profile. A
     * selection that no longer exists (the profile was deleted, or nothing was ever chosen) is replaced
     * by the first remaining profile, so the Variables tab can never read a ghost id.
     */
    async function loadProfiles() {
      const answer = await api.get("/api/profiles");
      state.profiles = Array.isArray(answer.profiles) ? answer.profiles : [];
      if (
        !state.profiles.some(
          (profile) => profile.id === store.selectedProfileId,
        )
      ) {
        store.selectProfile(state.profiles[0]?.id ?? "");
      }
      return state.profiles;
    }

    // ---- one profile's Google authorization -----------------------------------

    /** What this page knows about one profile's connection; `loading` until the server answers. */
    const connectionOf = (id) =>
      state.connections.get(id) ?? { status: "loading" };

    /** Repaints one card's Google badge and control in place, if that card is on screen and not busy. */
    function paintAuth(id) {
      if (state.busyAuth.has(id)) return;
      state.authSlots.get(id)?.();
    }

    /**
     * Runs ONE authorization operation for ONE profile.
     *
     * The profile id is in a set while the request is in flight, so a focus refresh or an arriving answer
     * cannot replace the control the operator is using — that is what would allow a duplicate request. The
     * card is repainted once afterwards, from the state the operation left behind.
     */
    async function runAuth(profile, work) {
      state.busyAuth.add(profile.id);
      try {
        return await work();
      } finally {
        state.busyAuth.delete(profile.id);
        paintAuth(profile.id);
      }
    }

    /**
     * Reads ONE profile's authorization snapshot.
     *
     * The answer is kept with its own status: a read that failed is `unknown`, never "not connected" —
     * this page only says what the server actually said. Nothing here reads another profile's record, so
     * two profiles can never be shown each other's account.
     */
    async function readConnection(id) {
      try {
        const answer = await api.get(`/api/profiles/${seg(id)}/gmail`);
        state.connections.set(
          id,
          answer?.ok === true
            ? { status: "ready", connection: answer.connection ?? {} }
            : {
                status: "error",
                message:
                  answer?.message ?? "The Google connection could not be read.",
              },
        );
      } catch (error) {
        state.connections.set(id, {
          status: "error",
          message: error?.message ?? "The Google connection could not be read.",
        });
      }
      paintAuth(id);
    }

    /**
     * Reads EVERY listed profile's authorization, one request each, in parallel.
     *
     * This runs on an explicit refresh (the tab painting, a create/edit/delete, an auth operation) and on
     * the window regaining focus — never on a timer. An answer already known stays on screen while the
     * new one is in flight, so a refresh does not blink every card through "checking".
     */
    async function loadConnections({ only = null } = {}) {
      const known = new Set(state.profiles.map((profile) => profile.id));
      for (const id of [...state.connections.keys()]) {
        if (!known.has(id)) state.connections.delete(id);
      }

      const targets = only ? [only] : [...known];
      for (const id of targets) {
        if (!state.connections.has(id))
          state.connections.set(id, { status: "loading" });
      }

      await Promise.all(targets.map((id) => readConnection(id)));
    }

    /**
     * RETURNING FROM GOOGLE.
     *
     * The consent screen is a separate window, so the event that says the operator came back is this one
     * regaining focus. The answer is read then — no interval, no timer — and only while this page is the
     * one on screen and no dialog is open in front of it.
     */
    function watchReturn() {
      const onFocus = () => {
        if (!root.isConnected) {
          window.removeEventListener("focus", onFocus);
          return;
        }
        if (!state.profiles.length) return;
        if (state.busyAuth.size) return;
        if (document.getElementById("modal-root")?.childElementCount) return;
        loadConnections();
      };
      window.addEventListener("focus", onFocus);
    }

    // ---- the Profiles tab ----------------------------------------------------

    async function renderProfilesTab() {
      const host = panels.get('profiles');
      // THE LOADING STATE IS FOR A PAGE WITH NOTHING TO SHOW. Once the cards exist, a re-read updates them
      // in place — it must not blank the panel, because that is the blink every profile action caused.
      if (!state.profilesView) replace(host, loadingState("Reading profiles…"));

      try {
        await loadProfiles();
      } catch (error) {
        state.profilesView = null;
        replace(
          host,
          errorFor(error, "the profiles", () => renderProfilesTab()),
        );
        return;
      }

      if (!state.profilesView) {
        state.profilesView = profilesView();
        replace(host, state.profilesView.panel);
      }
      state.profilesView.paint();

      // The authorizations are read AFTER the cards exist: each one says "checking" and is then updated
      // in place, so the list never waits for as many requests as there are profiles.
      await loadConnections();

      // AND THE CARDS FOLLOW. The badge and the control are repainted in place as each answer lands, but
      // the BODY reads the connection too (it says why a card cannot connect), so the collection is
      // repainted once the answers are in. The gallery rebuilds only the cards whose signature changed,
      // so a card whose state did not move keeps its DOM.
      state.profilesView?.paint();
    }

    /**
     * The profiles as CARDS, in the shared shell and the shared responsive gallery.
     *
     * The gallery owns the grid, the page index and the capacity (measuring the rendered column count);
     * this page owns every word and every action on a card. The page index is kept in the page's state so
     * an edit that re-reads the list does not throw the operator back to the first page.
     */
    /**
     * What one profile's card renders, as a string.
     *
     * The gallery compares it, so a profile whose card would look the same KEEPS ITS NODE: an edit, a
     * Google check finishing, or a sibling's change cannot rebuild the cards around it.
     */
    function profileSignature(profile) {
      const entry = connectionOf(profile.id);
      const connection = entry.connection ?? {};
      return [
        JSON.stringify(profile),
        entry.status ?? '',
        // The BODY says why a card cannot connect, so the connection's facts belong in the signature:
        // without them the gallery cannot know the card changed and keeps the stale one on screen.
        connection.agency?.configured === true ? 'agency' : 'no-agency',
        connection.email ?? '',
        connection.reconnectRequired === true ? 'reconnect' : '',
        state.busyAuth.has(profile.id) ? 'busy' : ''
      ].join('|');
    }

    /**
     * THE PROFILES PANEL, built ONCE: a live count line and the shared gallery.
     *
     * `paint()` re-renders the collection into that same gallery — every card whose signature is unchanged
     * keeps its DOM — so selecting, refreshing or a Google answer landing never blanks the list.
     */
    function profilesView() {
      const countNode = el("p", { class: "panel-desc" });

      const gallery = createCardGallery({
        className: "card-gallery profile-gallery",
        pagerClassName: "card-gallery-pager",
        ariaLabel: "Profiles",
        ...PROFILE_GALLERY,
        page: state.page,
        onPage: (next) => {
          state.page = next;
        },
        label: "profiles",
        key: (profile) => profile.id,
        signature: (profile) => profileSignature(profile),
        card: (profile) => profileCard(profile),
        empty: () =>
          emptyState({
            title: "No profile yet",
            message:
              "Create one: it gets its own generated id, its own Gmail address and its own Google authorization.",
            iconName: "profiles",
            action: actionButton("New profile", {
              kind: "primary",
              size: "sm",
              run: async () => openCreate(),
            }),
          }),
      });

      // NO PANEL HEAD AT ALL: the navigation, the page header and the tab already
      // say "Profiles", and the one action now sits in the page header. A panel
      // head with a lone button was a fourth heading over the same word.
      const panelNode = panel({
        content: [countNode, gallery.element],
      });

      return {
        panel: panelNode,
        paint() {
          countNode.textContent = `${state.profiles.length} on this machine. Select the one the Variables tab shows; each connects and disconnects its own Google account.`;
          gallery.render({ items: state.profiles });
        },
      };
    }

    /**
     * ONE profile as one shared-shell card — HEADER → BADGES → BODY → FOOTER.
     *
     *   header  identity: the label and the profile id
     *   badges  this profile's OWN Google state, and its derived availability
     *   body    Gmail · Created, as label/value pairs — plus, when the installation has no Google OAuth
     *           at all, the reason and where to fix it
     *   footer  the Google control, then Variables · Edit · Delete
     *
     * THERE IS NO SELECT ACTION: opening a profile's Variables IS choosing it (`openVariables`). The
     * Google control and the selection are independent — an authorization operation never names another
     * profile and never moves the store.
     */
    function profileCard(profile) {
      const label = profile.label || profile.id;
      // The connection as this page knows it: "loading" until the server answers. The body below reads it,
      // so it is read once here.
      const entry = connectionOf(profile.id);
      const agencyReady = entry.status === "ready";
      const agencyConfigured = entry.connection?.agency?.configured === true;

      // TWO slots, repainted in place when this profile's Google answer arrives or changes.
      const authBadgeHost = el("span", { class: "profile-auth-badge" });
      const authHost = el("span", { class: "profile-auth" });
      const paint = () => {
        replace(authBadgeHost, authBadge(profile));
        replace(authHost, authControl(profile));
      };
      paint();

      const card = cardShell({
        class: "record-card profile-card",
        attrs: { "data-profile": profile.id },
        header: {
          start: cardHeading({
            iconName: "profiles",
            title: label,
            subtitle: profile.label ? profile.id : "No label",
          }),
        },
        // BADGES, in their own strip: the Google state the server reported.
        badges: [authBadgeHost],
        body: cardFields([
          ["Gmail", profile.gmail || cardEmpty()],
          ["Created", fmtDate(profile.createdAt)],
          // WHY THIS CARD CANNOT CONNECT IS SAID IN THE BODY, not only in a tooltip — a tooltip is
          // invisible on a touch screen and easy to miss on any screen. It appears only once the server
          // has ANSWERED: while the state is still being read there is nothing to explain, and a row that
          // appears and then vanishes is worse than one that arrives with the answer.
          ...(agencyReady && !agencyConfigured
            ? [
                [
                  "Google",
                  "Not set up for this installation — add the agency's Desktop client on Account > OAuth",
                ],
              ]
            : []),
        ]),
        footer: {
          class: "record-actions",
          // The Google control on the left; the actions this page owns on the right.
          start: [authHost],
          end: [
            el("button", {
              class: "btn btn-sm",
              type: "button",
              text: "Variables",
              title: `Select ${label} and open its values`,
              onclick: () => openVariables(profile),
            }),
            el("button", {
              class: "btn btn-sm",
              type: "button",
              text: "Edit",
              onclick: () => openEdit(profile),
            }),
            el("button", {
              class: "btn btn-sm btn-danger",
              type: "button",
              text: "Delete",
              onclick: () => removeProfile(profile),
            }),
          ],
        },
      });

      state.authSlots.set(profile.id, paint);
      return card;
    }

    /** The one badge that states this profile's Google authorization, from the answer actually received. */
    function authBadge(profile) {
      const entry = connectionOf(profile.id);
      if (entry.status === "loading") return statusBadge("checking", "idle");
      if (entry.status === "error") return statusBadge("unknown", "warning");

      const connection = entry.connection ?? {};
      if (connection.agency?.configured !== true)
        // A Web configuration that the startup migration replaced is a TASK with one step, so it says so
        // instead of repeating the bare state the operator already knows.
        return connection.agency?.problem === "desktop_client_required"
          ? statusBadge("reconfigure google", "warning")
          : statusBadge("not configured", "warning");
      if (
        connection.agency?.secretStored === false &&
        connection.connected !== true
      ) {
        return statusBadge("secret missing", "warning");
      }
      if (connection.reconnectRequired === true)
        return statusBadge("reconnect required", "warning");
      if (connection.connected === true)
        return statusBadge("connected", "success");
      return statusBadge("not connected", "idle");
    }

    /**
     * The Connect / Disconnect control of ONE profile.
     *
     * `Connect` while the profile has no usable authorization, `Disconnect` while it has one — the two
     * words the brief asks for, and the action the server's answer makes true. A state that cannot be
     * acted on (still checking, unreadable, or an installation with no OAuth application) is shown as a
     * disabled control whose title says why, instead of a button that could only fail.
     */
    function authControl(profile) {
      const entry = connectionOf(profile.id);
      const label = profile.label || profile.id;

      const cannot = (text, reason) =>
        el("button", {
          class: "btn btn-sm",
          type: "button",
          text,
          disabled: true,
          title: reason,
        });

      if (entry.status === "loading")
        return cannot(
          "Checking…",
          "Reading this profile’s Google authorization…",
        );
      if (entry.status === "error") {
        return cannot(
          "Connect",
          entry.message ??
            "This profile’s Google authorization could not be read.",
        );
      }

      const connection = entry.connection ?? {};
      if (connection.agency?.configured !== true) {
        // NOT A DEAD END. The only thing that can fix a missing OAuth application lives on Account >
        // Agency, so this control TAKES the operator there — a disabled button whose entire explanation is
        // a tooltip is a wall, and the profile stayed unusable behind it.
        return actionButton("Set up Google", {
          kind: "primary",
          size: "sm",
          title:
            "Google OAuth is not configured for this installation. Add the agency's Desktop client on Account > OAuth, then connect this profile.",
          run: async () => navigate("/account"),
        });
      }
      if (
        connection.agency?.secretStored === false &&
        connection.connected !== true
      ) {
        return actionButton("Add the secret", {
          kind: "primary",
          size: "sm",
          title:
            "The Desktop client secret is missing. Add it on Account > OAuth — Google's token endpoint requires it.",
          run: async () => navigate("/account"),
        });
      }

      // A stale authorization cannot read mail: it needs a new consent, which is exactly what Connect does.
      if (
        connection.connected === true &&
        connection.reconnectRequired !== true
      ) {
        return actionButton("Disconnect", {
          kind: "",
          size: "sm",
          title: `Disconnect the Google account of ${label}`,
          run: () => runAuth(profile, () => disconnectGoogle(profile)),
        });
      }

      return actionButton("Connect", {
        kind: "primary",
        size: "sm",
        title:
          connection.reconnectRequired === true
            ? `Re-authorize ${label} with Google — its stored authorization is out of date`
            : `Connect ${label} to its own Google account`,
        run: () => runAuth(profile, () => connectGoogle(profile)),
      });
    }

    /**
     * Creates ONE profile.
     *
     * One operation creates one profile: its generated id, its label and its Gmail address. Nothing is
     * assigned to it — every SESSION owns its own browser profile — so there is no inventory to choose
     * from and no availability to wait for.
     */
    function openCreate() {
      const registered = [];
      const available = [];

      const labelField = input({ placeholder: "Optional label" });
      const gmailField = input({
        type: "email",
        placeholder: "name@gmail.com",
      });
      gmailField.autocomplete = "off";

      formModal({
        title: "New profile",
        iconName: "plus",
        desc: "The id is generated here. The profile keeps its own Gmail authorization and its declared values.",
        submitLabel: "Create Profile",
        fields: [
          { label: "Label", control: labelField, hint: "Optional." },
          {
            label: "Gmail",
            control: gmailField,
            hint: "Required — a full Gmail address, for example name@gmail.com.",
          },
        ],
        validate: () => {
          if (!gmailField.value.trim()) return "A Gmail address is required.";
          return null;
        },
        run: async () => {
          const created = await api.post("/api/profiles", {
            label: labelField.value.trim(),
            gmail: gmailField.value.trim(),
          });
          if (created.ok !== true)
            throw new Error(
              created.message ?? "The profile could not be created.",
            );

          // THE ADDRESS IS THE PROFILE'S `account.email` TOO. When the payload declares an email variable,
          // the server has just filled it from the profile, and saying so is what makes one field typed
          // once feel deliberate instead of invisible.
          const seeded = created.emailVariables?.written ?? [];
          ok(
            "profile created",
            seeded.length
              ? `${created.profile?.id ?? ""} · ${seeded.join(", ")} set to ${created.profile?.gmail ?? ""}`
              : created.profile?.id ?? "",
          );
          await refreshEveryTab();
        },
      });
    }

    /**
     * Renames a profile and/or changes its address.
     *
     * The id is shown, never editable. Nothing else about a profile is configured here: its declared
     * values live on the Variables tab, and its Google authorization on the card's own control.
     */
    function openEdit(profile) {
      const label = input({
        value: profile.label,
        placeholder: "Optional label",
      });
      const gmail = input({ type: "email", value: profile.gmail });
      gmail.autocomplete = "off";

      formModal({
        title: "Edit profile",
        iconName: "profiles",
        desc: "Rename the profile or change its Gmail address.",
        submitLabel: "Save changes",
        fields: [
          el(
            "div",
            { class: "field" },
            el("label", { text: "Profile id" }),
            el(
              "div",
              {},
              el(
                "span",
                { class: "readonly-fact" },
                icon("shield"),
                el("span", { text: profile.id }),
              ),
            ),
            el("p", {
              class: "field-hint",
              text: "Read-only. It identifies this profile in its variables, its Google authorization and its sessions.",
            }),
          ),
          wrapper(
            "Label",
            label,
            "Optional. A name you will recognise in a list.",
          ),
          wrapper(
            "Gmail",
            gmail,
            "Required. The mailbox this profile acts for.",
          ),
        ],
        validate: () => {
          if (!gmail.value.trim()) return "A Gmail address is required.";
          return null;
        },
        run: async () => {
          const body = { label: label.value.trim(), gmail: gmail.value.trim() };

          const updated = await api.patch(
            `/api/profiles/${seg(profile.id)}`,
            body,
          );
          if (updated.ok !== true)
            throw new Error(
              updated.message ?? "The profile could not be saved.",
            );
          ok(
            "profile saved",
            updated.profile?.label || updated.profile?.id || "",
          );
          await refreshEveryTab();
        },
      });
    }

    /** Deletes one profile, after saying what goes with it — and what does not. */
    async function removeProfile(profile) {
      const confirmed = await confirmDelete({
        title: "Delete profile",
        what: `Profile "${profile.label || profile.id}" (${profile.gmail})`,
        detail:
          "Its Google authorization and its saved values go with it. Sessions, their own Chrome profiles, proxies and the account are untouched.",
      });
      if (!confirmed) return;

      const removed = await api.del(`/api/profiles/${seg(profile.id)}`);
      if (removed.ok !== true) {
        throw new Error(
          removed.message ?? "This profile could not be deleted.",
        );
      }
      ok("profile deleted", profile.label || profile.id);
      await refreshEveryTab();
    }

    /** Redraws BOTH tabs from one fresh list, in order: the selection is settled before values are read. */
    async function refreshEveryTab() {
      await renderProfilesTab();
      await renderVariablesTab();
    }

    // ---- the Variables tab ---------------------------------------------------

    /**
     * THE SELECTED PROFILE'S VALUES, grouped by the DIRECT KEY of `schema.variables`.
     *
     * THERE IS NO PROFILE PICKER HERE, deliberately: the profile is chosen on the Profiles tab, the choice
     * lives in the shell's store, and this tab only reads it. It never writes the selection, so the two
     * surfaces cannot disagree about which profile's values are on screen.
     */
    async function renderVariablesTab() {
      const host = panels.get("variables");
      const profileId = selectedId();
      const profile =
        state.profiles.find((entry) => entry.id === profileId) ?? null;

      const body = el(
        "div",
        { class: "page-stack" },
        loadingState("Reading this profile’s variables…"),
      );
      replace(
        host,
        panel({
          title: "Variables",
          desc: profile
            ? `The values “${profile.label || profile.id}” gives to the variables the payload declares.`
            : "The values the selected profile gives to the variables the payload declares.",
          content: [contextBar(profile), body],
        }),
      );

      if (!profileId) {
        replace(
          body,
          emptyState({
            title: "No profile is selected",
            message:
              "A profile is chosen on the Profiles tab, and this tab always shows the profile selected there.",
            iconName: "variables",
            action: actionButton("Go to Profiles", {
              kind: "primary",
              size: "sm",
              run: async () => select("profiles"),
            }),
          }),
        );
        return;
      }

      // A stale answer must never paint another profile's values: the selection is checked before painting.
      let answer = null;
      try {
        answer = await api.get(`/api/profiles/${seg(profileId)}/variables`);
      } catch (error) {
        replace(
          body,
          errorFor(error, "these variables", () => renderVariablesTab()),
        );
        return;
      }
      if (profileId !== selectedId()) return;

      if (answer.ok !== true) {
        replace(
          body,
          unavailableState({
            title: "These variables are unavailable",
            message: answer.message ?? "Try again.",
          }),
        );
        return;
      }

      if (answer.unavailable) {
        replace(
          body,
          emptyState({
            title: "No payload is providing variables",
            message:
              "Variables are declared by the payload the runtime has verified. Until one is ready there is nothing to fill in.",
            iconName: "payload",
          }),
        );
        return;
      }

      // ONE GROUP PER DIRECT KEY — discovered from the declarations, never from a list written here.
      const groups = groupDeclarations(answer.variables);
      if (!groups.length) {
        replace(
          body,
          emptyState({
            title: "This payload declares no variables",
            message:
              "Everything it needs is built in, so there is nothing to configure.",
            iconName: "variables",
          }),
        );
        return;
      }

      replace(body, groupGrid(groups));
    }

    /**
     * The selected profile, stated rather than chosen.
     *
     * It is a FACT with a way to change it (the Profiles tab), not a second selector: a picker here would
     * be a second source of truth for the same thing.
     */
    function contextBar(profile) {
      return el(
        "div",
        { class: "context-bar" },
        el(
          "div",
          { class: "profile-context" },
          el("span", { class: "context-label", text: "Selected profile" }),
          el("span", {
            class: "context-value",
            text: profile ? profile.label || profile.id : "None",
          }),
          profile?.gmail
            ? el("span", { class: "context-meta mono", text: profile.gmail })
            : null,
        ),
      );
    }

    /**
     * The GROUPS as cards, in the shared gallery vocabulary.
     *
     * One card per direct schema key. A card is a DOOR, not a form: opening it is what shows the fields,
     * because the fields belong to one subject and belong together. Paging stays available for a payload
     * that declares many groups, using the same page size the variable list always used.
     */
    function groupGrid(groups) {
      const host = el("div", { class: "page-stack" });

      const paint = () => {
        const page = pageOf(groups, state.variablesPage, 8);
        state.variablesPage = page.page;

        replace(
          host,
          el(
            "div",
            { class: "variable-grid" },
            page.items.map((group) => groupCard(group)),
          ),
          pagination({
            page: page.page,
            pages: page.pages,
            total: page.total,
            label: "groups",
            onPage: (next) => {
              state.variablesPage = next;
              paint();
            },
          }),
        );
      };

      paint();
      return host;
    }

    /** ONE direct schema object: its title, its fields, what is set, and the way in. */
    function groupCard(group) {
      const names = group.entries.map((entry) => fieldLabel(entry)).join(" · ");
      const configured = group.entries.filter(
        (entry) => entry.configured,
      ).length;
      const required = group.entries.filter((entry) => entry.required).length;
      const count = group.entries.length;

      return el(
        "article",
        {
          class: `variable-card variable-group-card${configured ? " is-configured" : ""}`,
          "data-group": group.key || "variables",
        },
        el(
          "div",
          { class: "variable-head" },
          el(
            "div",
            { style: "min-width:0;flex:1" },
            el("div", { class: "variable-name", text: group.title }),
            el("div", {
              class: "variable-path",
              text: group.key || "variables",
            }),
          ),
        ),
        el("div", {
          class: `variable-value${configured ? "" : " is-empty"}`,
          text: names,
        }),
        el(
          "div",
          { class: "variable-foot" },
          statusBadge(`${count} field${count === 1 ? "" : "s"}`, "idle"),
          statusBadge(
            `${configured} of ${count} set`,
            configured ? "success" : "idle",
          ),
          required ? statusBadge(`${required} required`, "warning") : null,
          el("button", {
            class: "btn btn-sm variable-action",
            type: "button",
            text: "Open",
            title: `Edit the values of ${group.title}`,
            onclick: () => openGroup(group),
          }),
        ),
      );
    }

    /**
     * ONE MODAL PER DIRECT KEY — the core of this tab.
     *
     * The dialog's TITLE is the schema key, its FIELDS are every declaration under that key, its VALUES
     * are the selected profile's, and its two actions are scoped to that one group:
     *
     *   Update  writes every field of this group, each through the existing per-path variables contract,
     *           and touches nothing outside it;
     *   Clear   removes the stored values of this group only — after ONE confirmation, asked INSIDE this
     *           dialog, because the panel has a single modal root and a nested confirm would replace it.
     *
     * THE PROFILE IS CAPTURED WHEN THE DIALOG OPENS, not when an action runs: a profile switch while the
     * dialog is open is a refusal, never a write against the wrong profile.
     */
    function openGroup(group) {
      const profileId = selectedId();
      const profile =
        state.profiles.find((entry) => entry.id === profileId) ?? null;
      const profileName = profile?.label || profile?.id || profileId;
      const groupPath = group.key || "schema.variables";

      const controls = group.entries.map((entry) => fieldControl(entry));
      let armed = false; // Clear asks once, then removes: two presses, one dialog.

      /** Reads every control and splits the answers into uploads, writes and complaints. */
      const collect = () => {
        const writes = [];
        const uploads = [];
        const problems = [];
        for (const control of controls) {
          // A file control's value is produced by the upload route, not by normalizeValue: the file
          // selected in the browser is sent as bytes and the answer is the stored reference.
          if (control.selectedFile) {
            const file = control.selectedFile();
            if (file) uploads.push({ path: control.path, file });
            else if (control.required && !control.configured) problems.push(`${control.label}: A file is required.`);
            continue;
          }
          const result = control.read();
          if (result.error) problems.push(`${control.label}: ${result.error}`);
          else if (result.blank !== true)
            writes.push({ path: control.path, value: result.value });
        }
        return { writes, uploads, problems };
      };

      /** The captured profile must still be the selected one — checked before any write. */
      const refusal = () =>
        selectedId() === profileId
          ? null
          : "The selected profile changed. Nothing was saved — close this dialog and open it again for the profile you want to edit.";

      formModal({
        title: group.title,
        iconName: "variables",
        // THE GROUP DECIDES THE SIZE: a group may hold a calendar and a time selector, so this dialog is
        // measured by its content instead of being pinned to the width of a two-field form. Nothing outside
        // this dialog changes.
        size: "auto",
        desc: `The values of “${group.title}” for “${profileName}”. Only this group and this profile are touched.`,
        submitLabel: "Update",
        fields: [
          el(
            "div",
            { class: "modal-meta" },
            metaItem("Profile", profileName),
            metaItem("Group", groupPath, { mono: true }),
            metaItem("Fields", String(group.entries.length)),
            metaItem(
              "Required",
              String(group.entries.filter((entry) => entry.required).length),
            ),
          ),
          ...controls.map((control) => control.field),
        ],
        validate: () => {
          const changed = refusal();
          if (changed) return changed;
          const { writes, uploads, problems } = collect();
          if (problems.length) return problems.join(" ");
          if (!writes.length && !uploads.length)
            return "There is no value to save. Enter a value, choose a file, or use Clear to remove the stored ones.";
          return null;
        },
        run: async () => {
          const changed = refusal();
          if (changed) throw new Error(changed);

          const { writes, uploads, problems } = collect();
          if (problems.length) throw new Error(problems.join(" "));
          if (!writes.length && !uploads.length) {
            throw new Error(
              "There is no value to save. Enter a value, choose a file, or use Clear to remove the stored ones.",
            );
          }

          // FILES FIRST: an upload route stores the bytes and writes the reference through the same
          // per-path contract. The remaining fields then travel exactly as they always have.
          for (const upload of uploads) {
            const query = new URLSearchParams({
              path: upload.path,
              name: upload.file.name || "file",
              type: upload.file.type || "application/octet-stream",
            });
            const stored = await api.upload(
              `/api/profiles/${seg(profileId)}/variables/file?${query}`,
              upload.file,
            );
            if (stored.ok !== true) {
              throw new Error(
                stored.message || `“${upload.path}” could not be uploaded.`,
              );
            }
          }

          // ONE FIELD PER REQUEST through the EXISTING contract: no other group is ever named, so no other
          // group can be overwritten. The first refusal stops the run and is reported in its own words.
          for (const write of writes) {
            const written = await api.put(
              `/api/profiles/${seg(profileId)}/variables`,
              write,
            );
            if (written.ok !== true) {
              const said = (written.problems ?? [])
                .map((entry) => entry.message ?? entry)
                .join(" ");
              throw new Error(
                said ||
                  written.message ||
                  `“${write.path}” could not be saved.`,
              );
            }
          }

          ok("values saved", group.title);
          await refreshVariables(profileId);
        },
        secondary: {
          label: "Clear",
          run: async ({ setLabel, showMessage }) => {
            const changed = refusal();
            if (changed) throw new Error(changed);

            if (!armed) {
              armed = true;
              setLabel("Confirm clear");
              showMessage(
                `This removes the stored values of “${group.title}” for “${profileName}”. The variables stay declared by the payload, and no other group is touched. Press “Confirm clear” to continue.`,
              );
              return false;
            }

            const stored = group.entries.filter((entry) => entry.configured);
            if (!stored.length) {
              showMessage("This group has no stored values to clear.", "info");
              return false;
            }

            // Only THIS group's paths, one DELETE each: the contract this page already used per value.
            for (const entry of stored) {
              const cleared = await api.del(
                `/api/profiles/${seg(profileId)}/variables?path=${seg(entry.path)}`,
              );
              if (cleared.ok !== true)
                throw new Error(
                  cleared.message ?? `“${entry.path}” could not be cleared.`,
                );
            }

            ok("values cleared", group.title);
            await refreshVariables(profileId);
          },
        },
      });
    }

    /**
     * Re-reads the tab after a group was written — but only while the profile those writes belonged to is
     * still the one on screen. Another profile's read owns the tab from the moment it is selected.
     */
    async function refreshVariables(profileId) {
      if (selectedId() !== profileId) return;
      await renderVariablesTab();
    }

    /** One labelled fact inside the dialog's metadata block. */
    function metaItem(label, value, { mono = false } = {}) {
      return el(
        "div",
        { class: "modal-meta-item" },
        el("span", { class: "modal-meta-label", text: label }),
        el("span", {
          class: `modal-meta-value${mono ? " mono" : ""}`,
          text: value,
        }),
      );
    }

    /** The one line of help a field shows: its exact path, whether it is required, and what the manifest said. */
    function fieldHint(entry) {
      const parts = [entry.path];
      if (entry.required) parts.push("required");
      if (entry.type === "file" && entry.fileType) parts.push(`file · ${entry.fileType}`);
      if (entry.description) parts.push(entry.description);
      return parts.filter(Boolean).join(" · ");
    }

    /** A labelled field for the profile dialogs: label, control and an optional line of help. */
    function wrapper(label, control, hint = "") {
      return el(
        "div",
        { class: "field" },
        el("label", { text: label }),
        control,
        hint ? el("p", { class: "field-hint", text: hint }) : null,
      );
    }

    /**
     * THE FIELD ONE DECLARATION GETS.
     *
     * The declared TYPE decides the control — an enum is the manifest's own list, a boolean is true/false, a
     * number is numeric, a compound value is JSON, and a name that reads like a secret is masked — while
     * `normalizeValue` decides what the control's answer MEANS. `read()` is therefore the same for every
     * type: it cannot disagree with the validation, and it cannot hand the API a value the declaration
     * refuses.
     */
    function fieldControl(entry) {
      const label = fieldLabel(entry);
      const hint = fieldHint(entry);
      const options = Array.isArray(entry.options) ? entry.options : [];
      const read = (get) => () => normalizeValue(entry, get());

      if (entry.editable === false) {
        return {
          label,
          path: entry.path,
          field: el("div", {
            class: "notice is-warning",
            text: `Type “${entry.type}” cannot be edited here.`,
          }),
          read: () => normalizeValue(entry, null),
        };
      }

      /**
       * A FILE VARIABLE is a custom picker: the selected file is uploaded as BYTES by the group's
       * Update action, and the stored reference — never the File object — is what the server keeps.
       * The name stays visible and the same control can replace it. No accept restriction is applied
       * unless the manifest asked for one, so any file type is acceptable by default.
       */
      if (entry.type === "file") {
        let selected = null;
        const storedName = fileReferenceName(entry.value);
        const nameLine = el("span", {
          class: `file-name${storedName ? "" : " is-empty"}`,
          text: storedName || "No file selected",
        });
        const fileInput = el("input", {
          type: "file",
          hidden: "hidden",
          "aria-hidden": "true",
        });
        if (entry.accept && entry.accept !== "*/*") fileInput.accept = entry.accept;
        const choose = el("button", {
          class: "btn btn-sm",
          type: "button",
          text: storedName ? "Replace" : "Choose file",
          title: storedName
            ? `Replace the stored file of ${label}`
            : `Choose a file for ${label}`,
          onclick: () => fileInput.click(),
        });
        fileInput.addEventListener("change", () => {
          selected = fileInput.files?.[0] ?? null;
          nameLine.textContent = selected?.name || storedName || "No file selected";
          nameLine.classList.toggle("is-empty", !selected && !storedName);
          choose.textContent = selected
            ? "Choose another"
            : storedName
              ? "Replace"
              : "Choose file";
        });

        return {
          label,
          path: entry.path,
          required: entry.required === true,
          configured: entry.configured === true,
          field: {
            label,
            control: el(
              "div",
              { class: "file-field" },
              fileInput,
              nameLine,
              choose,
            ),
            hint,
          },
          read: () => ({ blank: true }),
          selectedFile: () => selected,
        };
      }

      // An `enum` that lists CHOICES is a dropdown built from the manifest's own options: the LABEL is what is
      // shown, and the option's WHOLE `value` — primitive, object or array — is what the form writes.
      // `eligible: false` marks an option whose `under` criteria this profile's CURRENT values do not satisfy,
      // so it is not offered; a value already stored for such an option stays visible, because the form never
      // silently drops what this profile holds. An `array` declaration whose `enum` lists raw ITEMS is not a
      // choice list — the value is the whole array — so it falls through to the array editor below.
      if (offersChoices(options, entry.type)) {
        // THE HELD VALUE IS ALWAYS REPRESENTED: the option it still equals, or — when this payload's options
        // no longer carry it (an earlier version's shape) — an entry built from the value itself. A form must
        // not lose sight of what a profile holds, and it must not dead-end because the manifest renamed a
        // field the value has not got.
        const { visible, current, stale } = enumChoices(options, {
          value: entry.value,
          configured: entry.configured === true,
        });
        const byKey = new Map(visible.map((choice, index) => [String(index), choice]));

        if (visible.length === 0) {
          // EVERY option is CONTRADICTED by the values this profile already holds — the one state in
          // which the manifest leaves nothing to choose. A required field is reported as a problem; an
          // optional one is simply skipped, so it cannot block the rest of the group from being saved.
          return {
            label,
            path: entry.path,
            field: {
              label,
              control: el("div", {
                class: "notice is-warning",
                text: "Every option of this variable is excluded by the values this profile already holds. Change those values first.",
              }),
              hint,
            },
            read: () =>
              entry.required === true
                ? { error: "every option is excluded by the values this profile already holds." }
                : { blank: true },
          };
        }

        // A stored selection is shown as itself. A REQUIRED enum with nothing stored starts on its first
        // eligible option, exactly as this dialog has always defaulted a required field — anything else
        // would make a required variable impossible to save.
        const selectedKey = current
          ? String(visible.indexOf(current))
          : entry.required === true
            ? "0"
            : "";
        const dropdown = createDropdown({
          label,
          options: visible.map((choice, index) => ({
            value: String(index),
            label: choice.label || displayLabel(choice.value),
          })),
          value: selectedKey,
          placeholder: "Choose a value",
        });
        dropdown.root.querySelector(".dd-label")?.remove();
        return {
          label,
          path: entry.path,
          field: {
            label,
            control: dropdown.root,
            hint: stale
              ? [hint, "This stored value is no longer one of the payload’s options — choose one to replace it."]
                  .filter(Boolean)
                  .join(" ")
              : hint,
          },
          read: () => {
            const choice = byKey.get(dropdown.value);
            // A value this payload no longer offers is NEVER written back: the profile keeps it until the
            // operator chooses one of the options, and the rest of the group still saves.
            if (choice?.stale === true) return { blank: true };
            return normalizeValue(entry, choice ? choice.value : "");
          },
        };
      }

      if (entry.type === "datetime") {
        // A DATETIME declaration is a SET OF DAYS, each with its own times. The custom IFY picker is the
        // control, at any nesting depth of the manifest, because the manifest's own `type` says so — the
        // page knows no variable name. Its value is the canonical `[{ date, times }]` list, and `read()`
        // still goes through `normalizeValue`, so the control cannot disagree with the declaration.
        const picker = createDatetimePicker({
          value: entry.configured ? entry.value : [],
          label,
          required: entry.required === true,
        });
        return {
          label,
          path: entry.path,
          field: {
            label,
            control: picker.root,
            hint: [hint, entry.required ? "At least one date is required." : ""]
              .filter(Boolean)
              .join(" "),
          },
          read: read(() => picker.value),
        };
      }

      if (entry.type === "boolean") {
        const dropdown = createDropdown({
          label,
          options: [
            ...(entry.required ? [] : [{ value: "", label: "— not set —" }]),
            { value: "true", label: "True" },
            { value: "false", label: "False" },
          ],
          value: entry.configured
            ? String(entry.value === true)
            : entry.required
              ? "true"
              : "",
        });
        dropdown.root.querySelector(".dd-label")?.remove();
        return {
          label,
          path: entry.path,
          field: { label, control: dropdown.root, hint },
          read: read(() => dropdown.value),
        };
      }

      if (entry.type === "number") {
        const field = input({
          type: "number",
          value: entry.configured ? String(entry.value) : "",
          placeholder: "0",
        });
        return {
          label,
          path: entry.path,
          field: { label, control: field, hint },
          read: read(() => field.value),
        };
      }

      if (entry.type === "array" || entry.type === "object") {
        const area = el("textarea", {
          class: "input",
          rows: "5",
          placeholder: entry.type === "array" ? "[]" : "{}",
        });
        area.style.fontFamily = "var(--font-mono)";
        area.style.fontSize = "12px";
        area.value = entry.configured
          ? JSON.stringify(entry.value, null, 2)
          : "";
        return {
          label,
          path: entry.path,
          field: { label, control: area, hint },
          read: read(() => area.value),
        };
      }

      const sensitive =
        SECRET_NAME.test(entry.path) || SECRET_NAME.test(entry.label ?? "");
      const field = input({
        type: sensitive ? "password" : "text",
        value: entry.configured ? String(entry.value) : "",
        placeholder: "Value",
      });
      field.autocomplete = sensitive ? "new-password" : "off";

      if (!sensitive) {
        return {
          label,
          path: entry.path,
          field: { label, control: field, hint },
          read: read(() => field.value),
        };
      }

      const toggle = el("button", {
        class: "btn btn-sm",
        type: "button",
        text: "Show",
        title: "Show the value",
        onclick: () => {
          const hidden = field.type === "password";
          field.type = hidden ? "text" : "password";
          toggle.textContent = hidden ? "Hide" : "Show";
          toggle.setAttribute("aria-pressed", hidden ? "true" : "false");
          field.focus();
        },
      });
      toggle.setAttribute("aria-pressed", "false");

      const row = el("div", { class: "field-row" }, field, toggle);
      return {
        label,
        path: entry.path,
        field: { label, control: row, hint },
        read: read(() => field.value),
      };
    }

    /**
     * Starts the Google consent screen for ONE profile — the Desktop flow.
     *
     * The server has already opened a temporary loopback listener for this attempt and recorded the
     * state against THIS profile, so the approval comes back to a port that belongs to this attempt and
     * can only be completed for this profile. This page never sees a token, a verifier or a port: the
     * window is opened with `noopener`, and the card is refreshed when this window regains focus (an
     * event, not a timer).
     */
    async function connectGoogle(profile) {
      const started = await api.post(
        `/api/profiles/${seg(profile.id)}/gmail/authorize`,
        {
          loginHint: profile.gmail ?? null,
        },
      );

      if (started?.ok !== true) {
        throw new Error(
          started?.message ?? "The Google authorization could not be started.",
        );
      }

      window.open(started.url, "_blank", "noopener,noreferrer");
      ok(
        "Google sign-in opened",
        "approve access in the new window — this card updates when you come back",
      );
    }

    /**
     * Revokes ONE profile's authorization at Google and forgets it locally, then re-reads that ONE card.
     *
     * Nothing else is touched: no message is deleted, no profile is removed, and the profile stays the
     * selected one — an authorization is not a selection.
     */
    async function disconnectGoogle(profile) {
      const confirmed = await confirmDelete({
        title: "Disconnect Google",
        what: `The Google authorization of “${profile.label || profile.id}”`,
        detail:
          "No message is deleted, no profile is removed, and no other profile is affected. This profile can be connected again at any time.",
        confirmLabel: "Disconnect",
      });
      if (!confirmed) return;

      const disconnected = await api.post(
        `/api/profiles/${seg(profile.id)}/gmail/disconnect`,
        {},
      );
      if (disconnected?.ok !== true)
        throw new Error(
          disconnected?.message ?? "The profile could not be disconnected.",
        );

      ok("Disconnected", profile.label || profile.id);

      // Repainted from what the server just confirmed, then re-read so the card states the whole truth.
      const previous = connectionOf(profile.id).connection ?? {};
      state.connections.set(profile.id, {
        status: "ready",
        connection: {
          ...previous,
          connected: false,
          reconnectRequired: false,
          email: null,
        },
      });
      paintAuth(profile.id);
      await loadConnections({ only: profile.id });
    }
    // ---- first paint ---------------------------------------------------------

    /**
     * A VIEW ANOTHER PAGE ASKED FOR IS OPENED ONCE, HERE.
     *
     * A session that completes its workflow asks for its profile's values, so the request is taken (and cleared),
     * the profile is selected in the ONE shared store, and the tab it names is activated BEFORE the panels paint —
     * no second viewer, and no risk of showing one profile's values under another's name.
     */
    const requested = typeof store.takeProfileView === "function" ? store.takeProfileView() : null;
    if (requested?.profileId) store.selectProfile(requested.profileId);
    select(requested?.tab === "variables" ? "variables" : "profiles");
    await renderProfilesTab();
    await renderVariablesTab();
    // Returning from Google's consent screen is what says a profile's authorization may have changed.
    watchReturn();
  },
};
