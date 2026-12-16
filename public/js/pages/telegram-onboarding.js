/**
 * THE TELEGRAM SETUP WIZARD — one guided modal, seven screens.
 *
 * WHAT THE USER DOES: copy a suggested username, create the bot in BotFather, paste its token, open
 * the bot, press Start, press Finish. WHAT IFY DOES: everything else — validation, sealing, branding,
 * the profile photo, chat capture and the final test message.
 *
 * THE TOKEN NEVER LEAVES THE FIELD. It is read once when Connect is pressed, sent over the local API,
 * and the input is cleared before the answer arrives. It is never put in module state, storage, a
 * message, a toast or a DOM attribute. The server answers with a masked hint only.
 *
 * THE WAIT IS ONE IN-FLIGHT LONG POLL, not a page timer: each request asks the server to wait a few
 * seconds for the private `/start`; the loop stops when the modal closes or the step changes.
 */

import { api } from '../core/api.js';
import { el, button, badge, notice, spinner } from '../core/ui.js';
import { openModal } from '../core/dialog.js';
import { ok, failed } from '../core/notify.js';

const BOTFATHER_URL = 'https://t.me/BotFather';

/** The seven screens, as the progress strip spells them. */
const SCREENS = [
  { id: 1, label: 'Username' },
  { id: 2, label: 'Create bot' },
  { id: 3, label: 'Connect' },
  { id: 4, label: 'Branding' },
  { id: 5, label: 'Open bot' },
  { id: 6, label: 'Start' },
  { id: 7, label: 'Test' }
];

/** The branding operations, in the order they run. */
const BRAND_ORDER = ['name', 'description', 'shortDescription', 'photo', 'verify'];

/** Copies text with the clipboard API, falling back to a temporary selection. */
async function copyText(text) {
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    copied = false;
  }

  if (!copied) {
    const area = el('textarea', { value: text, readonly: 'readonly', 'aria-hidden': 'true' });
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      copied = document.execCommand('copy') === true;
    } catch {
      copied = false;
    }
    area.remove();
  }

  if (copied) ok('Copied', text);
  else failed('Copy', { message: 'Select the username and copy it by hand.' });
  return copied;
}

/** One short pause, used only between two failed wait requests. */
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Opens the wizard.
 *
 * @param {{ mode?: 'setup'|'branding', startAt?: number|null, onChanged?: () => void }} [options]
 * @returns {Promise<void>} resolves when the modal is open; the flow continues on its own.
 */
export async function openTelegramOnboarding({ mode = 'setup', startAt = null, onChanged = null } = {}) {
  /** The server's authoritative document (never a token). */
  let onboarding = null;
  let screen = startAt ?? 1;
  let closed = false;
  let message = null;
  let busy = false;
  let brandState = {};
  let brandingStarted = false;
  let waiting = null;
  let testingStarted = false;
  let waitRound = 0;
  let tokenField = null;

  const title = mode === 'branding' ? 'Update bot branding' : 'Set up Telegram';
  const desc =
    mode === 'branding'
      ? 'Re-apply the IFY name, description, short description, photo and verification to your connected bot.'
      : 'Create a bot once, paste its token, and let IFY configure the rest. Three minutes, no Telegram API settings.';

  const { body, footer, close } = openModal(title, {
    wide: true,
    iconName: 'send',
    desc,
    onClose: () => {
      closed = true;
      waitRound += 1;
      if (tokenField) tokenField.value = '';
      onChanged?.();
    }
  });

  /** The progress strip: a number, a label and the current/done state. */
  function progressStrip() {
    return el(
      'ol',
      { class: 'wizard-steps', 'aria-label': 'Setup progress' },
      SCREENS.map((entry) =>
        el(
          'li',
          {
            class: `wizard-step${entry.id === screen ? ' is-current' : ''}${entry.id < screen ? ' is-done' : ''}`,
            'aria-current': entry.id === screen ? 'step' : null
          },
          el('span', { class: 'wizard-step-number', text: entry.id < screen ? '✓' : String(entry.id) }),
          el('span', { class: 'wizard-step-label', text: entry.label })
        )
      )
    );
  }

  /** Replaces the modal body and footer for the CURRENT screen. */
  function render() {
    if (closed) return;
    const children = [progressStrip(), message ? notice(message.text, message.tone) : null];

    if (!onboarding) {
      children.push(el('div', { class: 'wizard-loading' }, spinner({ label: 'Reading setup state' }), el('p', { class: 'state-msg', text: 'Reading your Telegram setup…' })));
    } else if (screen === 1) children.push(screenUsername());
    else if (screen === 2) children.push(screenInstructions());
    else if (screen === 3) children.push(screenToken());
    else if (screen === 4) children.push(screenBranding());
    else if (screen === 5) children.push(screenOpenBot());
    else if (screen === 6) children.push(screenWaiting());
    else children.push(screenTest());

    body.replaceChildren(el('div', { class: 'telegram-wizard' }, ...children));
    footer.replaceChildren(actionsFor());
  }


  /** The footer for the current screen: Close, Back, and one primary action. */
  function actionsFor() {
    const actions = [el('button', { class: 'btn', type: 'button', text: 'Close', onclick: () => close() })];

    if (screen > 1 && mode === 'setup') {
      actions.push(
        el('button', {
          class: 'btn',
          type: 'button',
          text: 'Back',
          disabled: busy || screen === 7,
          onclick: () => goBack()
        })
      );
    }

    actions.push(el('span', { class: 'modal-actions-spacer' }));

    let primary = null;
    if (!onboarding) {
      primary = null;
    } else if (screen === 1) {
      primary = button('Continue', { kind: 'primary', onclick: () => go(2) });
    } else if (screen === 2) {
      primary = button('I created the bot', { kind: 'primary', onclick: () => go(3) });
    } else if (screen === 3) {
      primary = button('Connect bot', {
        kind: 'primary',
        onclick: () => connectBot(),
        disabled: busy
      });
    } else if (screen === 4) {
      primary = button(mode === 'branding' ? (onboarding.branding.complete ? 'Done' : 'Apply branding') : 'Continue', {
        kind: 'primary',
        disabled: busy || !onboarding.branding.complete,
        onclick: () => {
          if (mode === 'branding' && onboarding.branding.complete) {
            close();
            onChanged?.();
          } else if (mode !== 'branding') {
            go(5);
          }
        }
      });
    } else if (screen === 5) {
      primary = button('I pressed Start', { kind: 'primary', onclick: () => beginWaiting() });
    } else if (screen === 6) {
      primary = button('Check now', {
        kind: 'primary',
        disabled: busy,
        onclick: async () => {
          await checkOnce();
        }
      });
    } else if (screen === 7) {
      primary = onboarding.completed
        ? button('Finish', { kind: 'primary', onclick: () => { close(); onChanged?.(); } })
        : button('Test again', { kind: 'primary', disabled: busy, onclick: () => runTest() });
    }

    if (primary) actions.push(primary);
    return el('div', { class: 'modal-actions' }, ...actions);
  }

  /** The username screen: the suggestion, a copy control and a regenerate control. */
  function screenUsername() {
    const username = onboarding.suggestedUsername ?? '';
    return el(
      'section',
      { class: 'wizard-section' },
      el('h3', { class: 'wizard-title', text: 'Your bot needs a username' }),
      el('p', {
        class: 'wizard-text',
        text: 'Telegram bots are addressed by a username ending in “bot”. This one is suggested for you, and it contains exactly eight digits.'
      }),
      el(
        'div',
        { class: 'wizard-username' },
        el('code', { class: 'wizard-username-value mono', text: username ? `@${username}` : 'Generating…' }),
        button('Copy', {
          size: 'sm',
          iconName: 'copy',
          disabled: !username,
          onclick: () => copyText(username)
        })
      ),
      el(
        'div',
        { class: 'form-actions' },
        button('Generate another', {
          size: 'sm',
          iconName: 'refresh',
          disabled: busy,
          onclick: () => regenerate()
        })
      ),
      notice(
        'This is a suggestion, not a reservation. BotFather checks availability when you create the bot; if it is taken, generate another and try again.',
        'info'
      )
    );
  }

  /** BotFather instructions, with a link that opens Telegram and the exact steps. */
  function screenInstructions() {
    const username = onboarding.suggestedUsername ?? '';
    const step = (text) => el('li', { text });

    return el(
      'section',
      { class: 'wizard-section' },
      el('h3', { class: 'wizard-title', text: 'Create your bot in BotFather' }),
      el(
        'a',
        { class: 'btn btn-primary wizard-link', href: BOTFATHER_URL, target: '_blank', rel: 'noopener noreferrer' },
        'Open BotFather in Telegram'
      ),
      el(
        'ol',
        { class: 'wizard-playbook' },
        step('Open BotFather using the button above.'),
        step('Press Start if this is your first interaction with BotFather.'),
        step('Send the command /newbot.'),
        step('When BotFather asks for a bot display name, enter “IFY Notifications”.'),
        step('When it asks for a username, copy the suggested username below and paste it into BotFather.'),
        step('Wait for BotFather to confirm that the bot was created.')
      ),
      el(
        'div',
        { class: 'wizard-username' },
        el('code', { class: 'wizard-username-value mono', text: username ? `@${username}` : '' }),
        button('Copy', { size: 'sm', iconName: 'copy', disabled: !username, onclick: () => copyText(username) })
      ),
      el(
        'div',
        { class: 'form-actions' },
        button('Username unavailable? Generate another', {
          size: 'sm',
          iconName: 'refresh',
          disabled: busy,
          onclick: () => regenerate(2)
        })
      ),
      el(
        'dl',
        { class: 'record-fields wizard-terms' },
        el('dt', { text: 'Display name' }),
        el('dd', { text: 'The name people see in Telegram. Enter “IFY Notifications”.' }),
        el('dt', { text: 'Username' }),
        el('dd', { text: 'The unique @name of the bot. Paste the suggested ify_########_bot value.' })
      ),
      notice(
        'If BotFather says the username is unavailable, come back, generate another and create the bot with that one.',
        'warning'
      )
    );
  }


  /** The token screen: paste, reveal, connect. The value is cleared the moment it is sent. */
  function screenToken() {
    const field = el('input', {
      class: 'input mono',
      id: 'telegram-onboarding-token',
      type: 'password',
      placeholder: '123456789:AA…',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: 'false',
      'aria-describedby': 'telegram-onboarding-token-hint'
    });
    tokenField = field;

    const reveal = button('Show', {
      size: 'sm',
      type: 'button',
      onclick: () => {
        const shown = field.type === 'text';
        field.type = shown ? 'password' : 'text';
        reveal.querySelector('.btn-label').textContent = shown ? 'Show' : 'Hide';
      }
    });

    const serverError = onboarding.error?.step === 'token' ? onboarding.error.message : null;

    return el(
      'section',
      { class: 'wizard-section' },
      el('h3', { class: 'wizard-title', text: 'Connect your bot to IFY' }),
      el('p', {
        class: 'wizard-text',
        text: 'BotFather shows an HTTP API token after creating the bot. Copy it and paste it below. IFY will connect and configure the bot for you.'
      }),
      el(
        'div',
        { class: 'field' },
        el('label', { for: 'telegram-onboarding-token', text: 'Bot token' }),
        el('div', { class: 'wizard-token-row' }, field, reveal),
        el(
          'p',
          { class: 'field-hint', id: 'telegram-onboarding-token-hint' },
          onboarding.tokenMasked
            ? `A token is already stored on this machine as ${onboarding.tokenMasked}. Paste a new one only to replace it.`
            : 'The token is sent to your local server, sealed on this machine, and never returned to this page.'
        )
      ),
      busy
        ? el(
            'div',
            { class: 'wizard-waiting', role: 'status' },
            spinner({ label: 'Checking the bot token' }),
            el('p', { class: 'wizard-text', text: 'Checking the token with Telegram…' })
          )
        : null,
      serverError ? notice(serverError, 'error') : null,
      notice(
        'The token is the bot’s password. Do not share it. IFY never shows it again after this step.',
        'info'
      )
    );
  }

  /** The branding screen: one line per operation, each with its real outcome. */
  function screenBranding() {
    const rows = [
      {
        id: 'validate',
        label: 'Validating bot',
        status: onboarding.steps.validate?.ok === true ? 'done' : onboarding.steps.validate?.ok === false ? 'failed' : 'pending',
        detail: onboarding.steps.validate?.message ?? ''
      },
      ...BRAND_ORDER.map((id) => {
        const step = onboarding.steps[id];
        const status =
          brandState[id] === 'running'
            ? 'running'
            : step?.ok === true
              ? 'done'
              : step?.ok === false
                ? 'failed'
                : brandState[id] === 'failed'
                  ? 'failed'
                  : 'pending';
        return {
          id,
          label:
            id === 'name'
              ? 'Setting bot name'
              : id === 'description'
                ? 'Setting description'
                : id === 'shortDescription'
                  ? 'Setting short description'
                  : id === 'photo'
                    ? 'Uploading profile photo'
                    : 'Verifying bot profile',
          status,
          detail: step?.message ?? ''
        };
      })
    ];

    const tone = { done: 'success', running: 'warning', failed: 'danger', pending: 'idle' };
    const word = { done: 'Done', running: 'Working…', failed: 'Failed', pending: 'Waiting' };

    return el(
      'section',
      { class: 'wizard-section' },
      el('h3', { class: 'wizard-title', text: 'IFY is branding your bot' }),
      el('p', {
        class: 'wizard-text',
        text: 'This is applied through Telegram’s official Bot API. Each step is verified separately, and a failure can be retried without repeating the successful ones.'
      }),
      el(
        'div',
        { class: 'wizard-checklist' },
        rows.map((row) =>
          el(
            'div',
            { class: `wizard-check is-${row.status}` },
            el('span', { class: 'wizard-check-icon', 'aria-hidden': 'true' }, row.status === 'running' ? spinner({ size: 'sm' }) : row.status === 'done' ? '✓' : row.status === 'failed' ? '!' : '•'),
            el(
              'span',
              { class: 'wizard-check-text' },
              el('span', { class: 'wizard-check-label', text: row.label }),
              row.detail ? el('span', { class: 'wizard-check-detail', text: row.detail }) : null
            ),
            badge(word[row.status], { tone: tone[row.status] })
          )
        )
      ),
      onboarding.branding.failed.length > 0
        ? el(
            'div',
            { class: 'form-actions' },
            button('Retry failed steps', {
              kind: 'primary',
              size: 'sm',
              disabled: busy,
              onclick: () => runBranding(true)
            }),
            button('Re-apply everything', {
              size: 'sm',
              disabled: busy,
              onclick: () => runBranding(false, true)
            })
          )
        : null,
      onboarding.branding.complete
        ? notice(
            mode === 'branding'
              ? 'The IFY branding is applied and verified.'
              : 'Branding is complete. Next, open the bot and press Start.',
            'success'
          )
        : null
    );
  }


  /** The bot as the user will see it, with the deep link built from the username Telegram reported. */
  function screenOpenBot() {
    const username = onboarding.bot.username ?? '';
    const link = onboarding.bot.link ?? (username ? `https://t.me/${username}` : null);

    return el(
      'section',
      { class: 'wizard-section' },
      el('h3', { class: 'wizard-title', text: 'Start your Telegram bot' }),
      el(
        'div',
        { class: 'wizard-bot' },
        el('img', {
          class: 'wizard-bot-photo',
          src: onboarding.profile.photo,
          alt: 'IFY bot profile photo',
          width: '64',
          height: '64'
        }),
        el(
          'div',
          { class: 'wizard-bot-identity' },
          el('span', { class: 'wizard-bot-name', text: onboarding.bot.name ?? onboarding.profile.name }),
          el('span', { class: 'wizard-bot-username mono', text: username ? `@${username}` : 'Username unavailable' })
        )
      ),
      link
        ? el(
            'a',
            { class: 'btn btn-primary wizard-link', href: link, target: '_blank', rel: 'noopener noreferrer' },
            'Open Telegram'
          )
        : notice('Telegram did not report a username, so the bot cannot be opened from here.', 'error'),
      el(
        'ol',
        { class: 'wizard-playbook' },
        el('li', { text: 'Click Open Telegram.' }),
        el('li', { text: 'Telegram opens your newly configured IFY bot.' }),
        el('li', { text: 'Press the Start button at the bottom of the chat.' }),
        el('li', { text: 'Return to IFY and press “I pressed Start”.' })
      ),
      notice(
        'A bot cannot message a person first. IFY waits until you press Start, then it captures this private chat automatically — you never type a chat id.',
        'info'
      )
    );
  }

  /** The waiting screen: an honest long poll, with a way to check again. */
  function screenWaiting() {
    const chat = onboarding.chat;
    return el(
      'section',
      { class: 'wizard-section' },
      el('h3', { class: 'wizard-title', text: chat ? 'Chat connected' : 'Waiting for you to start your IFY Telegram bot…' }),
      chat
        ? el(
            'div',
            { class: 'wizard-connected' },
            badge('Connected', { tone: 'success' }),
            el('p', {
              class: 'wizard-text',
              text: 'Your Telegram bot is successfully connected to IFY.'
            })
          )
        : el(
            'div',
            { class: 'wizard-waiting', role: 'status' },
            spinner({ label: 'Waiting for Start' }),
            el('p', { class: 'wizard-text', text: 'Open the bot in Telegram and press Start. This screen notices as soon as Telegram delivers that message.' })
          ),
      chat
        ? el('p', { class: 'wizard-text', text: `${chat.title ?? 'Your chat'} · ${chat.type ?? 'private'}` })
        : notice(
            'Nothing is subscribed automatically: only the private chat that presses Start is linked. Group and channel messages are ignored.',
            'info'
          )
    );
  }

  /** The final test: one real message, and only Telegram's confirmation is success. */
  function screenTest() {
    const passed = onboarding.steps.test?.ok === true;
    const failedStep = onboarding.steps.test?.ok === false;

    return el(
      'section',
      { class: 'wizard-section' },
      el('h3', { class: 'wizard-title', text: passed ? 'Your bot is connected' : 'Final connection test' }),
      passed
        ? el(
            'div',
            { class: 'wizard-connected' },
            badge('Connected', { tone: 'success' }),
            el('p', { class: 'wizard-text', text: 'Your Telegram bot is successfully connected to IFY.' })
          )
        : el(
            'div',
            { class: 'wizard-waiting', role: 'status' },
            busy ? spinner({ label: 'Sending the test message' }) : null,
            el('p', {
              class: 'wizard-text',
              text: busy
                ? 'Sending one real message to your chat…'
                : 'IFY sends one real message and waits for Telegram to confirm it.'
            })
          ),
      failedStep ? notice(onboarding.steps.test?.message ?? 'The test message was not confirmed.', 'error') : null,
      el(
        'pre',
        { class: 'wizard-message mono' },
        'IFY NOTIFICATIONS\n\nYour Telegram bot is successfully connected!\n\nYour IFY local server is ready to send you\nautomation alerts and notifications.\n\nConnection: Active\nSource: IFY Local Server'
      ),
      onboarding.completed
        ? notice('Close this window to choose which events should send you a Telegram message.', 'success')
        : null
    );
  }


  /** Reads the authoritative state, then opens the screen the server says is current. */
  async function load() {
    try {
      const answer = await api.get('/api/telegram/onboarding');
      onboarding = answer.onboarding ?? null;

      if (mode === 'setup' && onboarding?.required === true && !onboarding.suggestedUsername) {
        const started = await api.post('/api/telegram/onboarding/start', {});
        if (started?.ok === true) onboarding = started.onboarding;
      }

      // A LEGACY TOKEN MAY HAVE NO RECORDED USERNAME. Ask Telegram once, rather than showing a bot that
      // cannot be opened; this changes nothing about the token or the chat.
      if (mode === 'setup' && onboarding?.tokenReadable === true && !onboarding.bot?.username) {
        const refreshed = await api.post('/api/telegram/bot/refresh');
        if (refreshed?.ok === true) onboarding = refreshed.onboarding ?? onboarding;
      }

      screen = startAt ?? (mode === 'branding' ? 4 : (onboarding?.screen ?? 1));
      message = null;
    } catch (error) {
      message = { text: error?.message || 'The Telegram setup state could not be read.', tone: 'error' };
    }
    render();
    afterRender();
  }

  /** Runs the one action a screen owns as soon as it is shown. */
  function afterRender() {
    if (!onboarding || closed) return;

    if (screen === 3) tokenField?.focus?.();

    if (
      screen === 4 &&
      !brandingStarted &&
      onboarding.steps.validate?.ok === true &&
      !onboarding.branding.complete
    ) {
      brandingStarted = true;
      void runBranding(false, mode === 'branding');
    }

    if (screen === 6 && waiting === null) void startWaitLoop();
    if (screen === 7 && !testingStarted && onboarding.chat && !onboarding.completed) void runTest();
  }

  /** Asks the server for another suggestion (only before a token is stored). */
  async function regenerate(nextScreen = 1) {
    if (busy) return;
    busy = true;
    render();
    try {
      const answer = await api.post('/api/telegram/onboarding/start', { regenerate: true });
      if (answer?.ok !== true) {
        message = { text: answer?.message ?? 'A new username could not be generated.', tone: 'error' };
        return;
      }
      onboarding = answer.onboarding;
      if (nextScreen !== 1) {
        const stepped = await api.post('/api/telegram/onboarding/step', { screen: nextScreen });
        if (stepped?.ok === true) onboarding = stepped.onboarding;
      }
      screen = nextScreen;
      message = null;
    } catch (error) {
      message = { text: error?.message || 'A new username could not be generated.', tone: 'error' };
    } finally {
      busy = false;
      render();
    }
  }

  /**
   * Sends the token once.
   *
   * The field is cleared BEFORE the awaiting request resolves, so the value is not in the page after
   * submission — not in module state, storage, a closure that survives, or a rendered attribute.
   */
  async function connectBot() {
    if (busy || !tokenField) return;
    const token = tokenField.value.trim();
    tokenField.value = '';
    if (!token) {
      message = { text: 'Paste the bot token BotFather gave you.', tone: 'error' };
      render();
      return;
    }

    busy = true;
    message = null;
    render();
    try {
      const answer = await api.post('/api/telegram/onboarding/token', { token });
      onboarding = answer.onboarding ?? onboarding;
      if (answer?.ok !== true) {
        screen = 3;
        message = { text: answer?.message ?? 'Telegram did not accept this bot token.', tone: 'error' };
      } else {
        screen = 4;
        brandingStarted = false;
        message = null;
      }
    } catch (error) {
      screen = 3;
      message = { text: error?.message || 'The bot token could not be checked.', tone: 'error' };
    } finally {
      busy = false;
      render();
      afterRender();
    }
  }

  /** Persists the screen and repaints. */
  async function go(next) {
    if (busy) return;
    busy = true;
    try {
      const answer = await api.post('/api/telegram/onboarding/step', { screen: next });
      if (answer?.ok !== true) {
        message = { text: answer?.message ?? 'That step is not available yet.', tone: 'error' };
        return;
      }
      onboarding = answer.onboarding ?? onboarding;
      screen = mode === 'branding' ? 4 : (onboarding.screen ?? next);
      message = null;
    } catch (error) {
      message = { text: error?.message || 'The setup step could not be saved.', tone: 'error' };
    } finally {
      busy = false;
      render();
      afterRender();
    }
  }

  /** Back never needs the server's permission to be *asked* for, but the server still records it. */
  function goBack() {
    if (screen <= 1) return;
    if (screen === 6) waitRound += 1;
    void go(screen - 1);
  }

  /** Enters the waiting screen; the long poll starts as soon as it is rendered. */
  function beginWaiting() {
    if (busy) return;
    void go(6);
  }


  /**
   * Applies the brand one OPERATION AT A TIME.
   *
   * Sending one step per request is what makes the progress list real: each line changes when the
   * server records that operation's own answer. A retry asks only for the failed operations, so a
   * successful name is never written twice by accident.
   */
  async function runBranding(failedOnly = false, force = false) {
    if (busy || !onboarding) return;
    busy = true;
    brandingStarted = true;
    message = null;

    const ids = force
      ? BRAND_ORDER
      : failedOnly
        ? BRAND_ORDER.filter((id) => onboarding.steps[id]?.ok !== true)
        : BRAND_ORDER;

    try {
      for (const id of ids) {
        if (closed) return;
        brandState[id] = 'running';
        render();

        try {
          const answer = await api.post('/api/telegram/onboarding/brand', { step: id, force });
          onboarding = answer.onboarding ?? onboarding;
          if (answer?.ok !== true && answer?.failed?.includes?.(id)) {
            message = {
              text: answer.results?.[id]?.message || 'Telegram did not accept this branding step.',
              tone: 'warning'
            };
          }
        } catch (error) {
          message = { text: error?.message || 'The branding step could not be completed.', tone: 'error' };
        }

        brandState[id] = onboarding.steps[id]?.ok === true ? 'done' : 'failed';
        render();
      }

      if (onboarding.branding.complete && mode !== 'branding') {
        message = null;
        screen = 5;
        return;
      }
    } finally {
      busy = false;
      render();
      afterRender();
    }
  }

  /** One long poll through the server, repeated only while this screen is open. */
  async function startWaitLoop() {
    if (waiting !== null || closed) return;
    const round = (waitRound += 1);

    const task = (async () => {
      while (!closed && waitRound === round && screen === 6) {
        let answer = null;
        try {
          answer = await api.post('/api/telegram/onboarding/wait', { timeout: 5 });
        } catch {
          if (closed || waitRound !== round || screen !== 6) return;
          message = { text: 'The local server did not answer. Still waiting…', tone: 'warning' };
          render();
          await pause(1500);
          continue;
        }

        if (closed || waitRound !== round || screen !== 6) return;
        onboarding = answer.onboarding ?? onboarding;

        if (answer?.connected === true) {
          message = null;
          screen = 7;
          render();
          afterRender();
          return;
        }

        if (answer?.ok !== true) {
          message = { text: answer?.message ?? 'Telegram could not be read. Still waiting…', tone: 'warning' };
          render();
          await pause(1500);
        }
      }
    })();

    waiting = task;
    try {
      await task;
    } finally {
      if (waiting === task) waiting = null;
    }
  }

  /** A manual check that stops the current loop, asks once, then resumes waiting if needed. */
  async function checkNow() {
    if (busy) return;
    waitRound += 1;
    busy = true;
    try {
      const answer = await api.post('/api/telegram/onboarding/wait', { timeout: 5 });
      onboarding = answer.onboarding ?? onboarding;
      if (answer?.connected === true) {
        message = null;
        screen = 7;
      } else if (answer?.ok !== true) {
        message = { text: answer?.message ?? 'Telegram could not be read.', tone: 'warning' };
      } else {
        message = { text: 'Still waiting for the Start button in Telegram…', tone: 'info' };
      }
    } catch (error) {
      message = { text: error?.message || 'The local server did not answer.', tone: 'error' };
    } finally {
      busy = false;
      render();
      afterRender();
    }
  }

  /** Sends the final message once and reports Telegram's answer. */
  async function runTest() {
    if (busy) return;
    busy = true;
    testingStarted = true;
    render();

    try {
      const answer = await api.post('/api/telegram/onboarding/test');
      onboarding = answer.onboarding ?? onboarding;
      message = answer?.ok === true
        ? { text: answer.message ?? 'Telegram confirmed delivery.', tone: 'success' }
        : { text: answer?.message ?? 'Telegram did not confirm the test message.', tone: 'error' };
      onChanged?.();
    } catch (error) {
      message = { text: error?.message || 'The test message could not be sent.', tone: 'error' };
    } finally {
      busy = false;
      render();
    }
  }

  // The modal is open immediately; the state is read in the background so a click never waits on a
  // network answer before anything is visible.
  render();
  await load();
}
