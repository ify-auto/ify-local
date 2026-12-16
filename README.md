# ify-local

The IFY local server — the application you run on your own machine.

It signs in to your IFY account, keeps your profiles, your proxies and the verified payload, and runs
the sessions in **the Google Chrome installed on this machine**: it launches the browser itself, one
persistent profile per session, and injects the payload before the page's own scripts run. Your own
Chrome windows, tabs and default profile are never touched.

| | |
|---|---|
| **Requirements** | Node.js 24+ · Google Chrome installed · a BLS access key |
| **Install** | `npm ci`, copy `.env.example` to `.env`, `npm start` |
| **Open** | <http://127.0.0.1:4319> |

## Requirements

| what | why |
|---|---|
| **Node.js 24 or newer** (`node -v`) | the server uses Node's built-in `node:sqlite`, and `playwright` drives Chrome |
| **Google Chrome, installed** | the server launches it with `channel: 'chrome'` — there is nothing to load or unpack |
| a **BLS access key** (`BLS-XXXX-XXXX-XXXX`) | issued for your IFY account; it is the only credential this client stores |
| a connection to the IFY main server | the key is checked there, and the payload and notifications come from it |

## Install

Download the repository (**Code → Download ZIP**) or clone it, then:

```bash
cd ify-local
npm ci                    # express, node-machine-id and ws — nothing else
cp .env.example .env      # Windows: copy .env.example .env
```

Open `.env` and set at least `MAIN_URL`:

| setting | default | what it is |
|---|---|---|
| `MAIN_URL` | `http://127.0.0.1:3000` | the IFY main server this client works with |
| `LOCAL_HOST` | `127.0.0.1` | where the panel listens — loopback only, unless you deliberately change it |
| `LOCAL_PORT` | `4319` | the port the panel uses; change it if it is taken |
| `LOCAL_DATA_DIR` | `data/` | where your database, payloads and log are kept |
| `LOCAL_DB` | `<data>/ify-local.db` | the database file, if you want it elsewhere |
| `LOCAL_LOG_FILE` | on | `0` keeps the log on the console instead of a file |

## Start it

```bash
npm start
```

Then open <http://127.0.0.1:4319> (or the `LOCAL_PORT` you chose). Leave the window open while you work —
sessions and the browsers they launched stop when the server does. `Ctrl+C` stops it.

The runtime's version in the top bar, the sidebar footer and the Dashboard is the one in
`package.json` — the manifest **engine** version — read from that file, never written into the panel.

## Sign in

The first screen asks for your **BLS access key**. It is checked against the IFY main server, then stored
locally so the next start signs in by itself. The key is never written to a log or a URL, and the
**Sign out** button in the panel removes it from this machine.

If the key is refused, nothing opens: the panel says why, in the server's own words, instead of showing a
half-working interface.

## The pages

| page | what you do there |
|---|---|
| **Dashboard** | what the client is doing right now: the connection, the active payload, the sessions |
| **Payload** | the release downloaded from the main server, verified, and stored locally; it is chosen by the server, never by hand |
| **Profiles** | the profiles the payload works on, with their declared variables |
| **Sessions** | **New session** → a profile, how many sessions, and whether each gets a proxy; each card has **Start** / **Stop** / **Delete**, and its **Browser** row says whether that session's Chrome is up. Several sessions in one go become ONE compact **group** card above the gallery — **Start** / **Stop** / **Delete** / **Manage** — and **Manage** opens every child in a full-screen view, by status |
| **Proxies** | the shared proxy pool: choose the FORMAT of your list, paste it, and **Replace proxy pool**; each card has **Remove**, and the panel has **Remove all** |
| **Notifications** | messages from the main server |
| **Account** | two tabs: **Status** (the account this client acts for, the Gmail accounts connected to it, and the connection to the main server — the key itself is never shown) and **OAuth** (configure Google OAuth once with **Configure OAuth**, then add or remove audience accounts) |

The interface's own rules — the sign-in gate, the shell, the seven pages, the dialog stack, the card
gallery, the wording and the design tokens — are specified in
[`docs/ui-contract.md`](docs/ui-contract.md).

## First run

1. **Payload** — make sure the active release has been downloaded and verified. A fresh installation
   fetches it by itself once the account is confirmed; if the page is empty, the server has no active
   release for your account yet.
2. **Profiles** — add the profile the payload will work on and fill in its variables. One profile is one
   set of values; a session runs exactly one.
3. **Proxies** *(optional)* — choose the **format** of your data first, then paste the complete list into
   the textarea, one proxy per line. The selector offers the shapes this client actually parses, and the
   textarea shows an example of the chosen one:

   | Format | Example |
   |---|---|
   | `host:port:user:pass` | `gate.example.test:8080:operator:secret` |
   | `host:port@user:pass` | `gate.example.test:8080@operator:secret` |
   | `scheme://host:port:user:pass` | `http://gate.example.test:8080:operator:secret` |
   | `scheme://user:pass@host:port` | `http://operator:secret@gate.example.test:8080` |
   | `scheme://host:port@user:pass` | `socks5://gate.example.test:1080@operator:secret` |
   | `user:pass@host:port` | `operator:secret@gate.example.test:8080` |
   | `host:port` | `gate.example.test:8080` |

   **The server reads every line in exactly the shape you selected** — it never guesses — so a line written
   differently is refused with its number and a reason, and nothing is written. In the `user:pass@…` shapes
   the credentials are URL-decoded (`p%40ss` is `p@ss`); in the colon shapes a field is literal. A
   `host:port@user:pass` splits at the first `@` (so a password may contain more), a `user:pass@host:port`
   splits at the last one. A scheme in the selected shape is **kept** on the record (`socks5://…` stays
   socks5); the shapes without one mean `http`.

   Pressing **Replace proxy pool** checks the list first, asks for confirmation (naming the format it was
   read as), and then **replaces** the stored pool (nothing is merged, and there is **no limit** on how many
   proxies you may paste — a file or a list is stored whole or not at all).

   **Removing** is explicit: **Remove** on a card takes that one proxy, **Remove all** takes the pool. Both
   ask first, both state what they remove, and both are refused while a run is in flight — a payload's
   egress is never deleted underneath it. A removed proxy a session still references keeps that session's
   assignment; the session refuses to start until it is given another. There is no "default proxy" action
   any more: a session's own egress is chosen on its card, and a payload rotates through
   `actions / proxy / rotation`.
4. **Sessions** — **New session**: choose the profile, give it a label, choose **how many sessions** and
   whether each of them **includes a proxy**. **Start** launches that session's Chrome on its own profile
   directory (under `data/chrome-profiles/<SESSION-ID>`), and the payload does the work. **Stop** closes the
   browser and **keeps its data**, so the next start is already signed in; **Delete** removes the session and
   its profile directory. No other window of yours is ever touched.

   **The dialog opens on the batch defaults**: proxies **included** (one distinct proxy per session, reserved by
   the server) and the browser **headless**. Both are defaults, not rules — switch to **No proxy** and/or
   **Headed** and the creation honours it exactly. **There is no maximum number of sessions**: type any whole
   number of 1 or more, and that is what will be created — never a silently smaller batch. The server validates
   the count itself (a fraction, zero, a negative or a word is refused by name) and the pool is the only limit
   that can refuse a request: not enough free proxies is an `insufficient_proxies` refusal carrying the
   *requested / available* numbers, and nothing is created.

   **One click can create several.** More than one session becomes ONE **group**: a COMPACT parent card above
   the gallery (Sessions · Running · Idle · Stopped · Failed · Profile · Proxy) with exactly five actions —
   **Start**, **Stop**, **Delete**, **Manage**, **Open**. The parent owns no browser, no proxy and no run: it is a
   grouping, and its numbers are always derived from its children, so it cannot claim a state they contradict.
   It survives a page refresh, a navigation and a restart.

   **Start** and **Stop** act on every child AT ONCE (the request answers immediately and each child reports
   itself), **Delete** stops the children first and only then removes them and the parent — a child that cannot
   be stopped aborts the delete, so no orphan is ever left behind — and **Manage** opens a full-screen view of
   the group's children, categorised by the state their run reached (Running · Idle · Stopped · Failed ·
   Completed) and paginated with the same card gallery as the page. Individual children keep their own card,
   their own actions and their own **proxy rotation**, which is asked for by the payload.

   **A rotation does not interrupt anything.** The payload asks (`actions / proxy / rotation`) and the
   browser's egress moves under it: the session is not stopped or restarted, a **headed window stays open**,
   and the page that asked keeps running — the next request leaves through the new proxy. A session with no
   browser simply records the choice for its next start.

   **Open shows the completed child's browser.** When one child has finished its whole workflow, **Open** puts
   THAT browser in a visible window — the same session, the same Chrome profile (so its cookies and sign-ins are
   exactly as they were), the same proxy, and its completed result still on record. Which child is the server's
   decision (its recorded winner, or the earliest completion when history left more than one); the button is only
   offered when such a child exists. One thing to know: Chromium cannot make a running headless browser grow a
   window, so Open performs a **controlled handoff** — it closes the headless browser and relaunches the same
   profile visibly, never two browsers on one profile, and never as a stop, a restart or a new session.

   **Dialogs stack.** Opening a child's confirmation (or any other dialog) from inside the full-screen Manage
   view puts it ON TOP: the Manage view stays mounted underneath with its category, its page and its scroll,
   Escape closes only the topmost dialog, and closing it returns you to exactly where you were. The Manage view
   itself closes only when you close it.

   **A proxy used by one child is never handed to another child of the same group.** The group keeps the list of
   the egresses it has spent (`session_group_proxies`), and every rotation of a child excludes that whole list —
   a spent proxy stays excluded even after it is released, and the list survives a restart. When nothing is left
   the rotation is refused with `no_available_proxy`.

   **When one child finishes its whole workflow successfully, the group is decided.** The winner is claimed
   atomically on the server (one winner, even if two children finish together), every other running child is
   stopped, and the winner's Profile window opens in the panel. A partial, stopped or failed run never triggers
   it, and a restart does not repeat it.

   **Proxies are chosen by the server, never by you.** With the include-proxy toggle on, the server reserves
   **one distinct proxy per child**, atomically, from the pool — so two sessions can never share an egress.
   If there are not enough free proxies, the creation is **refused as a whole** with the numbers
   (*requested / available*), and nothing is created: no parent, no children, no reservation. A start whose
   proxy cannot connect automatically moves that session to another free proxy (bounded, and never back to
   the one that failed); a refusal by the site itself is never retried through another address.

## Your data

Everything this client knows is in `LOCAL_DATA_DIR` (default `data/`, which is not version-controlled):

```
data/ify-local.db     the database: account, profiles, variables, proxies, sessions, notifications
data/payloads/        the downloaded, verified payload releases
data/*.log            the log
```

To back it up, stop the server and copy the folder. To start over, stop the server and delete it — the
next start creates an empty one. Nothing is uploaded anywhere: the only network calls are to your
`MAIN_URL` and to the sites a session opens.

## Update

```bash
# stop the server first (Ctrl+C)
git pull
npm ci
npm start
```

`data/` is untouched by an update. If you installed from a ZIP, download the new ZIP over the same folder
and run `npm ci` again.

## Uninstall

Stop the server, delete the folder. To remove everything, delete `data/` too — that also removes the
per-session Chrome profiles the server launched.

## Troubleshooting

| what you see | what to do |
|---|---|
| `EADDRINUSE` on start | another program owns the port: set `LOCAL_PORT` in `.env` and open the new address |
| the sign-in screen says it cannot reach the server | check `MAIN_URL`, and that the main server is running and reachable from this machine |
| a session fails to start with a browser error | Google Chrome must be installed on this machine: the server launches it with `channel: 'chrome'`. Close any leftover Chrome the server once started (`data/chrome-profiles/`) and start the session again |
| Chrome shows *“started debugging this browser”* | a payload is using the browser's debugging interface (a real file upload, a page the payload navigates). It is released as soon as the payload is done with it |
| a session stops on its own | the account or the profile lost authorization — reload the page: **Account** shows the current state |
| you want to see what happened | the log file in `data/`, or run with `LOCAL_LOG_FILE=0` to read it on the console |
