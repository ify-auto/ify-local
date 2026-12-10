/**
 * Unit test: THE IFY DATE & TIME PICKER — behaviour, and the manifest-driven wiring around it.
 *
 * WHAT IS REAL: `components/datetime-picker.js`, `core/datetime.js` and `core/ui.js` (the element builder the
 * whole panel uses). The DOM is a small shim, exactly as `status-dialog.test.js` does it, so the component is
 * EXERCISED — a day is pressed, a time is typed and added, a month is turned — instead of being read as text.
 *
 * WHAT IS PINNED, in the brief's own terms:
 *
 *   1. several independent days, one of them with no times at all (a whole day);
 *   2. adding a day twice cannot duplicate it; removing a day takes its times with it;
 *   3. each day's times are its own, sorted, de-duplicated, and removable one at a time;
 *   4. an invalid time is REFUSED beside its day and changes nothing;
 *   5. turning the calendar leaves the selection exactly as it was;
 *   6. the value is always the canonical array — never a string, never JSON-encoded;
 *   7. the pages choose this control from the manifest's `type` alone: no variable name is written anywhere.
 *
 * Run with: node test/unit/datetime-picker.test.js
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
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

// --------------------------------------------------------------- the smallest DOM needed
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.listeners = new Map();
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
  }
  append(...children) {
    for (const child of children) {
      if (child && typeof child === 'object') child.parent = this;
      this.children.push(child);
    }
  }
  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }
  remove() {
    const parent = this.parent;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index >= 0) parent.children.splice(index, 1);
    this.parent = null;
  }
  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(handler);
  }
  removeEventListener() {}
  /** Presses the control: every `click` handler runs with an event that looks like a real one. */
  click() {
    for (const handler of this.listeners.get('click') ?? []) handler({ target: this, preventDefault() {} });
  }
  /** Fires one event type with a payload, as typing and Enter do. */
  fire(type, event = {}) {
    for (const handler of this.listeners.get(type) ?? []) handler({ target: this, preventDefault() {}, ...event });
  }
  focus() {}
}

globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  createElementNS: (ns, tag) => new FakeNode(tag),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] })
};

const { createDatetimePicker } = await import('../../public/js/components/datetime-picker.js');

/** Every descendant whose class list includes `name`. */
const byClass = (node, name, found = []) => {
  if (!node) return found;
  if (String(node.className ?? '').split(/\s+/).includes(name)) found.push(node);
  for (const child of node.children ?? []) byClass(child, name, found);
  return found;
};
/** Every descendant carrying an attribute with this value. */
const byAttr = (node, attr, value, found = []) => {
  if (!node) return found;
  if (node.attributes && node.attributes[attr] === value) found.push(node);
  for (const child of node.children ?? []) byAttr(child, attr, value, found);
  return found;
};
const textOf = (node) => {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent;
  return String(node.textContent ?? '') + (node.children ?? []).map(textOf).join('');
};

const day = (root, date) => byAttr(root, 'data-date', date).find((node) => String(node.className).includes('dtp-day')) ?? null;
const days = (root) => byClass(root, 'dtp-day').filter((node) => !String(node.className).includes('is-blank'));
const items = (root) => byClass(root, 'dtp-item');
const chips = (root, date) =>
  byClass(byAttr(root, 'data-item', date)[0] ?? null, 'dtp-chip').map((chip) => textOf(byClass(chip, 'dtp-chip-time')[0]));

/** Builds a picker on a FIXED month, so the calendar is deterministic whatever today is. */
const build = (value = [], options = {}) =>
  createDatetimePicker({ value, now: () => new Date(2026, 11, 15, 9, 0, 0), ...options });

/** Every descendant with this tag name — the way to prove the control holds no text field at all. */
const byTag = (node, tag, found = []) => {
  if (!node) return found;
  if (String(node.tagName ?? '').toUpperCase() === tag.toUpperCase()) found.push(node);
  for (const child of node.children ?? []) byTag(child, tag, found);
  return found;
};

/** Presses `Add time` on one day and returns the selector it opened. */
const openClock = (root, date) => {
  byAttr(root, 'data-open-clock', date)[0].click();
  return byClass(root, 'dtp-clock')[0] ?? null;
};

/**
 * THE WHOLE TIME INTERACTION, as a person performs it: open the selector, press an hour, press a minute,
 * confirm. Nothing is typed anywhere, which is the point.
 */
function pickTime(root, date, hour, minute) {
  if (byAttr(root, 'data-clock', date).length === 0) openClock(root, date);
  byAttr(root, 'data-hour', hour)[0].click();
  byAttr(root, 'data-minute', minute)[0].click();
  byAttr(root, 'data-clock-confirm', date)[0].click();
}

// ------------------------------------------------------------------ [1] the empty control
section(1, 'nothing selected is a valid, quiet state');

const empty = build();
check(byClass(empty.root, 'dtp').length === 1, 'the control is one date & time picker');
check(byClass(empty.root, 'dtp-calendar').length === 1, 'with a calendar');
check(days(empty.root).length === 31, 'showing every day of December 2026', String(days(empty.root).length));
check(byClass(empty.root, 'dtp-weekday').length === 7, 'and seven weekday headings');
check(byClass(empty.root, 'dtp-title')[0]?.textContent === 'December 2026', 'titled with the month');
check(items(empty.root).length === 0, 'no day rows yet');
check(byClass(empty.root, 'dtp-empty')[0]?.hidden === false, 'and the empty notice is shown');
check(same(empty.read(), []), 'reading it gives the empty array, not null and not a string');
check(Array.isArray(empty.value), 'the value is an array');
check(empty.isEmpty() === true, 'and it says it is empty');

// ------------------------------------------------------------------ [2] several days at once
section(2, 'days are added, never duplicated, and one may be a whole day');

day(empty.root, '2026-12-20').click();
check(items(empty.root).length === 1, 'pressing a day adds a row for it');
check(day(empty.root, '2026-12-20').getAttribute('aria-pressed') === 'true', 'and marks it selected');
check(String(day(empty.root, '2026-12-20').className).includes('is-selected'), 'in the calendar too');
check(byClass(empty.root, 'dtp-whole').length === 1, 'a day with no times says it is the whole day');

day(empty.root, '2026-12-20').click();
check(items(empty.root).length === 1, 'pressing the same day again does NOT duplicate it');
check(empty.read().length === 1, 'the value still holds one day', String(empty.read().length));

day(empty.root, '2026-12-25').click();
day(empty.root, '2026-12-21').click();
check(empty.read().length === 3, 'three days are selected independently', String(empty.read().length));
check(
  empty.read().map((item) => item.date).join(',') === '2026-12-20,2026-12-21,2026-12-25',
  'and the value is in calendar order whatever order they were pressed'
);

// ------------------------------------------------------------- [3] a time per day, per day
section(3, 'each day owns its times: none, one, or several');

pickTime(empty.root, '2026-12-21', '10', '30');
pickTime(empty.root, '2026-12-21', '09', '00');
check(
  same(chips(empty.root, '2026-12-21'), ['09:00', '10:30']),
  'one day can hold several times, sorted',
  JSON.stringify(chips(empty.root, '2026-12-21'))
);
pickTime(empty.root, '2026-12-25', '08', '45');
check(same(chips(empty.root, '2026-12-25'), ['08:45']), 'a different day holds its own time');
check(same(chips(empty.root, '2026-12-20'), []), 'and the whole day is still whole');
check(
  JSON.stringify(empty.read()) ===
    JSON.stringify([
      { date: '2026-12-20', times: [] },
      { date: '2026-12-21', times: ['09:00', '10:30'] },
      { date: '2026-12-25', times: ['08:45'] }
    ]),
  'the value is exactly the contract’s example',
  JSON.stringify(empty.read())
);
check(typeof empty.read()[1].times[0] === 'string', 'a time is a string, never a number');
check(!JSON.stringify(empty.read()).startsWith('"'), 'and the value is not JSON-encoded text');

// ------------------------------------------------------------- [4] the time selector itself
section(4, 'the selector offers every hour and every minute, and CANCEL changes nothing');

const lone = build([]);
day(lone.root, '2026-12-20').click();
const panel = openClock(lone.root, '2026-12-20');
check(Boolean(panel), 'pressing Add time opens that day’s selector');
check(
  String(byAttr(lone.root, 'data-item', '2026-12-20')[0].className).includes('is-editing'),
  'and the day states that it is the one being edited'
);
check(byClass(lone.root, 'dtp-clock').length === 1, 'exactly ONE selector is open at a time');
check(byClass(lone.root, 'dtp-clock-hint').length === 1, 'it starts with nothing chosen and says so');

const hours = byClass(lone.root, 'dtp-parts-hour')[0];
const minutes = byClass(lone.root, 'dtp-parts-minute')[0];
check(byClass(hours, 'dtp-part').length === 24, 'the hour grid holds all 24 hours', String(byClass(hours, 'dtp-part').length));
check(
  byClass(minutes, 'dtp-part').length === 60,
  'the minute grid holds ALL 60 minutes',
  String(byClass(minutes, 'dtp-part').length)
);
check(
  byClass(hours, 'dtp-part').map((node) => textOf(node)).join(',') ===
    Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0')).join(','),
  'the hours run 00 to 23 in order'
);
check(byClass(minutes, 'dtp-part').map((node) => textOf(node)).slice(-1)[0] === '59', 'and the minutes reach 59');
check(
  byAttr(lone.root, 'data-clock-preview', '2026-12-20')[0]?.textContent === '--:--',
  'the preview is empty until a time is chosen'
);
check(byAttr(lone.root, 'data-clock-confirm', '2026-12-20')[0]?.disabled === true, 'and Confirm is disabled');

byAttr(lone.root, 'data-hour', '09')[0].click();
check(byAttr(lone.root, 'data-clock-preview', '2026-12-20')[0]?.textContent === '--:--', 'an hour alone is not a time');
check(byAttr(lone.root, 'data-clock-confirm', '2026-12-20')[0]?.disabled === true, 'so Confirm stays disabled');
check(String(byAttr(lone.root, 'data-hour', '09')[0].className).includes('is-chosen'), 'the chosen hour is marked');
byAttr(lone.root, 'data-minute', '30')[0].click();
check(
  byAttr(lone.root, 'data-clock-preview', '2026-12-20')[0]?.textContent === '09:30',
  'hour + minute read as the exact HH:MM that will be stored',
  byAttr(lone.root, 'data-clock-preview', '2026-12-20')[0]?.textContent
);
check(byAttr(lone.root, 'data-clock-confirm', '2026-12-20')[0]?.disabled === false, 'and Confirm becomes available');
check(
  byAttr(lone.root, 'data-clock-confirm', '2026-12-20')[0]?.textContent === 'Add 09:30',
  'naming the time it will add'
);

byAttr(lone.root, 'data-clock-cancel', '2026-12-20')[0].click();
check(byClass(lone.root, 'dtp-clock').length === 0, 'Cancel closes the selector');
check(same(chips(lone.root, '2026-12-20'), []), 'and adds NOTHING');
check(same(lone.read(), [{ date: '2026-12-20', times: [] }]), 'the day is still a whole day');

// ------------------------------------------- [5] boundaries, odd minutes, independence, refusals
section(5, 'the boundaries of the day, and each day’s times staying its own');

pickTime(lone.root, '2026-12-20', '00', '00');
pickTime(lone.root, '2026-12-20', '23', '59');
check(
  same(chips(lone.root, '2026-12-20'), ['00:00', '23:59']),
  '00:00 and 23:59 are both selectable and both stored',
  JSON.stringify(chips(lone.root, '2026-12-20'))
);
pickTime(lone.root, '2026-12-20', '08', '07');
check(
  same(chips(lone.root, '2026-12-20'), ['00:00', '08:07', '23:59']),
  'an odd minute is stored as chosen — nothing is rounded to a quarter hour',
  JSON.stringify(chips(lone.root, '2026-12-20'))
);
check(
  JSON.stringify(lone.read()) === JSON.stringify([{ date: '2026-12-20', times: ['00:00', '08:07', '23:59'] }]),
  'and the value carries the exact HH:MM strings'
);

day(lone.root, '2026-12-22').click();
pickTime(lone.root, '2026-12-22', '12', '05');
check(same(chips(lone.root, '2026-12-22'), ['12:05']), 'a second day keeps its own times');
check(same(chips(lone.root, '2026-12-20'), ['00:00', '08:07', '23:59']), 'and the first day is untouched by it');
byAttr(lone.root, 'data-remove-time', '08:07')[0].click();
check(same(chips(lone.root, '2026-12-20'), ['00:00', '23:59']), 'removing one time removes exactly that one');
check(same(chips(lone.root, '2026-12-22'), ['12:05']), 'and leaves the other day alone');

section(6, 'a time a day already holds is refused, and the refusal stays inside that day');

openClock(lone.root, '2026-12-20');
byAttr(lone.root, 'data-hour', '23')[0].click();
byAttr(lone.root, 'data-minute', '59')[0].click();
byAttr(lone.root, 'data-clock-confirm', '2026-12-20')[0].click();
check(
  same(chips(lone.root, '2026-12-20'), ['00:00', '23:59']),
  '23:59 is not added twice',
  JSON.stringify(chips(lone.root, '2026-12-20'))
);
check(byClass(lone.root, 'dtp-clock').length === 1, 'and the selector stays open on the refusal');
check(
  textOf(byClass(lone.root, 'dtp-note')[0] ?? null).includes('already'),
  'with a sentence that says so',
  textOf(byClass(lone.root, 'dtp-note')[0] ?? null)
);
check(same(chips(lone.root, '2026-12-22'), ['12:05']), 'the other day is not touched by the refusal');
byAttr(lone.root, 'data-clock-cancel', '2026-12-20')[0].click();
check(same(chips(lone.root, '2026-12-20'), ['00:00', '23:59']), 'and Cancel still changes nothing');

section(7, 'there is NO way to type a time — the control holds no text field at all');

check(byTag(lone.root, 'input').length === 0, 'no input element anywhere in the picker', String(byTag(lone.root, 'input').length));
check(byTag(lone.root, 'textarea').length === 0, 'and no textarea');
check(byTag(lone.root, 'select').length === 0, 'and no select');



// --------------------------------------------------------------------- [8] removing, one by one
section(8, 'removing a time leaves the day; removing a day takes its times');

byAttr(empty.root, 'data-remove-time', '09:00')[0].click();
check(same(chips(empty.root, '2026-12-21'), ['10:30']), 'the pressed time goes and the other stays');
check(items(empty.root).length === 3, 'the day itself is still selected');

byAttr(empty.root, 'data-remove-date', '2026-12-21')[0].click();
check(items(empty.root).length === 2, 'removing a day removes its row');
check(empty.read().some((item) => item.date === '2026-12-21') === false, 'and the day is gone from the value');
check(
  JSON.stringify(empty.read()) === JSON.stringify([{ date: '2026-12-20', times: [] }, { date: '2026-12-25', times: ['08:45'] }]),
  'the other days are untouched',
  JSON.stringify(empty.read())
);

// ------------------------------------------------------------- [9] months turn, nothing is lost
section(9, 'navigating months and years preserves every selection');

const before = JSON.stringify(empty.read());
byAttr(empty.root, 'data-nav', 'next-month')[0].click();
check(byClass(empty.root, 'dtp-title')[0]?.textContent === 'January 2027', 'the calendar turns to the next month');
check(days(empty.root).length === 31, 'and shows its own days');
check(JSON.stringify(empty.read()) === before, 'the selection did not change');
byAttr(empty.root, 'data-nav', 'next-year')[0].click();
check(byClass(empty.root, 'dtp-title')[0]?.textContent === 'January 2028', 'a year forward lands on the same month');
byAttr(empty.root, 'data-nav', 'prev-year')[0].click();
byAttr(empty.root, 'data-nav', 'prev-month')[0].click();
check(byClass(empty.root, 'dtp-title')[0]?.textContent === 'December 2026', 'and back again');
check(JSON.stringify(empty.read()) === before, 'still the same value');

byAttr(empty.root, 'data-nav', 'prev-month')[0].click();
check(byClass(empty.root, 'dtp-title')[0]?.textContent === 'November 2026', 'November 2026 shows before December');
check(days(empty.root).length === 30, 'with its thirty days');
check(JSON.stringify(empty.read()) === before, 'and the selection is still untouched');

// ------------------------------------------------------------------- [10] loading a stored value
section(10, 'a stored value renders, and an unusable one changes nothing');

const stored = build([
  { date: '2026-12-25', times: ['08:45'] },
  { date: '2026-12-20', times: [] },
  { date: '2026-12-21', times: ['10:30', '09:00'] }
]);
check(items(stored.root).length === 3, 'three stored days render');
check(same(chips(stored.root, '2026-12-21'), ['09:00', '10:30']), 'with their times in clock order');
check(
  byClass(stored.root, 'dtp-title')[0]?.textContent === 'December 2026',
  'the calendar opens on the first selected day'
);

// A stored value is read back through the selector too: opening it shows the day's own grid, and the
// operator can add another time without touching the ones already there.
openClock(stored.root, '2026-12-21');
byAttr(stored.root, 'data-hour', '11')[0].click();
byAttr(stored.root, 'data-minute', '15')[0].click();
byAttr(stored.root, 'data-clock-confirm', '2026-12-21')[0].click();
check(same(chips(stored.root, '2026-12-21'), ['09:00', '10:30', '11:15']), 'and one more time is appended in order');
check(same(chips(stored.root, '2026-12-25'), ['08:45']), 'while the other stored days are untouched');

let announced = null;
const watched = build([], { onChange: (value) => (announced = value) });
day(watched.root, '2026-12-20').click();
check(Array.isArray(announced) && announced.length === 1, 'a change announces the canonical array');

const held = JSON.stringify(stored.read());
stored.set([{ date: '2026-02-30', times: [] }]);
check(JSON.stringify(stored.read()) === held, 'setting an unusable value leaves the selection as it was');
stored.set([]);
check(same(stored.read(), []), 'setting the empty list clears it');
check(items(stored.root).length === 0, 'and the rows go with it');


// ------------------------------------------------------- [11] the manifest is the only source
section(11, 'the pages choose this control from the declared TYPE, and name no variable');

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');

const variablesPage = read('public', 'js', 'pages', 'variables.js');
const profilesPage = read('public', 'js', 'pages', 'profiles.js');
const schema = read('public', 'js', 'core', 'variables-schema.js');
const picker = read('public', 'js', 'components', 'datetime-picker.js');
const dialog = read('public', 'js', 'core', 'dialog.js');
const controller = read('src', 'profiles', 'controller.js');
const dataLayer = read('src', 'data', 'index.js');
const css = read('public', 'css', 'pages.css');
const appCss = read('public', 'css', 'app.css');

check(/createDatetimePicker/.test(variablesPage), 'the Variables page builds the picker');
check(/from\s+["']\.\.\/components\/datetime-picker\.js["']/.test(variablesPage), 'from the shared component');
check(/spec\.type === "datetime"/.test(variablesPage), 'and only when the declaration says `datetime`');
check((variablesPage.match(/createDatetimePicker\(/g) ?? []).length === 1, 'there is ONE such branch, not one per variable');
// The page's own value reader must be the SHARED one, and the branch must be handed the declaration's
// label source: both were missing once, and only a real browser caught it.
check(
  /import \{ normalizeValue \} from ["']\.\.\/core\/variables-schema\.js["']/.test(variablesPage),
  'it reads values through the shared `normalizeValue`'
);
check(
  /controlFor\(spec, current, createSelectionLookup\([^)]*\), segments\)/.test(variablesPage),
  'and the declaration path reaches the control that labels it'
);

check(/createDatetimePicker/.test(profilesPage), 'the Profiles page builds the picker too');
check(/entry\.type === "datetime"/.test(profilesPage), 'keyed on the declared type');
check((profilesPage.match(/createDatetimePicker\(/g) ?? []).length === 1, 'in exactly one place');
check(/size: "auto"/.test(profilesPage), 'and asks the shared dialog for its content-sized variant');

for (const page of [variablesPage, profilesPage, picker]) {
  check(!/["']watcher["']/.test(page), 'no variable name is written in the field code');
  check(!/["']slots["']/.test(page), 'and no namespace either');
  check(!/["']booking["']|["']schedule["']/.test(page), 'nor a namespace from the brief’s examples');
}

check(/'datetime'/.test(schema), 'the schema module lists `datetime` as an editable type');
check(/'datetime'/.test(controller), 'so does the profiles controller');
check(/canonicalDateTime|normalizeDatetime/.test(dataLayer), 'the data layer validates with the same contract');

check(!/type\s*:\s*["']date["']/.test(picker), 'the browser’s one-day date input is not the picker');
check(!/type\s*:\s*["']datetime-local["']/.test(picker), 'nor is its datetime-local sibling');
check(!/type\s*:\s*["']text["']/.test(picker), 'and nothing here is a text field — a time is chosen, not typed');
check(/HOURS/.test(picker) && /MINUTES/.test(picker), 'the hour and minute grids come from the contract');

check(/\.dtp-clock/.test(css) && /\.dtp-part/.test(css), 'the selector has its own styles');
check(!/\.dtp-time-input/.test(css), 'and the old typed time field is gone from the sheet');
check(/\.dtp-day\s*\{[^}]*height:\s*var\(--control-h\)/.test(css), 'a calendar cell keeps a real target height');
check(/\.dtp\s*\{[^}]*auto-fit/.test(css), 'the picker lays itself out to fit the room it is given');
check(/\.dtp-parts-minute\s*\{[^}]*overflow-y:\s*auto/.test(css), 'the minute grid scrolls instead of compressing');

const pickerCss = css.slice(css.indexOf('date & time picker (type: "datetime")'));
check(pickerCss.length > 0, 'the picker’s rules are a block of their own');
check(!/#[0-9a-fA-F]{3,8}\b/.test(pickerCss), 'and use design tokens only — no raw colour is invented');
check(!/\bposition:\s*fixed\b/.test(pickerCss), 'nothing in it floats over the page');

check(/size = ''/.test(dialog), 'the shared dialog accepts a size');
check(/modal-auto/.test(dialog), 'and passes the content-sized variant to the class list');
check(/\.modal-auto\s*\{[^}]*width:\s*max-content/.test(appCss), 'which is measured by its content');
check(/\.modal-auto\s*\{[^}]*max-width:\s*min\(/.test(appCss), 'and clamped by a maximum and the window');
check(
  /\.modal\s*\{[^}]*width:\s*min\(540px/.test(appCss),
  'while every other dialog keeps the width it was designed for'
);

// ----------------------------------------------- [12] the window: no past day, no passed time
section(12, 'a day before today cannot be picked, and today’s passed times cannot be added');

/** A CLOCK THE SUITE CONTROLS: 8 December 2026, 10:30 local. Nothing here waits for the real time. */
let clock = new Date(2026, 11, 8, 10, 30, 0);
const tick = (next) => {
  clock = next;
};

const gated = build([], { now: () => clock });
check(
  byClass(gated.root, 'dtp-title')[0]?.textContent === 'December 2026',
  'with nothing selected the calendar opens on TODAY’s month',
  byClass(gated.root, 'dtp-title')[0]?.textContent
);

const dayButton = (date) => day(gated.root, date);
check(dayButton('2026-12-07')?.disabled === true, 'YESTERDAY is disabled');
check(dayButton('2026-12-01')?.disabled === true, 'so is the first of the month');
check(dayButton('2026-12-08')?.disabled === false, 'TODAY is enabled');
check(String(dayButton('2026-12-08').className).includes('is-today'), 'and marked as today');
check(dayButton('2026-12-09')?.disabled === false, 'tomorrow is enabled');
check(dayButton('2026-12-31')?.disabled === false, 'and so is the last day shown');
check(dayButton('2026-12-07')?.getAttribute('aria-disabled') === 'true', 'a past day announces itself as disabled');

// A DISABLED BUTTON IS A COURTESY; the guard is what actually refuses. Pressing it anyway must do nothing.
dayButton('2026-12-07').click();
check(gated.read().length === 0, 'pressing a past day adds nothing, even by calling the handler');
check(byClass(gated.root, 'dtp-item').length === 0, 'and no row appears for it');
dayButton('2026-12-08').click();
check(same(gated.read(), [{ date: '2026-12-08', times: [] }]), 'pressing TODAY adds it');
check(same(gated.read()[0].times, []), 'as a whole day — `times: []` is preserved');

// TODAY'S selector: the hours that have gone are disabled, and so are the passed minutes.
openClock(gated.root, '2026-12-08');
const hourButton = (value) => byAttr(gated.root, 'data-hour', value)[0];
const minuteButton = (value) => byAttr(gated.root, 'data-minute', value)[0];
check(hourButton('00')?.disabled === true, 'today: 00 is disabled', String(hourButton('00')?.disabled));
check(hourButton('09')?.disabled === true, 'and so is 09 (its last minute has gone)');
check(hourButton('10')?.disabled === false, '10 is enabled (the clock is inside it)');
check(hourButton('11')?.disabled === false, '11 is enabled');
check(hourButton('23')?.disabled === false, 'and so is 23');

hourButton('09').click();
check(gated.read()[0]?.times.length === 0, 'a passed hour cannot be chosen');
check(
  textOf(byClass(gated.root, 'dtp-note')[0] ?? null).includes('passed'),
  'and the day says why',
  textOf(byClass(gated.root, 'dtp-note')[0] ?? null)
);

hourButton('10').click();
check(minuteButton('29')?.disabled === true, 'today at 10: the 29th minute has passed');
check(minuteButton('30')?.disabled === false, '10:30 — the current minute — is enabled');
check(minuteButton('59')?.disabled === false, 'and so is 10:59');
minuteButton('29').click();
check(gated.read()[0]?.times.length === 0, 'a passed minute cannot be chosen');
minuteButton('30').click();
byAttr(gated.root, 'data-clock-confirm', '2026-12-08')[0].click();
check(same(gated.read()[0].times, ['10:30']), 'the current minute itself is accepted', JSON.stringify(gated.read()));
check(typeof gated.read()[0].times[0] === 'string', 'still a plain `HH:MM` string');

// A FUTURE DAY is not restricted at all: every hour, every minute.
day(gated.root, '2026-12-09').click();
openClock(gated.root, '2026-12-09');
check(
  byClass(gated.root, 'dtp-parts-hour')[0]?.children.filter((node) => node.disabled === false).length === 24,
  'a future day offers all 24 hours'
);
check(
  byClass(gated.root, 'dtp-parts-minute')[0]?.children.filter((node) => node.disabled === false).length === 60,
  'and all 60 minutes',
  String(byClass(gated.root, 'dtp-parts-minute')[0]?.children.filter((node) => node.disabled === false).length)
);
pickTime(gated.root, '2026-12-09', '00', '00');
check(same(chips(gated.root, '2026-12-09'), ['00:00']), 'so 00:00 on a future day is added');

// A STALE CHOICE: a time chosen while it was still ahead, confirmed after the clock moved past it.
tick(new Date(2026, 11, 8, 10, 30, 0));
const stale = build([], { now: () => clock });
day(stale.root, '2026-12-08').click();
openClock(stale.root, '2026-12-08');
byAttr(stale.root, 'data-hour', '10')[0].click();
byAttr(stale.root, 'data-minute', '40')[0].click();
check(
  byAttr(stale.root, 'data-clock-preview', '2026-12-08')[0]?.textContent === '10:40',
  'the pair 10:40 is chosen while it is still ahead'
);
tick(new Date(2026, 11, 8, 10, 41, 0));
byAttr(stale.root, 'data-clock-confirm', '2026-12-08')[0].click();
check(same(chips(stale.root, '2026-12-08'), []), 'the clock moved past it, so it is REFUSED at confirmation');
check(
  textOf(byClass(stale.root, 'dtp-note')[0] ?? null).includes('passed'),
  'and the refusal says it has passed',
  textOf(byClass(stale.root, 'dtp-note')[0] ?? null)
);
check(byClass(stale.root, 'dtp-clock').length === 1, 'the selector stays open on the refusal');

// LOADING a stored value that no longer fits: trimmed, and the trimming is SAID.
tick(new Date(2026, 11, 8, 10, 30, 0));
const loaded = build(
  [
    { date: '2026-12-05', times: [] },
    { date: '2026-12-08', times: ['09:00', '12:00'] },
    { date: '2026-12-10', times: ['08:15'] }
  ],
  { now: () => clock }
);
check(
  same(loaded.read(), [
    { date: '2026-12-08', times: ['12:00'] },
    { date: '2026-12-10', times: ['08:15'] }
  ]),
  'the past day is gone and today keeps only its future times',
  JSON.stringify(loaded.read())
);
const staleNote = byClass(loaded.root, 'dtp-stale')[0] ?? null;
check(staleNote?.hidden !== true, 'and a notice is shown', String(staleNote?.hidden));
check(
  textOf(staleNote).includes('removed') && textOf(staleNote).includes('1 date') && textOf(staleNote).includes('1 time'),
  'naming what was removed',
  textOf(staleNote)
);
check(items(loaded.root).length === 2, 'the remaining days are on the page');

const clean = build([{ date: '2026-12-08', times: ['12:00'] }], { now: () => clock });
check(byClass(clean.root, 'dtp-stale')[0]?.hidden === true, 'a value that still fits shows no notice');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);


