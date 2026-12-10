/**
 * THE IFY DATE & TIME PICKER — the control a variable declared `"type": "datetime"` gets.
 *
 * WHAT IT IS: a CALENDAR of day buttons, a compact list of the selected days, and — under each of those days —
 * its own times and its own TIME SELECTOR. Nothing is typed anywhere: a time is CHOSEN, hour and minute, from
 * two grids, and confirmed. There is no text field in this control at all, so an operator cannot mistype
 * `9:5` or `25:00`, and the value can never be a typo the payload would search for.
 *
 * THE VALUE IS THE CONTRACT (`core/datetime.js`), never a string: `[{ date, times }]`, sorted, with each day's
 * times sorted and de-duplicated. A day with NO times is a selected day that means the whole day, so an empty
 * list is a meaning and not an absence — `read()` therefore returns `[]` when nothing is selected.
 *
 * THE INTERACTIONS, each local to what it touches:
 *
 *   - pressing a day that is not selected ADDS it; an already-selected day is left exactly as it is, so a
 *     second press can never duplicate it;
 *   - `Remove` on a day removes that day AND its times, and nothing else;
 *   - `Add time` on a day opens THAT day's selector; the operator picks an hour and a minute, sees the exact
 *     `HH:MM` as it will be stored, and confirms. A time the day already holds is refused with a sentence
 *     instead of being added twice, and CANCEL closes the selector having changed nothing;
 *   - `×` on a time removes that one time from that one day;
 *   - moving between months or years changes the calendar only: the selection is never read from the
 *     calendar, so nothing selected can be lost by navigating.
 *
 * THE WINDOW — a day before today cannot be selected, and neither can a time that has already passed on
 * today. `isDateAllowed`/`isTimeAllowed` in the contract state the rule, the same helpers the form and the
 * server use, and the clock they read is this control's own `now` (injectable, so a test never waits for
 * midnight). A disabled day is disabled, announced as disabled, AND refused by `select()`; the selector's
 * parts are disabled the same way and `confirmClock()` reads the clock again, so a choice that went stale
 * while the panel was open is refused instead of added. A stored value that no longer fits is trimmed on
 * load and the control SAYS what it removed.
 *
 * WHERE A REFUSAL GOES: inside the day it belongs to, as a sentence. Every hour (`00`–`23`) and every minute
 * (`00`–`59`) is offered — see `HOURS`/`MINUTES` in the contract for why no interval is imposed.
 */

import { el } from '../core/ui.js';
import {
  HOURS,
  MINUTES,
  WEEKDAY_NAMES,
  compareDates,
  compareTimes,
  currentTime,
  daysInMonth,
  emptyDatetime,
  formatDate,
  formatMonth,
  isDateAllowed,
  isTimeAllowed,
  normalizeDatetime,
  normalizeTime,
  pruneToWindow,
  shiftMonth,
  sortDates,
  today,
  weekdayOf
} from '../core/datetime.js';

/**
 * What a stored value lost when it was loaded, in one sentence — so a day that has passed is REMOVED aloud
 * rather than quietly dropped from what the operator last saved.
 */
function staleMessage(dropped = []) {
  const days = dropped.filter((entry) => entry.wholeDay === true).length;
  const times = dropped
    .filter((entry) => entry.wholeDay !== true)
    .reduce((total, entry) => total + (Array.isArray(entry.times) ? entry.times.length : 0), 0);
  const count = days + times;
  if (count === 0) return '';

  const said = [];
  if (days > 0) said.push(`${days} ${days === 1 ? 'date' : 'dates'}`);
  if (times > 0) said.push(`${times} ${times === 1 ? 'time' : 'times'}`);
  const why = days > 0 ? 'a date before today cannot be selected' : 'a time that has already passed cannot be selected';
  return `${said.join(' and ')} ${count === 1 ? 'was' : 'were'} removed: ${why}.`;
}

/**
 * Builds the picker.
 *
 * @param {object} [options]
 * @param {Array<{date: string, times: string[]}>} [options.value] - the stored value, if any.
 * @param {string} [options.label] - what the control is called (used in its accessible names).
 * @param {boolean} [options.required] - the manifest's own `required`, shown as a hint only: the value rules
 *   live in `variables-schema.js` and on the server, and this control never invents a further opinion.
 * @param {() => Date} [options.now] - the clock the first month is read from (injectable for a test).
 * @param {(value: Array<object>) => void} [options.onChange] - called with the canonical value after every
 *   change the user makes.
 * @returns {{ root: HTMLElement, value: Array<object>, read: () => Array<object>, set: (value: unknown) => void,
 *   isEmpty: () => boolean }}
 */
export function createDatetimePicker({
  value = emptyDatetime(),
  label = '',
  required = false,
  now = () => new Date(),
  onChange = null
} = {}) {
  /** The selection: calendar date → the times wanted on it. A Set, so a duplicate cannot exist. */
  const selected = new Map();
  /** The remark or refusal shown inside one day. */
  const notes = new Map();
  /** The OPEN time selector, or null: `{ date, hour, minute }`, with `null` for a part not chosen yet. */
  let clock = null;

  /**
   * THE STORED VALUE, TRIMMED TO THE WINDOW BEFORE IT IS SHOWN.
   *
   * A day that has passed cannot be selected, so it must not sit in the control as though it could. Today's
   * times that have already gone are dropped the same way — and what was dropped is SAID, in the notice
   * below, so the operator sees that their earlier selection is no longer usable instead of silently
   * finding it gone (or, worse, saving it and being refused by the server).
   */
  const loaded = pruneToWindow(value, now);
  if (loaded.ok === true) for (const item of loaded.value) selected.set(item.date, new Set(item.times));
  const stale = loaded.ok === true ? loaded.dropped : [];

  /** The month the calendar shows. It starts where the selection does, so a stored value stays visible. */
  const first = [...selected.keys()].sort(compareDates)[0] ?? today(now);
  const view = { year: Number(first.slice(0, 4)) || 2000, month: Number(first.slice(5, 7)) || 1 };

  const name = String(label || 'dates');

  const root = el('div', { class: 'dtp', role: 'group', 'aria-label': `${name} — dates and times` });

  const title = el('div', { class: 'dtp-title' });

  /** One navigation button. `data-nav` is what a suite presses; the glyph and title are what a person does. */
  const nav = (glyph, hint, step) =>
    el('button', {
      class: 'btn btn-sm btn-ghost dtp-nav',
      type: 'button',
      text: glyph,
      title: hint,
      'aria-label': hint,
      'data-nav': step.name,
      onclick: () => {
        const next = step.apply(view);
        view.year = next.year;
        view.month = next.month;
        paint();
      }
    });

  const head = el(
    'div',
    { class: 'dtp-head' },
    nav('‹‹', 'Previous year', { name: 'prev-year', apply: (at) => shiftMonth(at.year, at.month, -12) }),
    nav('‹', 'Previous month', { name: 'prev-month', apply: (at) => shiftMonth(at.year, at.month, -1) }),
    title,
    nav('›', 'Next month', { name: 'next-month', apply: (at) => shiftMonth(at.year, at.month, 1) }),
    nav('››', 'Next year', { name: 'next-year', apply: (at) => shiftMonth(at.year, at.month, 12) })
  );

  const weekdays = el(
    'div',
    { class: 'dtp-weekdays', 'aria-hidden': 'true' },
    ...WEEKDAY_NAMES.map((day) => el('span', { class: 'dtp-weekday', text: day }))
  );

  const grid = el('div', { class: 'dtp-grid' });

  const listHead = el('div', { class: 'dtp-list-head' });
  const list = el('div', { class: 'dtp-list' });
  const empty = el('div', {
    class: 'dtp-empty',
    text: 'No date selected. Pick a day to want the whole day, or a day and the times on it.'
  });
  const requiredNote = required ? el('div', { class: 'dtp-required', text: 'At least one date is required.' }) : null;
  const staleNote = el('div', {
    class: 'dtp-stale',
    role: 'status',
    'data-stale': 'true',
    text: staleMessage(stale)
  });
  if (stale.length === 0) staleNote.hidden = true;

  const selection = el('div', { class: 'dtp-selection' }, listHead, requiredNote, staleNote, empty, list);

  root.append(el('div', { class: 'dtp-calendar' }, head, weekdays, grid), selection);


  // ---- the value ---------------------------------------------------------

  /** The canonical value — the contract's own ordering, from the state that was just edited. */
  const read = () =>
    sortDates([...selected.keys()].sort(compareDates).map((date) => ({ date, times: [...(selected.get(date) ?? [])] })));

  /** Announces a change. The value is always what `read()` says — never a reading of the DOM. */
  const commit = () => {
    paint();
    if (onChange) onChange(read());
  };

  /**
   * Adds one day — only while the day is still allowed. A day already selected is left alone, so pressing
   * twice cannot duplicate it.
   *
   * The guard is HERE, not only on the button: a disabled button is a courtesy, and this function is what
   * the control actually means by "selected".
   */
  function select(date) {
    if (!isDateAllowed(date, now)) return false;
    if (selected.has(date)) return false;
    selected.set(date, new Set());
    notes.delete(date);
    commit();
    return true;
  }

  /** Removes one day and its times. Nothing else is touched, and its selector closes with it. */
  function removeDate(date) {
    if (!selected.delete(date)) return false;
    notes.delete(date);
    if (clock?.date === date) clock = null;
    commit();
    return true;
  }

  // ---- the time selector -------------------------------------------------

  /** Opens the selector for one day, or closes it when it is already open for that day. */
  function toggleClock(date) {
    if (!selected.has(date)) return false;
    const wasOpen = clock?.date === date;
    notes.delete(date);
    clock = wasOpen ? null : { date, hour: null, minute: null };
    paint();
    return !wasOpen;
  }

  /** Closes the selector WITHOUT touching the day's times — Cancel. */
  function closeClock() {
    const date = clock?.date ?? null;
    clock = null;
    if (date) notes.delete(date);
    paint();
  }

  /** Chooses the hour of the open selector. The minute is chosen separately; nothing is added yet. */
  function chooseHour(hour) {
    if (!clock) return false;
    const wanted = normalizeTime(`${hour}:00`);
    if (wanted === null) return false;
    // The LAST minute of that hour decides whether the hour is still reachable at all: if even 59 has gone,
    // the hour is in the past and cannot be chosen.
    if (!isTimeAllowed(clock.date, `${wanted.slice(0, 2)}:59`, now)) {
      notes.set(clock.date, 'That hour has already passed today.');
      paint();
      return false;
    }
    clock = { ...clock, hour: wanted.slice(0, 2) };
    paint();
    return true;
  }

  /** Chooses the minute of the open selector. */
  function chooseMinute(minute) {
    if (!clock) return false;
    const wanted = normalizeTime(`00:${minute}`);
    if (wanted === null) return false;
    const pair = `${clock.hour ?? '00'}:${wanted.slice(3, 5)}`;
    if (clock.hour !== null && !isTimeAllowed(clock.date, pair, now)) {
      notes.set(clock.date, 'That time has already passed today.');
      paint();
      return false;
    }
    clock = { ...clock, minute: wanted.slice(3, 5) };
    paint();
    return true;
  }

  /** The `HH:MM` the open selector is about to add, or `''` while a part is still unchosen. */
  const draftTime = () =>
    clock && clock.hour !== null && clock.minute !== null ? `${clock.hour}:${clock.minute}` : '';

  /**
   * CONFIRMS the open selector: the chosen hour and minute become ONE time on THAT day.
   *
   * The pair is put through `normalizeTime`, so what is stored is `HH:MM` — the same value the contract
   * accepts and the payload reads. A time the day already holds is REFUSED with a sentence and the selector
   * stays open (with its choice intact) rather than closing on a change that did not happen.
   */
  function confirmClock() {
    if (!clock) return false;
    const date = clock.date;
    const time = draftTime();
    if (!time) return false;

    const normalized = normalizeTime(time);
    if (normalized === null) {
      notes.set(date, 'That is not a valid time.');
      paint();
      return false;
    }

    // THE CLOCK IS READ AGAIN HERE, at the moment of confirmation. A selector that was opened at 09:58 and
    // confirmed at 10:01 must not add 09:59: the choice is judged by the time it is MADE, not the time the
    // panel was drawn.
    if (!isTimeAllowed(date, normalized, now)) {
      notes.set(
        date,
        date === today(now)
          ? `That time has already passed today (it is ${currentTime(now)}).`
          : 'That day has already passed.'
      );
      paint();
      return false;
    }

    const times = selected.get(date);
    if (!times) {
      clock = null;
      paint();
      return false;
    }
    if (times.has(normalized)) {
      notes.set(date, `${normalized} is already on this day.`);
      paint();
      return false;
    }

    times.add(normalized);
    clock = null;
    notes.delete(date);
    commit();
    return true;
  }

  /** Removes one time from one day, leaving the day itself selected. */
  function removeTime(date, time) {
    const times = selected.get(date);
    if (!times || !times.delete(time)) return false;
    notes.delete(date);
    commit();
    return true;
  }


  // ---- painting ----------------------------------------------------------

  /**
   * The calendar: the leading blanks of the month's first week, then one button per real day.
   *
   * A day before today is DISABLED — refused by the browser, announced as disabled, and refused again by
   * `select()` — so the past cannot be picked by a click, by Enter, or by a script calling the handler.
   */
  function paintGrid() {
    const cells = [];
    const month = String(view.month).padStart(2, '0');
    const firstWeekday = weekdayOf(`${String(view.year).padStart(4, '0')}-${month}-01`) ?? 0;
    for (let blank = 0; blank < firstWeekday; blank += 1) cells.push(el('span', { class: 'dtp-day is-blank' }));

    const last = daysInMonth(view.year, view.month);
    const nowDay = today(now);
    for (let day = 1; day <= last; day += 1) {
      const date = `${String(view.year).padStart(4, '0')}-${month}-${String(day).padStart(2, '0')}`;
      const chosen = selected.has(date);
      const allowed = isDateAllowed(date, now);
      const isToday = date === nowDay;
      cells.push(
        el('button', {
          class: `dtp-day${chosen ? ' is-selected' : ''}${allowed ? '' : ' is-past'}${isToday ? ' is-today' : ''}`,
          type: 'button',
          text: String(day),
          title: allowed ? `${formatDate(date)}${isToday ? ' — today' : ''}` : `${formatDate(date)} — in the past`,
          'data-date': date,
          disabled: !allowed,
          'aria-disabled': allowed ? 'false' : 'true',
          'aria-pressed': chosen ? 'true' : 'false',
          'aria-label': `${formatDate(date)}${isToday ? ' — today' : ''}${chosen ? ' — selected' : ''}${
            allowed ? '' : ' — not selectable, in the past'
          }`,
          onclick: () => select(date)
        })
      );
    }

    grid.replaceChildren(...cells);
  }

  /**
   * One grid of the selector: an hour column or a minute column, every value a real button.
   *
   * ON TODAY, a value the clock has passed is disabled: an hour whose last minute is gone, and a minute that
   * falls before the chosen hour's start. A future day disables nothing. `chooseHour`/`chooseMinute` guard the
   * same rule, and `confirmClock` reads the clock once more.
   */
  function partGrid(part, values, chosen, day) {
    const key = part === 'hour' ? 'data-hour' : 'data-minute';
    const isEnabled = (value) =>
      part === 'hour'
        ? isTimeAllowed(day, `${value}:59`, now)
        : clock?.hour == null || isTimeAllowed(day, `${clock.hour}:${value}`, now);

    return el(
      'div',
      { class: `dtp-parts dtp-parts-${part}`, role: 'group', 'aria-label': part === 'hour' ? 'Hour' : 'Minute' },
      ...values.map((value) => {
        const enabled = isEnabled(value);
        return el('button', {
          class: `dtp-part${chosen === value ? ' is-chosen' : ''}${enabled ? '' : ' is-past'}`,
          type: 'button',
          text: value,
          [key]: value,
          disabled: !enabled,
          'aria-disabled': enabled ? 'false' : 'true',
          'aria-pressed': chosen === value ? 'true' : 'false',
          onclick: () => (part === 'hour' ? chooseHour(value) : chooseMinute(value))
        });
      })
    );
  }

  /**
   * THE TIME SELECTOR for one day: hour grid, minute grid, the exact `HH:MM` as it will be stored, and the
   * two actions that end it. It replaces typing entirely — there is no field here to type into.
   */
  function clockPanel(date) {
    const preview = draftTime();

    return el(
      'div',
      {
        class: 'dtp-clock',
        'data-clock': date,
        role: 'group',
        'aria-label': `Time to add on ${formatDate(date)}`,
        onkeydown: (event) => {
          // Escape CLOSES THE SELECTOR, not the dialog it sits in: the choice is not saved either way.
          if (event?.key !== 'Escape') return;
          event.preventDefault?.();
          event.stopPropagation?.();
          closeClock();
        }
      },
      el(
        'div',
        { class: 'dtp-clock-head' },
        el('span', { class: 'dtp-clock-title', text: 'Select a time' }),
        el('code', {
          class: `dtp-clock-preview${preview ? '' : ' is-empty'}`,
          'data-clock-preview': date,
          text: preview || '--:--'
        })
      ),
      el(
        'div',
        { class: 'dtp-clock-cols' },
        el(
          'div',
          { class: 'dtp-clock-col' },
          el('span', { class: 'dtp-clock-label', text: 'Hour' }),
          partGrid('hour', HOURS, clock?.hour ?? null, date)
        ),
        el(
          'div',
          { class: 'dtp-clock-col' },
          el('span', { class: 'dtp-clock-label', text: 'Minute' }),
          partGrid('minute', MINUTES, clock?.minute ?? null, date)
        )
      ),
      preview ? null : el('p', { class: 'dtp-clock-hint', text: 'Choose an hour and a minute, then confirm.' }),
      notes.get(date) ? el('div', { class: 'dtp-note', role: 'status', text: notes.get(date) }) : null,
      el(
        'div',
        { class: 'dtp-clock-actions' },
        el('button', {
          class: 'btn btn-sm btn-ghost',
          type: 'button',
          text: 'Cancel',
          title: `Close the time selector for ${formatDate(date)}`,
          'data-clock-cancel': date,
          onclick: () => closeClock()
        }),
        el('button', {
          class: 'btn btn-sm btn-primary',
          type: 'button',
          text: preview ? `Add ${preview}` : 'Add time',
          title: `Add the chosen time to ${formatDate(date)}`,
          disabled: !preview,
          'data-clock-confirm': date,
          onclick: () => confirmClock()
        })
      )
    );
  }


  /** ONE selected day: its name, its times, its own selector, and its own remove. */
  function paintItem(date) {
    const times = [...(selected.get(date) ?? [])].sort(compareTimes);
    const open = clock?.date === date;
    const note = notes.get(date) ?? '';

    const chips = times.length
      ? times.map((time) =>
          el(
            'span',
            { class: 'dtp-chip' },
            el('span', { class: 'dtp-chip-time', text: time }),
            el('button', {
              class: 'dtp-chip-remove',
              type: 'button',
              text: '×',
              title: `Remove ${time} from ${formatDate(date)}`,
              'aria-label': `Remove ${time} from ${formatDate(date)}`,
              'data-remove-time': time,
              'data-date': date,
              onclick: () => removeTime(date, time)
            })
          )
        )
      : [el('span', { class: 'dtp-whole', text: 'No time selected — the whole day is wanted' })];

    return el(
      'div',
      { class: `dtp-item${open ? ' is-editing' : ''}`, 'data-item': date },
      el(
        'div',
        { class: 'dtp-item-head' },
        el(
          'div',
          { class: 'dtp-item-date' },
          el('span', { class: 'dtp-item-day', text: formatDate(date) }),
          el('code', { class: 'dtp-item-iso', text: date })
        ),
        el('button', {
          class: 'btn btn-sm btn-ghost dtp-item-remove',
          type: 'button',
          text: 'Remove',
          title: `Remove ${formatDate(date)} and its times`,
          'data-remove-date': date,
          onclick: () => removeDate(date)
        })
      ),
      el('div', { class: 'dtp-times' }, ...chips),
      el(
        'div',
        { class: 'dtp-item-foot' },
        el('button', {
          class: `btn btn-sm${open ? ' btn-ghost' : ''} dtp-time-add`,
          type: 'button',
          text: open ? 'Close' : 'Add time',
          title: open ? `Close the time selector for ${formatDate(date)}` : `Choose a time on ${formatDate(date)}`,
          'aria-expanded': open ? 'true' : 'false',
          'data-open-clock': date,
          onclick: () => toggleClock(date)
        }),
        open ? null : note ? el('span', { class: 'dtp-note', role: 'status', text: note }) : null
      ),
      open ? clockPanel(date) : null
    );
  }

  /** Repaints the whole control from the state. The view month is state too, so nothing about it resets. */
  function paint() {
    title.textContent = formatMonth(view.year, view.month);
    paintGrid();

    const dates = [...selected.keys()].sort(compareDates);
    const timeCount = dates.reduce((total, date) => total + (selected.get(date)?.size ?? 0), 0);
    const days = `${dates.length} ${dates.length === 1 ? 'day' : 'days'}`;
    const times = `${timeCount} ${timeCount === 1 ? 'time' : 'times'}`;

    listHead.textContent = dates.length ? `${days} · ${times}` : 'Nothing selected';
    empty.hidden = dates.length > 0;
    list.replaceChildren(...dates.map((date) => paintItem(date)));
  }

  paint();

  return {
    root,
    /** The canonical value, as the contract defines it. */
    get value() {
      return read();
    },
    read,
    /** Replaces the whole value (a caller re-rendering a stored one). An unusable value changes nothing. */
    set(next) {
      const trimmed = pruneToWindow(next, now);
      if (trimmed.ok !== true) return;
      selected.clear();
      notes.clear();
      clock = null;
      for (const item of trimmed.value) selected.set(item.date, new Set(item.times));
      // The same rule as the first load: what has passed is dropped, and the notice says so.
      staleNote.textContent = staleMessage(trimmed.dropped);
      staleNote.hidden = trimmed.dropped.length === 0;
      paint();
    },
    isEmpty: () => selected.size === 0
  };
}
