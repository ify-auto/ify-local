/**
 * Unit test: THE NOTIFICATIONS PAGE'S TWO TABS AND THE TELEGRAM EXPERIENCE, as source contracts.
 *
 * It pins the SHAPE the task requires: two tabs, the shared pagination on both, the inbox unchanged,
 * the five management sections, the seven-screen wizard, token secrecy, and every route registered.
 *
 * Run with: node test/unit/telegram-page.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let pass = 0;
let fail = 0;
const check = (condition, label, detail = '') => {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${label}`);
  } else {
    fail += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
};
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

const page = codeOf(read('public/js/pages/notifications.js'));
const panel = codeOf(read('public/js/pages/telegram-panel.js'));
const wizard = codeOf(read('public/js/pages/telegram-onboarding.js'));
const server = read('src/server.js');

// ------------------------------------------------------------------ [1] two tabs, and only two
section(1, 'the Notifications page has exactly two tabs: Notifications and Telegram');

check(/import\s*\{[^}]*createTabs[^}]*\}\s*from\s*'\.\.\/components\/tabs\.js'/.test(page), 'it uses the shared tab component');
check(/createTabs\(/.test(page), 'and builds its tabs with it');

const tabsBlock = page.slice(page.indexOf('const TABS'), page.indexOf('];', page.indexOf('const TABS')));
const ids = [...tabsBlock.matchAll(/id:\s*'([^']+)'/g)].map((match) => match[1]);
const titles = [...tabsBlock.matchAll(/title:\s*'([^']+)'/g)].map((match) => match[1]);
check(ids.length === 2 && ids.join(',') === 'notifications,telegram', 'there are exactly two tabs', ids.join(','));
check(titles.join(',') === 'Notifications,Telegram', 'named Notifications and Telegram', titles.join(','));
check(/initial:\s*'notifications'/.test(page), 'Notifications opens by default');

// ------------------------------------------------------------------ [2] the shared pagination
section(2, 'both tabs reuse the shared pagination implementation');

check(/pageOf\(items, page, PAGE_SIZE\)/.test(page), 'the inbox slices its dataset with the shared arithmetic');
check(/pagination\(\{/.test(page), 'and draws the shared control');
check(panel.includes('/components/pagination.js'), 'the Telegram tab imports the same component');
check((panel.match(/pagination\(\{/g) ?? []).length >= 2, 'it paginates its events AND its delivery history');
check(!/function pagination|class Paginat/.test(page + panel), 'no page defines a second pager');

// ------------------------------------------------------------- [3] the inbox is unchanged
section(3, 'the existing in-app notification system is preserved');

check(/from '\.\.\/core\/notifications\.js'/.test(page), 'the page still uses the global notification center');
check(/subscribe\(/.test(page), 'it still subscribes to first-save receipts');
check(/api\.get\('\/api\/notifications'\)/.test(page), 'it still reads the existing inbox');
check(/api\.post\('\/api\/notifications\/read'/.test(page), 'it still marks what it displays read');
check(/api\.del\(`\/api\/notifications\/\$\{encodeURIComponent/.test(page), 'it still removes one notification');
check(/api\.del\('\/api\/notifications'\)/.test(page), 'it still clears the inbox');
check(/cardShell\(/.test(page) && /notification-card/.test(page), 'the cards are still the shared card shell');
check(/View data/.test(page) && /Remove/.test(page), 'the existing actions are preserved');
check(/24 hours/.test(page), 'the 24-hour window is still stated');


// ------------------------------------------------------- [4] the management interface
section(4, 'the Telegram tab offers Bot Profile, Chat Configuration, Notification Settings, Bot Management');

for (const title of ['Bot Profile', 'Chat Configuration', 'Notification Settings', 'Bot Management', 'Delivery Activity']) {
  check(panel.includes(`title: '${title}'`), `the ${title} section exists`);
}

check(panel.includes('telegram-profile-photo'), 'the bot profile photo is shown');
check(panel.includes('@${username}'), 'the bot username is shown');
check(panel.includes("el('dt', { text: 'Chat ID' })"), 'the connected chat id is shown');
check(panel.includes('Test connection'), 'the connection test is offered');
check(panel.includes('Disconnect bot'), 'the bot can be disconnected');
check(panel.includes('Update branding'), 'branding can be updated');
check(panel.includes('Refresh information'), 'the bot identity can be refreshed');
check(panel.includes('Resume setup') && panel.includes('Set up Telegram'), 'setup can be resumed later');
check(/selectRow\(/.test(panel), 'each event is a shared selectable row');
check(!/slots|book|'actions'/.test(panel), 'no event name is hardcoded in the page');
check(!/type:\s*'password'/.test(panel), 'management never shows a token field');
check(!/chatInput|telegram-chat-id/.test(panel), 'there is NO chat-id field: the server finds the chat');
check(!/from '\.\.\/core\/notifications\.js'/.test(panel), 'the Telegram tab never reads the in-app notification stream');

// -------------------------------------------------------------- [5] the setup wizard
section(5, 'the first-time wizard guides username, BotFather, token, branding, Start and test');

check(wizard.includes("from '../core/dialog.js'"), 'the wizard uses the shared dialog module');
check(wizard.includes('openModal('), 'and its ONE modal implementation');
check(wizard.includes('https://t.me/BotFather'), 'BotFather is linked directly');
check(wizard.includes('Open BotFather in Telegram'), 'with a visible button');
check(wizard.includes('/newbot'), 'and the /newbot command is stated');
check(wizard.includes('Display name') && wizard.includes('Username'), 'display name and username are distinguished');
check(wizard.includes("type: 'password'"), 'the token is a password field');
check(wizard.includes("field.type = shown ? 'password' : 'text'"), 'with a show/hide control');
check(wizard.includes("tokenField.value = ''"), 'the token field is cleared on submit');
check(wizard.includes('navigator.clipboard.writeText'), 'the username can be copied');
check(wizard.includes('Generate another'), 'the username can be regenerated');
check(wizard.includes('Setting bot name') && wizard.includes('Uploading profile photo'), 'branding progress is itemised');
check(wizard.includes('Verifying bot profile'), 'and the profile is verified');
check(wizard.includes('Retry failed steps'), 'a failed branding step can be retried');
check(wizard.includes('Waiting for you to start your IFY Telegram bot'), 'the waiting state is explicit');
check(wizard.includes("badge('Connected'"), 'and Connected is a badge with a word');
check(wizard.includes('https://t.me/${username}'), 'the deep link is built from Telegram\'s username');
check(wizard.includes('/api/telegram/onboarding/test'), 'the final test is a real server action');
check(!/localStorage|sessionStorage/.test(panel + wizard), 'no token or progress is stored in browser storage');
check(!/Math\.random/.test(wizard), 'the username is generated by the server, never the page');
check(!/onboarding\.token(?!Masked)/.test(wizard), 'the token is never kept in frontend state');


// -------------------------------------------------------------- [6] the routes exist
section(6, 'src/server.js registers every Telegram route the pages name');

for (const route of [
  "'/api/telegram'",
  "'/api/telegram/events'",
  "'/api/telegram/test'",
  "'/api/telegram/deliveries'",
  "'/api/telegram/chat'",
  "'/api/telegram/onboarding'",
  "'/api/telegram/onboarding/start'",
  "'/api/telegram/onboarding/step'",
  "'/api/telegram/onboarding/token'",
  "'/api/telegram/onboarding/brand'",
  "'/api/telegram/onboarding/wait'",
  "'/api/telegram/onboarding/test'",
  "'/api/telegram/bot/refresh'",
  "'/api/telegram/disconnect'"
]) {
  check(server.includes(route), `src/server.js registers ${route}`);
}
check(/server\.post\('\/api\/telegram\/onboarding\/token'/.test(server), 'the token is a POST route');
check(/server\.post\('\/api\/telegram\/onboarding\/wait'/.test(server), 'the wait is a POST route');
check(/server\.put\('\/api\/telegram\/events'/.test(server), 'the selection is a PUT route');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
