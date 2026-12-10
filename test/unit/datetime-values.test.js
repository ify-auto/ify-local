/**
 * Unit test: THE DATETIME CONTRACT — the value, its normalization and its refusals.
 *
 * This is the one module the panel and the local server both use, so what is pinned here is exactly what
 * both of them will do:
 *
 *   1. the value is a REAL ARRAY of `{ date, times }` — never a string, never a `Date`, never a timestamp;
 *   2. a `date` is a calendar day that EXISTS (`2026-02-30` is not one, `2024-02-29` is);
 *   3. a time is 24-hour `HH:MM`, `9:05` is padded to `09:05`, and nothing is rounded or truncated;
 *   4. the canonical form is sorted and de-duplicated, on the dates AND inside each day's times;
 *   5. a day with NO times survives as a selected whole day;
 *   6. an unusable value is REFUSED with reasons, and a refusal carries no value at all;
 *   7. no day is ever moved through UTC — a machine in any timezone reads the same day back.
 *
 * Run with: node test/unit/datetime-values.test.js
 */

import { readFileSync } from 'node:fs';

import {
  calendarDate,
  calendarDateOf,
  canonicalDateTime,
  currentTime,
  datetimeWindowProblems,
  daysInMonth,
  datetimeTimeCount,
  formatDate,
  formatMonth,
  isCalendarDate,
  isDateAllowed,
  isDatetimeValue,
  isTime,
  isTimeAllowed,
  normalizeDatetime,
  normalizeTime,
  pruneToWindow,
  shiftMonth,
  sortDates,
  sortTimes,
  timesOf,
  today,
  weekdayOf
} from '../../public/js/core/datetime.js';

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

// ------------------------------------------------------------ [1] the value's shape
section(1, 'the value is a real array of { date, times } — the shape BlsSlot.plan() reads');

const EXAMPLE = [
  { date: '2026-12-20', times: [] },
  { date: '2026-12-21', times: ['09:00', '10:30'] },
  { date: '2026-12-25', times: ['08:45'] }
];

const brief = normalizeDatetime(EXAMPLE);
check(brief.ok === true, 'the example from the brief is a valid value');
check(Array.isArray(brief.value), 'the canonical value is an ARRAY');
check(same(brief.value, EXAMPLE), 'and it is exactly the same list of days', JSON.stringify(brief.value));
check(typeof brief.value[0].date === 'string', 'a date is a string, never a Date or a timestamp');
check(Array.isArray(brief.value[0].times), 'times is an array, never a comma-separated string');
check(brief.value[0].times.length === 0, 'and it may be empty — a whole day');

const nothing = normalizeDatetime([]);
check(nothing.ok === true && same(nothing.value, []), 'an empty selection is the empty list');
check(datetimeTimeCount(EXAMPLE) === 3, 'three times across three days', String(datetimeTimeCount(EXAMPLE)));

const wholeDay = normalizeDatetime([{ date: '2026-12-20' }]);
check(wholeDay.ok === true, 'a day that omits `times` is accepted');
check(same(wholeDay.value, [{ date: '2026-12-20', times: [] }]), 'and it means the whole day');

// ------------------------------------------------------------- [2] real calendar dates
section(2, 'a date must be a day that exists, not merely one that matches the pattern');

for (const good of ['2026-12-20', '2024-02-29', '2000-02-29', '2026-01-01', '2026-12-31']) {
  check(isCalendarDate(good) === true, `${good} is a real day`);
}
for (const bad of [
  '2026-02-30',
  '2026-02-29',
  '2100-02-29',
  '2026-13-01',
  '2026-00-10',
  '2026-04-31',
  '2026-1-5',
  '20260105',
  '2026-12-20T09:00',
  '',
  null,
  20261220
]) {
  check(isCalendarDate(bad) === false, `${String(bad)} is not a real YYYY-MM-DD day`);
}
check(daysInMonth(2026, 2) === 28 && daysInMonth(2024, 2) === 29, 'February follows the leap rule');
check(calendarDate(2026, 12, 20) === '2026-12-20', 'a date is built from its parts, zero-padded');
check(calendarDate(2026, 2, 30) === null, 'and a day that cannot exist is not built at all');

// --------------------------------------------------------------------- [3] the times
section(3, 'a time is 24-hour HH:MM — padded, validated, never rounded');

check(normalizeTime('09:00') === '09:00', '09:00 stays 09:00');
check(normalizeTime('9:05') === '09:05', 'a single-digit hour is padded, nothing else moves');
check(normalizeTime('00:00') === '00:00' && normalizeTime('23:59') === '23:59', 'the ends of the day are valid');
for (const bad of ['24:00', '23:60', '9', '0900', '09:00:00', '09.00', 'nine', '', null, 900]) {
  check(normalizeTime(bad) === null, `${JSON.stringify(bad)} is not a valid HH:MM time`);
}
check(isTime('08:45') === true && isTime('8:45') === true && isTime('8:5') === false, 'the time test agrees');

const badTime = normalizeDatetime([{ date: '2026-12-20', times: ['09:00', '24:00'] }]);
check(badTime.ok === false, 'a value with one impossible time is refused');
check(badTime.value === undefined, 'and the refusal carries NO value — nothing is silently dropped');
check(
  badTime.problems.some((problem) => problem.includes('24:00')) === false,
  'the problem does not quote the value it refused',
  JSON.stringify(badTime.problems)
);

// -------------------------------------------------------- [4] sorting and de-duplication
section(4, 'the canonical form is sorted and de-duplicated');

const unsorted = normalizeDatetime([
  { date: '2026-12-25', times: ['18:45', '08:45', '18:45'] },
  { date: '2026-12-20', times: [] },
  { date: '2026-12-21', times: ['10:30', '09:00'] }
]);
check(unsorted.ok === true, 'an unordered value is accepted');
check(
  unsorted.value.map((item) => item.date).join(',') === '2026-12-20,2026-12-21,2026-12-25',
  'dates come back in calendar order',
  unsorted.value.map((item) => item.date).join(',')
);
check(same(unsorted.value[1].times, ['09:00', '10:30']), 'and each day’s times in clock order');
check(same(unsorted.value[2].times, ['08:45', '18:45']), 'with a duplicate time removed');

const repeated = normalizeDatetime([
  { date: '2026-12-20', times: ['10:00'] },
  { date: '2026-12-20', times: ['09:00', '10:00'] }
]);
check(repeated.ok === true && repeated.value.length === 1, 'a repeated date is ONE day, not two');
check(same(repeated.value[0].times, ['09:00', '10:00']), 'whose times are the union of both entries');
check(sortTimes(['b', '09:00', '09:00', '08:00']).length === 2, 'an invalid entry is not carried into a sort');
check(same(sortTimes(['12:00', '09:00']), ['09:00', '12:00']), 'text and clock order agree');
check(
  same(
    sortDates([
      { date: '2026-12-25', times: [] },
      { date: '2026-12-20', times: ['09:00'] }
    ]).map((item) => item.date),
    ['2026-12-20', '2026-12-25']
  ),
  'sortDates orders the days'
);

// ------------------------------------------------------------------------ [5] the refusals
section(5, 'a value that cannot satisfy the shape is refused, with reasons and without repair');

const notList = normalizeDatetime('2026-12-20,09:00');
check(notList.ok === false, 'a comma-separated string is not a datetime value');
check(typeof notList.message === 'string' && notList.message.length > 0, 'and it says so in a sentence');

check(normalizeDatetime({}).ok === false, 'an object is not a list of days');
check(normalizeDatetime([null]).ok === false, 'a null entry is refused');
check(normalizeDatetime(['2026-12-20']).ok === false, 'a bare date string is not an entry');
check(normalizeDatetime([{ times: [] }]).ok === false, 'an entry with no date is refused');
check(normalizeDatetime([{ date: '2026-02-30' }]).ok === false, 'a date that does not exist is refused');
check(normalizeDatetime([{ date: '2026-12-20', times: '09:00' }]).ok === false, 'times must be a list');
check(normalizeDatetime([{ date: '2026-12-20', times: [900] }]).ok === false, 'a numeric time is refused');

const many = normalizeDatetime([
  { date: '2026-02-30', times: [] },
  { date: '2026-12-20', times: ['99:99'] },
  { date: '2026-12-21', times: [] }
]);
check(
  many.ok === false && many.problems.length === 2,
  'every problem is collected, not just the first',
  JSON.stringify(many.problems)
);
check(many.message.includes('2 problems'), 'and the sentence counts them rather than quoting them', many.message);

// ------------------------------------------------------------- [6] no timezone, ever
section(6, 'a day is never moved through UTC');


check(weekdayOf('2026-12-20') === 0, '2026-12-20 is a Sunday', String(weekdayOf('2026-12-20')));
check(weekdayOf('2026-01-01') === 4, '2026-01-01 is a Thursday', String(weekdayOf('2026-01-01')));
check(weekdayOf('2024-02-29') === 4, 'and the leap day keeps its weekday', String(weekdayOf('2024-02-29')));
check(weekdayOf('2026-02-30') === null, 'a day that does not exist has no weekday');

// A Date built from LOCAL parts must read back as the same day, at any hour and in any zone. `toISOString()`
// would answer the previous or the next day for half the planet, which is why this module never calls it.
const lateEvening = new Date(2026, 11, 20, 23, 45, 0);
const earlyMorning = new Date(2026, 11, 20, 0, 15, 0);
check(calendarDateOf(lateEvening) === '2026-12-20', 'a late evening is still the same day', calendarDateOf(lateEvening));
check(calendarDateOf(earlyMorning) === '2026-12-20', 'so is an early morning', calendarDateOf(earlyMorning));
check(today(() => lateEvening) === '2026-12-20', 'the clock the picker starts from is read LOCAL');

const source = readFileSync(new URL('../../public/js/core/datetime.js', import.meta.url), 'utf8');
check(!/\.toISOString\(/.test(source), 'the contract never converts a day through UTC');
check(!/\bgetTimezoneOffset\b/.test(source), 'no timezone offset is ever consulted');
check(!/Date\.parse|Date\.UTC/.test(source), 'no date text is ever parsed into a timestamp');
check(
  /getFullYear\(\)/.test(source) && /getMonth\(\)/.test(source) && /getDate\(\)/.test(source),
  'a Date is read through its LOCAL parts, one by one'
);

// ---------------------------------------------------------------------- [7] presentation
section(7, 'the words a calendar and a list use');

check(formatDate('2026-12-20') === '20 Dec 2026', 'a day reads as 20 Dec 2026', formatDate('2026-12-20'));
check(formatDate('2026-01-01') === '01 Jan 2026', 'with a two-digit day');
check(formatMonth(2026, 12) === 'December 2026', 'a month reads in full', formatMonth(2026, 12));
check(formatMonth(2026, 13) === '', 'an impossible month has no name');
check(same(shiftMonth(2026, 12, 1), { year: 2027, month: 1 }), 'December + 1 is January of the next year');
check(same(shiftMonth(2026, 1, -1), { year: 2025, month: 12 }), 'January - 1 is December of the year before');
check(same(shiftMonth(2026, 12, 12), { year: 2027, month: 12 }), 'a year forward is the same month');
check(same(timesOf(EXAMPLE, '2026-12-21'), ['09:00', '10:30']), 'one day’s times are readable');
check(same(timesOf(EXAMPLE, '2026-01-01'), []), 'a day that is not selected has none');

// ------------------------------------------------------------------ [8] the two helpers
section(8, 'canonicalDateTime and isDatetimeValue, exactly as the server uses them');

check(same(canonicalDateTime(unsorted.value), unsorted.value), 'a canonical value is returned unchanged');
check(
  same(canonicalDateTime([{ date: '2026-12-20', times: ['9:05'] }]), [{ date: '2026-12-20', times: ['09:05'] }]),
  'a normalizable value comes back canonical'
);
const unnormalizable = [{ date: '2026-02-30' }];
check(
  canonicalDateTime(unnormalizable) === unnormalizable,
  'an unusable value is handed back untouched, so validation can refuse it'
);
check(isDatetimeValue(EXAMPLE) === true && isDatetimeValue('2026-12-20') === false, 'the type test is the contract’s own');

// ---------------------------------------------------------------- [9] the window: no past dates
section(9, 'a day before today cannot be used, and today’s passed times cannot either');

/** A clock pinned to one local moment — the window is judged without waiting for the real one. */
const clockAt = (year, month, day, hour, minute) => () => new Date(year, month - 1, day, hour, minute, 30);
const NOW = clockAt(2026, 12, 8, 10, 30);

check(today(NOW) === '2026-12-08', 'the clock reads its own LOCAL day', today(NOW));
check(currentTime(NOW) === '10:30', 'and its own local minute', currentTime(NOW));

check(isDateAllowed('2026-12-07', NOW) === false, 'yesterday is not allowed');
check(isDateAllowed('2026-12-08', NOW) === true, 'TODAY is allowed');
check(isDateAllowed('2026-12-09', NOW) === true, 'tomorrow is allowed');
check(isDateAllowed('2027-01-01', NOW) === true, 'and any later day is');
check(isDateAllowed('2026-02-30', NOW) === false, 'a day that does not exist is never allowed');

check(isTimeAllowed('2026-12-08', '10:29', NOW) === false, 'a minute before the clock is past');
check(isTimeAllowed('2026-12-08', '10:30', NOW) === true, 'the CURRENT minute is allowed (nothing is rounded)');
check(isTimeAllowed('2026-12-08', '10:31', NOW) === true, 'and the next one is');
check(isTimeAllowed('2026-12-08', '23:59', NOW) === true, 'the end of today is still today');
check(isTimeAllowed('2026-12-09', '00:00', NOW) === true, 'a future day allows any minute, including midnight');
check(isTimeAllowed('2026-12-07', '23:59', NOW) === false, 'a past day allows none');
check(isTimeAllowed('2026-12-08', '24:00', NOW) === false, 'and an impossible time is still impossible');

const tonight = clockAt(2026, 12, 8, 23, 59);
check(isTimeAllowed('2026-12-08', '23:59', tonight) === true, 'at 23:59 the last minute of the day is allowed');
check(isTimeAllowed('2026-12-08', '23:58', tonight) === false, 'and the one before it is not');

// ------------------------------------------------- [10] the window over a whole value, and prunes
section(10, 'the window over a value, and what a loaded value loses');

const windowValue = [
  { date: '2026-12-07', times: [] },
  { date: '2026-12-08', times: ['09:00', '11:00'] },
  { date: '2026-12-09', times: ['00:00'] }
];

const windowVerdict = datetimeWindowProblems(windowValue, NOW);
check(windowVerdict.ok === false, 'a past day makes the value unusable');
check(windowVerdict.problems.length === 2, 'one problem per offending day', JSON.stringify(windowVerdict.problems));
check(
  windowVerdict.problems[0].includes('2026-12-07') && windowVerdict.problems[0].includes('before today'),
  'the first names the day and the reason',
  windowVerdict.problems[0]
);
check(typeof windowVerdict.message === 'string' && windowVerdict.message.length > 0, 'and it has one sentence to show');

check(datetimeWindowProblems([{ date: '2026-12-08', times: [] }], NOW).ok === true, 'a whole day TODAY is fine');
check(datetimeWindowProblems([{ date: '2026-12-09', times: ['00:00'] }], NOW).ok === true, 'a future day at 00:00 is fine');
check(
  datetimeWindowProblems('not a list', NOW).ok === true,
  'a value of another shape is not this rule’s business (the normalizer refuses it)'
);

const pruned = pruneToWindow(windowValue, NOW);
check(pruned.ok === true, 'a value can be trimmed to the window');
check(
  same(pruned.value, [
    { date: '2026-12-08', times: ['11:00'] },
    { date: '2026-12-09', times: ['00:00'] }
  ]),
  'what remains is canonical, and today keeps only its future times',
  JSON.stringify(pruned.value)
);
check(
  same(pruned.dropped, [
    { date: '2026-12-07', times: [], wholeDay: true },
    { date: '2026-12-08', times: ['09:00'], wholeDay: false }
  ]),
  'and what was removed is NAMED, and whether the whole day went with it',
  JSON.stringify(pruned.dropped)
);
check(
  same(pruneToWindow([{ date: '2026-12-08', times: ['09:00'] }], NOW).value, [{ date: '2026-12-08', times: [] }]),
  'a day whose times have all passed becomes a WHOLE DAY, not an absence'
);
check(same(pruneToWindow([], NOW).value, []) && pruneToWindow([], NOW).dropped.length === 0, 'an empty value stays empty');
check(pruneToWindow('nope', NOW).ok === false, 'an unusable value is handed back untouched');

// ------------------------------------------------------- [11] the window never moves a day
section(11, 'the window is local arithmetic — no day shifts across a timezone boundary');

const evening = new Date(2026, 11, 8, 23, 50, 0);
const morning = new Date(2026, 11, 8, 0, 10, 0);
check(today(() => evening) === '2026-12-08', 'a late evening is still the same day');
check(today(() => morning) === '2026-12-08', 'and so is an early morning');
check(currentTime(() => evening) === '23:50', 'the minute is read locally');
check(
  isDateAllowed('2026-12-08', () => evening) === true,
  'so today is still selectable at 23:50 — the window did not roll over'
);
const windowSource = readFileSync(new URL('../../public/js/core/datetime.js', import.meta.url), 'utf8');
check(!/\.toISOString\(/.test(windowSource), 'the window never converts through UTC');
check(!/Date\.parse|Date\.UTC/.test(windowSource), 'and never builds a moment out of text');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
