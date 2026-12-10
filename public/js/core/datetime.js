/**
 * THE DATETIME CONTRACT — the ONE implementation, read by the local server and by its pages.
 *
 * A variable the manifest declares as `"type": "datetime"` holds a LIST OF DAYS, each with the times of
 * that day wanted. That is the whole shape:
 *
 *     [ { date: "2026-12-20", times: [] },
 *       { date: "2026-12-21", times: ["09:00", "10:30"] },
 *       { date: "2026-12-25", times: ["08:45"] } ]
 *
 * WHAT IT IS FOR: a payload that can only ask for appointment slots (`BlsSlot.plan()` in the shipped
 * broadcast script) already reads exactly this — `{ date, times }`, where no times means the whole day.
 * The panel stores this value, so the payload is handed what it already understands and nothing about
 * the payload has to change.
 *
 * THE RULES, and there are no others:
 *
 *   1. `date` is a REAL calendar date written `YYYY-MM-DD`. A regex alone would accept `2026-02-30`;
 *      {@link isCalendarDate} checks the month against the year's own length, so the day exists.
 *   2. `times` is a list of 24-hour `HH:MM` values, zero or more. No times is not an error and not an
 *      absence: it means the whole day is wanted.
 *   3. The canonical value is SORTED by date, each day's times SORTED, and both de-duplicated. A date
 *      repeated in the input is ONE date whose times are the union.
 *   4. A date is NEVER converted through UTC. Everything here is string and integer arithmetic on the
 *      calendar parts, so the day the operator clicked is the day that is stored and delivered —
 *      whatever the machine's timezone or the DST change in between.
 *   5. A value that cannot satisfy the shape is REFUSED with reasons, never emptied, never partially
 *      kept, and never repaired into something the caller did not write.
 *
 * WHY IT IS PURE: the server validates with it, the form renders and writes with it, and the unit suites
 * test it in Node — so the server can never accept something the panel would refuse, or the other way
 * round. It imports nothing, has no DOM and no I/O, exactly like `enums.js` and `variables-schema.js`.
 */

/** The declared type this module implements. The manifest's own word, spelled once. */
export const DATETIME_TYPE = 'datetime';

/** The two shapes a piece of a value is allowed to have. */
const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_SHAPE = /^(\d{1,2}):(\d{2})$/;

/** Display names, so a calendar and a compact list do not each invent their own. */
export const MONTH_NAMES = Object.freeze([
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
]);

export const MONTH_SHORT = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);

/** Sunday first, matching `weekdayOf`'s arithmetic and the calendar header it labels. */
export const WEEKDAY_NAMES = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

/**
 * THE HOURS AND THE MINUTES a 24-hour clock has, zero-padded, in order.
 *
 * ALL SIXTY MINUTES, and that is a decision rather than an omission: `normalizeTime` accepts any `HH:MM`,
 * the value contract stores any `HH:MM`, and a payload that reads slots (`BlsSlot.at` compares the portal's
 * own `startTime` to the minute) can be told to wait for `09:07` as easily as for `09:00`. A selector that
 * offered only five-minute steps would silently take 52 valid times out of an operator's hands — so the
 * selector offers every one and lets the operator scroll. These arrays are the ONE statement of what "an
 * hour" and "a minute" mean, shared by the picker and its tests.
 */
export const HOURS = Object.freeze(Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0')));

export const MINUTES = Object.freeze(Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, '0')));


const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const pad2 = (value) => String(value).padStart(2, '0');

/** How many days a month of a given year has. February follows the Gregorian leap rule. */
export function daysInMonth(year, month) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return 0;
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/**
 * A calendar date as `YYYY-MM-DD`, from its PARTS — or `null` when those parts are not a real day.
 *
 * This is the ONE place a date string is built, so no surface can produce `2026-2-3` or `2026-02-30`.
 */
export function calendarDate(year, month, day) {
  if (!Number.isInteger(year) || year < 1 || year > 9999) return null;
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)) return null;
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

/** A calendar date split into its parts, or `null` when the text is not a real `YYYY-MM-DD` day. */
export function dateParts(text) {
  if (typeof text !== 'string') return null;
  const match = DATE_SHAPE.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const canonical = calendarDate(year, month, day);
  // Rebuilt rather than trusted: `2026-02-30` matches the shape and is still not a day.
  return canonical === null ? null : { year, month, day };
}

/** Whether a value is a real calendar date written `YYYY-MM-DD` — the shape, not merely the pattern. */
export function isCalendarDate(text) {
  return dateParts(text) !== null;
}

/**
 * One 24-hour time normalized to `HH:MM` — or `null` when it is not a valid time.
 *
 * `9:05` is normalized to `09:05` (the hour is padded, nothing else moves). `24:00`, `23:60`, `9`, `0900`
 * and `09:00:00` are refused: rounding or truncating one of those would be inventing a time the operator
 * did not give.
 */
export function normalizeTime(value) {
  if (typeof value !== 'string') return null;
  const match = TIME_SHAPE.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || hours < 0 || hours > 23) return null;
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 59) return null;
  return `${pad2(hours)}:${pad2(minutes)}`;
}

/** Whether a value is a valid 24-hour time (`H:MM` or `HH:MM`). */
export function isTime(value) {
  return normalizeTime(value) !== null;
}

/** The weekday of a calendar date, `0` = Sunday … `6` = Saturday — pure arithmetic, never a `Date`. */
export function weekdayOf(date) {
  const parts = dateParts(date);
  if (!parts) return null;
  const { year, month, day } = parts;
  // Zeller's congruence (Gregorian). No timezone can reach it, so no day can shift.
  const offsets = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  const y = month < 3 ? year - 1 : year;
  const raw = y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400) + offsets[month - 1] + day;
  return ((raw % 7) + 7) % 7;
}

/** The month `delta` months away from `year`/`month`. Both are 1-based, in and out. */
export function shiftMonth(year, month, delta = 0) {
  const from = (Number(year) || 0) * 12 + ((Number(month) || 1) - 1) + (Number(delta) || 0);
  const nextYear = Math.floor(from / 12);
  const nextMonth = (((from % 12) + 12) % 12) + 1;
  return { year: nextYear, month: nextMonth };
}

/** The calendar date of a `Date`, read LOCAL — `toISOString()` would move the day for half the planet. */
export function calendarDateOf(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  return calendarDate(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

/** Today's calendar date on this machine, in the machine's own zone. */
export const today = (now = () => new Date()) => calendarDateOf(now()) ?? '';

/** The clock's own `HH:MM` on this machine, in the machine's own zone. */
export function currentTime(now = () => new Date()) {
  const at = now();
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return '';
  return `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
}

/**
 * A date may be selected while it is TODAY or later — the window this client works in.
 *
 * Both sides are `YYYY-MM-DD` built from LOCAL parts, so comparing them as text is comparing days: no
 * `Date`, no UTC, no offset, and therefore no day that shifts at a timezone boundary.
 */
export function isDateAllowed(date, now = () => new Date()) {
  if (!isCalendarDate(date)) return false;
  return compareDates(date, today(now)) >= 0;
}

/**
 * A time may be selected on a day when it is still ahead of the clock.
 *
 *   - a FUTURE day: every valid `HH:MM`, all 60 minutes;
 *   - TODAY: the minute the clock is in, or a later one — the current minute is allowed, and nothing is
 *     rounded to make it fit;
 *   - a PAST day: nothing (a past day cannot be selected at all).
 */
export function isTimeAllowed(date, time, now = () => new Date()) {
  if (!isCalendarDate(date)) return false;
  const normalized = normalizeTime(time);
  if (normalized === null) return false;

  const verdict = compareDates(date, today(now));
  if (verdict > 0) return true;
  if (verdict < 0) return false;
  return compareTimes(normalized, currentTime(now)) >= 0;
}

/** The one sentence a refusal of this rule reads as, counting its problems instead of quoting them. */
const windowMessage = (problems) =>
  problems.length === 1
    ? `That date and time can no longer be used: ${problems[0]}.`
    : `That date and time can no longer be used: ${problems.length} problems.`;

/**
 * THE WINDOW A `datetime` VALUE MUST SIT IN, checked against a clock the CALLER supplies.
 *
 * A day before today is refused, and a time on TODAY that has already passed is refused. A day with no times
 * keeps its whole-day meaning and is only refused when the DAY is past. A value that is not a datetime value
 * at all is not this rule's business: the shape is `normalizeDatetime`'s to judge, and this returns `ok` so a
 * caller cannot report the same problem twice in two different words.
 *
 * WHAT IT IS FOR: the server runs it on EVERY write (its own clock, its own request), the form runs it on the
 * value it is about to send, and the picker runs it on what it is about to add. One rule, three callers, so a
 * day the panel refuses is a day the backend refuses — and the other way round.
 */
export function datetimeWindowProblems(value, now = () => new Date()) {
  const normalized = normalizeDatetime(value);
  if (normalized.ok !== true) return { ok: true, problems: [], message: '' };

  const day = today(now);
  const at = currentTime(now);
  const problems = [];

  normalized.value.forEach((item, index) => {
    const where = `day ${index + 1}`;
    if (compareDates(item.date, day) < 0) {
      problems.push(`${where} (${item.date}) is before today`);
      return;
    }
    if (item.date !== day) return;
    const late = item.times.filter((time) => compareTimes(time, at) < 0);
    if (late.length > 0) {
      problems.push(
        `${where} (${item.date}) has ${late.length === 1 ? 'a time' : `${late.length} times`} before ${at} today`
      );
    }
  });

  return problems.length > 0
    ? { ok: false, problems, message: windowMessage(problems) }
    : { ok: true, problems: [], message: '' };
}

/**
 * The value reduced to what is STILL allowed — for a stored value that is being loaded now.
 *
 * A day that has passed is dropped whole; on TODAY, only the times that have passed are dropped, so a day
 * whose times have all gone becomes a whole day (which is a meaning, not an absence). `dropped` names exactly
 * what was removed, so a surface can SAY it instead of quietly changing what the operator last saved. An
 * unusable value is passed back untouched with `ok: false` — this never repairs a shape.
 */
export function pruneToWindow(value, now = () => new Date()) {
  const normalized = normalizeDatetime(value);
  if (normalized.ok !== true) return { ok: false, value, dropped: [], problems: normalized.problems };

  const day = today(now);
  const at = currentTime(now);
  const kept = [];
  const dropped = [];

  for (const item of normalized.value) {
    if (compareDates(item.date, day) < 0) {
      // A PAST DAY is dropped whole — the day AND whatever times it carried.
      dropped.push({ date: item.date, times: [...item.times], wholeDay: true });
      continue;
    }
    if (item.date !== day) {
      kept.push(item);
      continue;
    }
    const times = item.times.filter((time) => compareTimes(time, at) >= 0);
    const gone = item.times.filter((time) => compareTimes(time, at) < 0);
    // TODAY keeps its day: only the minutes that have passed are dropped.
    if (gone.length > 0) dropped.push({ date: item.date, times: gone, wholeDay: false });
    kept.push({ date: item.date, times });
  }

  return { ok: true, value: sortDates(kept), dropped, problems: [] };
}


/** The one presentation of a day: `20 Dec 2026`. */
export function formatDate(date) {
  const parts = dateParts(date);
  if (!parts) return String(date ?? '');
  return `${pad2(parts.day)} ${MONTH_SHORT[parts.month - 1]} ${parts.year}`;
}

/** `December 2026` — a calendar's own heading. */
export function formatMonth(year, month) {
  if (!Number.isInteger(month) || month < 1 || month > 12) return '';
  return `${MONTH_NAMES[month - 1]} ${year}`;
}

/** Two times in the order a clock shows them. Zero-padded text sorts correctly, so no parsing is needed. */
export const compareTimes = (left, right) => String(left).localeCompare(String(right));

/** Two dates in calendar order, for the same reason. */
export const compareDates = (left, right) => String(left).localeCompare(String(right));

/** A list of times with the duplicates dropped, the invalid entries removed and the rest in clock order.
 *  Like {@link sortDates} this orders a set that is already known to be valid; the validator is
 *  {@link normalizeDatetime}, which never drops a time silently. */
export function sortTimes(times) {
  const seen = new Set();
  const out = [];
  for (const one of Array.isArray(times) ? times : []) {
    const normalized = normalizeTime(one);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out.sort(compareTimes);
}

/**
 * The ORDERED form of a set of days whose pieces are already known to be valid — the picker's own helper,
 * applied to the state it just edited. It is not a validator: a piece that is not a day or a time is left
 * out, which is exactly right for state that cannot hold one. Everything that arrives from OUTSIDE goes
 * through {@link normalizeDatetime}, which refuses instead of dropping.
 */
export function sortDates(items) {
  const rows = (Array.isArray(items) ? items : [])
    .filter((item) => isPlainObject(item) && isCalendarDate(item.date))
    .map((item) => ({ date: item.date, times: sortTimes(item.times) }));
  return mergeDates(rows);
}

/** Folds repeated dates into one entry, whose times are the union of theirs. */
function mergeDates(rows) {
  const byDate = new Map();
  for (const row of rows) {
    const held = byDate.get(row.date);
    if (!held) byDate.set(row.date, new Set(row.times));
    else for (const time of row.times) held.add(time);
  }
  return [...byDate.keys()].sort(compareDates).map((date) => ({ date, times: [...byDate.get(date)].sort(compareTimes) }));
}

/** Why a value was refused, in words a form can show and a log can keep WITHOUT the value itself. */
const refusalMessage = (problems) =>
  problems.length === 1
    ? `The date and time value is not usable: ${problems[0]}.`
    : `The date and time value is not usable: ${problems.length} problems.`;

/**
 * The canonical form of a datetime value — `{ ok: true, value }` or `{ ok: false, problems, message }`.
 *
 * Every problem is COLLECTED (one bad day does not hide the next), and nothing is repaired: a refusal
 * carries no `value` at all, so a caller cannot mistake a refusal for a partial answer. The problems name
 * the POSITION that failed and never quote the value, because these are an operator's own dates and a
 * refused value quoted in an error is that value in a log.
 *
 * An ABSENT `times` is the whole day — a meaning, not a mistake. An item that is not an object, a date
 * that is not a real day, a `times` that is not a list and a time that is not 24-hour `HH:MM` are the four
 * refusals there are.
 *
 * Additional properties on an item are permitted and are not carried into the canonical value: the rest of
 * this client inspects only a value's TOP-LEVEL type (`type: "object"` states a shape, not a content), so an
 * extra field is not an error — it simply is not part of what `{ date, times }` means.
 */
export function normalizeDatetime(value) {
  if (!Array.isArray(value)) {
    return {
      ok: false,
      problems: ['it is not a list of days'],
      message: 'A date and time value is a list of days, each with a date and its times.'
    };
  }

  const problems = [];
  /** date → the times claimed for it, in the order they were written. */
  const claimed = new Map();

  value.forEach((row, index) => {
    const where = `day ${index + 1}`;
    if (!isPlainObject(row)) {
      problems.push(`${where} is not an object with a date`);
      return;
    }
    if (!isCalendarDate(row.date)) {
      problems.push(`${where} has no real date written YYYY-MM-DD`);
      return;
    }
    const times = row.times === undefined || row.times === null ? [] : row.times;
    if (!Array.isArray(times)) {
      problems.push(`${where} (${row.date}) does not give its times as a list`);
      return;
    }

    const normalized = [];
    times.forEach((time, at) => {
      const one = normalizeTime(time);
      if (one === null) {
        problems.push(`${where} (${row.date}) has a time that is not a 24-hour HH:MM value (entry ${at + 1})`);
        return;
      }
      normalized.push(one);
    });
    claimed.set(row.date, [...(claimed.get(row.date) ?? []), ...normalized]);
  });

  if (problems.length > 0) return { ok: false, problems, message: refusalMessage(problems) };

  return { ok: true, value: mergeDates([...claimed].map(([date, times]) => ({ date, times }))), problems: [] };
}

/**
 * The value that is STORED, DELIVERED and RENDERED for a declaration of this type.
 *
 * A declaration's own option `value` is authoritative everywhere else in this client, so a value that does
 * not normalize is returned untouched: the caller then validates it, and the manifest's own contradiction
 * is the manifest's to own — never a write for the operator to lose.
 */
export function canonicalDateTime(value) {
  const normalized = normalizeDatetime(value);
  return normalized.ok === true ? normalized.value : value;
}

/** Whether a value is a datetime value (its shape is satisfied) — the type test, with no repair. */
export function isDatetimeValue(value) {
  return normalizeDatetime(value).ok === true;
}

/** An empty value. The one way a surface says "nothing selected". */
export const emptyDatetime = () => [];

/** The number of days in a value. */
export const datetimeLength = (value) => (Array.isArray(value) ? value.length : 0);

/** The number of times in a value, across every day. */
export const datetimeTimeCount = (value) =>
  (Array.isArray(value) ? value : []).reduce(
    (total, item) => total + (Array.isArray(item?.times) ? item.times.length : 0),
    0
  );

/** The times one day of a value holds, or an empty list. */
export function timesOf(value, date) {
  const found = (Array.isArray(value) ? value : []).find((item) => isPlainObject(item) && item.date === date);
  return found && Array.isArray(found.times) ? sortTimes(found.times) : [];
}
