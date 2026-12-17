/**
 * THE APPOINTMENT PROXY — the egress that ACTUALLY created the appointment an account holds.
 *
 * PURE: no socket, no session, no storage. It takes what a payload reported, validates it, and merges it with the
 * record the local server already holds. `session/session.js` owns the state and `session/manager.js` owns the
 * aggregate; this module owns the RULES, so the server and every surface read one answer.
 *
 * THE THREE PROXIES ARE NOT INTERCHANGEABLE, and this module exists because of it:
 *
 *   SESSION PROXY       the proxy currently assigned to a session (`session.proxy`). A rotation changes it, a
 *                       restart applies it, and it says nothing about any appointment.
 *   APPOINTMENT PROXY   the proxy a booking request went out through. It may fail, and then nothing was created.
 *   SUCCESSFUL PROXY    the proxy that was used when the account DID obtain its active appointment. This is the
 *                       one fact a card shows, and it is only ever written by a report of a confirmed booking —
 *                       never by an assignment, a rotation, or an attempt that started.
 *
 * WHAT A REPORT SAYS (`progress` event, `delivery: 'local'` — the carrier the payload already uses):
 *
 *   appointmentProxy     string   the proxy id the payload used (`PRX-…`), or its URL
 *   appointmentResult    string   `created` | `existing` | `failed` | `pending`
 *   appointment          object   `{ id, date, status, number }` — the appointment the account holds
 *   appointmentAccount   string   the authenticated account the payload is working (an address)
 *   appointmentEventId   string   a STABLE identity for the report (duplicate suppression)
 *   appointmentAt        string   WHEN the proxy was used (ISO); the server's arrival time is the fallback
 *   appointmentReason    string   why a `failed` attempt failed
 *
 * THE MERGE RULES, exactly:
 *
 *   1. A DUPLICATE IS NOT APPLIED. A report whose `eventId` the record already carries is answered `duplicate`.
 *   2. A DELAYED REPORT DOES NOT OVERWRITE A NEWER ONE. A success older than the recorded success's `usedAt` is
 *      answered `stale` and changes nothing — so a re-delivered frame, a resumed page or a late second gateway
 *      cannot move the card backwards.
 *   3. ONLY `created` ESTABLISHES A SUCCESS. `existing` says "the account already had this appointment": it may
 *      CORROBORATE a success the server already holds (same appointment, same proxy) and refresh its timestamps,
 *      but it never names a new successful proxy — the payload cannot know which egress created something it did
 *      not create.
 *   4. `failed` AND `pending` NEVER TOUCH THE SUCCESS. They update the ATTEMPT (the current candidate, and why it
 *      failed), which is a different fact and is displayed as such. A failed attempt therefore cannot erase the
 *      last successful proxy.
 *   5. NOTHING IS INVENTED. No proxy, no success: the record keeps `hasSuccess: false` and a surface says so in
 *      words instead of showing a proxy nobody reported.
 */

/** The result words a report may carry, and the one meaning each has. */
export const APPOINTMENT_RESULTS = Object.freeze(['created', 'existing', 'failed', 'pending']);

/** Bounds: an event is data, not a program. */
export const APPOINTMENT_LIMITS = Object.freeze({ text: 200, id: 64, event: 80 });

/**
 * THE SHAPE OF A PROXY ID — identical to the one `session/progress.js` accepts, because it is the same field and
 * the same alphabet a proxy record's id uses (`PRX-…`). Prose, a name or a URL is not an id.
 */
const PROXY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * THE SHAPE OF A PROXY URL — `scheme://[user[:pass]@]host:port`, the form `proxy/index.js#toLine` produces.
 *
 * A payload may name the proxy it used either way. A URL is accepted because an older or a third-party payload may
 * only know the address; it is stored verbatim (that is what "copy the exact string the payload used" means) but it
 * is never shown unmasked by a snapshot.
 */
const PROXY_URL = /^[a-z][a-z0-9+.-]*:\/\/(?:[^\s@/]+@)?[^\s/:]+:\d{1,5}$/i;

/** An appointment reference: an id the portal issued. */
const APPOINTMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A report's own identity: letters, digits and the separators a run id / timestamp uses. */
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A display string, or null. Never throws, never coerces. */
function text(value, limit = APPOINTMENT_LIMITS.text) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

/** An ISO instant, or null. A value that does not parse is not an instant. */
function instant(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const time = Date.parse(value.trim());
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * A PROXY AS A PERSON MAY READ IT — masked in the middle of its credentials.
 *
 * The one form a snapshot may carry. `http://user:secret@host:8080` reads as `http://user:•••@host:8080`; an
 * address with no credentials is unchanged, because there is nothing to hide. The EXACT value is served by the
 * copy route alone (`GET /api/sessions/:id/appointment-proxy`), which is `no-store` and owner-authenticated.
 */
export function maskProxy(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return null;
  const scheme = raw.indexOf('://');
  const at = raw.lastIndexOf('@');
  if (at < 0) return raw;
  const userinfo = raw.slice(scheme >= 0 ? scheme + 3 : 0, at);
  const sep = userinfo.indexOf(':');
  const user = sep >= 0 ? userinfo.slice(0, sep) : userinfo;
  const address = raw.slice(at + 1);
  const head = scheme >= 0 ? raw.slice(0, scheme + 3) : '';
  return `${head}${user ? `${user}:` : ''}\u2022\u2022\u2022@${address}`;
}

/** A refusal in the shape the rest of the backend uses. */
const refusal = (error, message) => ({ ok: false, error, message });

/**
 * Normalizes the appointment fields of ONE payload report.
 *
 * Every field is optional and a malformed one is DROPPED rather than failing the event — the same rule the
 * progress normalizer follows, so one bad number cannot stop a report. `ok: false` means the report carries no
 * appointment fact at all, which is the ordinary case for a step report.
 *
 * @param {unknown} data - the payload's own progress fields
 * @returns {{ok: true, report: object} | {ok: false, error: string, message: string}}
 */
export function normalizeAppointment(data) {
  if (!isPlainObject(data)) return refusal('invalid_event_data', 'appointment data must be an object');

  /** WHICH PROXY — an id or a URL, never prose. */
  const askedProxy = text(data.appointmentProxy);
  let proxyId = null;
  let proxyUrl = null;
  if (askedProxy) {
    if (PROXY_ID.test(askedProxy)) proxyId = askedProxy;
    else if (PROXY_URL.test(askedProxy)) proxyUrl = askedProxy;
  }

  /** WHAT HAPPENED — the payload's own word, never inferred from the presence of a proxy alone. */
  const askedResult = text(data.appointmentResult, 24);
  const result = askedResult ? askedResult.toLowerCase() : null;
  const known = APPOINTMENT_RESULTS.includes(result) ? result : null;

  /** THE APPOINTMENT REFERENCE, when the payload has one. */
  let appointment = null;
  if (isPlainObject(data.appointment)) {
    const id = text(data.appointment.id);
    const name = id && APPOINTMENT_ID.test(id) ? id : null;
    if (name) {
      appointment = { id: name };
      const date = text(data.appointment.date, 40);
      if (date) appointment.date = date;
      const status = text(data.appointment.status, 40);
      if (status) appointment.status = status;
      const number = text(data.appointment.number, 40);
      if (number) appointment.number = number;
    }
  }

  /**
   * THE LEGACY CARRIER IS A SUCCESS REPORT, NOT AN ASSIGNMENT.
   *
   * The shipped payload sends `{ appointmentProxy }` alone, and only from the step that just created an
   * appointment (`Flow.noteAppointmentProxy`). A report with no `appointmentResult` is therefore read as
   * `created`, which is what it always meant — and the moment a payload states the result, that word is used
   * and nothing is inferred.
   */
  const askedEvent = text(data.appointmentEventId, APPOINTMENT_LIMITS.event);
  const report = {
    result: known ?? (proxyId || proxyUrl ? 'created' : null),
    proxyId,
    proxyUrl,
    account: text(data.appointmentAccount, 254),
    appointment,
    eventId: askedEvent && EVENT_ID.test(askedEvent) ? askedEvent : null,
    at: instant(data.appointmentAt),
    reason: text(data.appointmentReason)
  };

  /** A result that is present but not one of the four is refused by name rather than guessed at. */
  if (askedResult && known === null && result !== '') {
    return refusal(
      'invalid_appointment_result',
      `an appointment result must be one of ${APPOINTMENT_RESULTS.join(', ')}`
    );
  }

  const usable =
    report.proxyId !== null ||
    report.proxyUrl !== null ||
    report.account !== null ||
    report.appointment !== null ||
    report.eventId !== null ||
    report.at !== null ||
    (known !== null && known !== 'created');
  if (!usable) return refusal('no_appointment', 'this report carries no appointment fact');

  return { ok: true, report };
}

/** The attempt (the candidate / the failure) a report describes. Never the success. */
function attemptOf(report, at) {
  return {
    result: report.result ?? 'pending',
    proxyId: report.proxyId ?? null,
    proxy: report.proxyUrl ?? null,
    at,
    eventId: report.eventId ?? null,
    ...(report.reason ? { reason: report.reason } : {})
  };
}

/** Whether two attempts describe the same thing, so a repeat does not repaint a card. */
const sameAttempt = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

/** An empty record, so every merge starts from the same shape. */
function emptyRecord({ sessionId = null, groupId = null } = {}) {
  return {
    sessionId: sessionId ?? null,
    groupId: groupId ?? null,
    proxyId: null,
    proxy: null,
    appointment: null,
    account: null,
    result: null,
    usedAt: null,
    updatedAt: null,
    observedAt: null,
    eventId: null,
    hasSuccess: false,
    attempt: null
  };
}

/**
 * MERGES ONE REPORT INTO THE RECORD THE SERVER HOLDS.
 *
 * The rules are the module note's, in order: duplicate, stale, success-only-on-`created`, and a failure that never
 * touches the success. The answer says what the merge DID (`applied`, `duplicate`, `stale`, `established`) so a
 * caller can decide whether a surface needs to be told.
 *
 * @param {object|null} previous - the stored record (or null)
 * @param {object} report - one `normalizeAppointment(...).report`
 * @param {object} context
 * @param {string} context.at - the instant the server accepted the report (ISO)
 * @param {string|null} [context.sessionId] - the MEMBER session that reported (from the trusted context)
 * @param {string|null} [context.groupId] - its main session, when it belongs to one
 * @param {object|null} [context.account] - the account/profile the server attributes the report to
 * @param {string|null} [context.proxy] - the EXACT proxy string the server resolved for the reported proxy id
 * @returns {{record: object, applied: boolean, duplicate: boolean, stale: boolean, established: boolean,
 *   success: boolean}}
 */
export function mergeAppointment(
  previous,
  report,
  { at = null, sessionId = null, groupId = null, account = null, proxy = null } = {}
) {
  const prev = isPlainObject(previous) ? previous : null;
  const incoming = isPlainObject(report) ? report : {};
  const usedAt = incoming.at ?? at ?? null;
  const attempt = attemptOf(incoming, usedAt);
  const base = prev ?? emptyRecord({ sessionId, groupId });

  // 1. A DUPLICATE IS NOT APPLIED.
  if (incoming.eventId && prev?.eventId === incoming.eventId) {
    return {
      record: prev,
      applied: false,
      duplicate: true,
      stale: false,
      established: false,
      success: base.hasSuccess === true
    };
  }

  // EVERY report is an attempt, and the attempt is always the newest one the server saw.
  const next = {
    ...base,
    sessionId: sessionId ?? base.sessionId ?? null,
    groupId: groupId ?? base.groupId ?? null,
    attempt
  };
  const held = base.hasSuccess === true && Boolean(base.proxyId || base.proxy);
  const attemptChanged = !sameAttempt(prev?.attempt, attempt);

  const sameAppointment = Boolean(
    incoming.appointment?.id && base.appointment?.id && incoming.appointment.id === base.appointment.id
  );
  const sameProxy = Boolean(incoming.proxyId && base.proxyId && incoming.proxyId === base.proxyId);

  // 3a. `existing` — CORROBORATION of a success we already hold, and nothing more.
  if (incoming.result === 'existing') {
    if (held && (sameAppointment || (sameProxy && incoming.appointment === null))) {
      const newer = usedAt === null || base.usedAt === null || usedAt >= base.usedAt;
      if (!newer) {
        return { record: next, applied: attemptChanged, duplicate: false, stale: true, established: false, success: true };
      }
      next.observedAt = at ?? usedAt;
      next.updatedAt = at ?? usedAt;
      return { record: next, applied: true, duplicate: false, stale: false, established: false, success: true };
    }
    /**
     * IT NAMES SOMETHING WE NEVER RECORDED — the recorded success stands and this is only an attempt. A payload
     * cannot turn "the account already had an appointment" into "this proxy created it".
     */
    return {
      record: next,
      applied: attemptChanged,
      duplicate: false,
      stale: false,
      established: false,
      success: held
    };
  }

  // 4. `failed` / `pending` / a report with no result: the success is NOT touched.
  if (incoming.result !== 'created') {
    return {
      record: next,
      applied: attemptChanged,
      duplicate: false,
      stale: false,
      established: false,
      success: held
    };
  }

  // 2. A DELAYED SUCCESS DOES NOT MOVE THE CARD BACKWARDS.
  if (held && base.usedAt && usedAt && usedAt < base.usedAt) {
    return { record: next, applied: attemptChanged, duplicate: false, stale: true, established: false, success: true };
  }

  // THE SUCCESS IS WRITTEN — the proxy the payload used, the appointment it produced, the account it belongs to.
  next.proxyId = incoming.proxyId ?? base.proxyId ?? null;
  next.proxy = proxy ?? incoming.proxyUrl ?? base.proxy ?? null;
  next.appointment = incoming.appointment ?? base.appointment ?? null;
  next.account = account ?? base.account ?? null;
  next.result = 'created';
  next.usedAt = usedAt ?? at ?? null;
  next.updatedAt = at ?? usedAt ?? null;
  next.eventId = incoming.eventId ?? base.eventId ?? null;
  next.hasSuccess = Boolean(next.proxyId || next.proxy);

  return {
    record: next,
    applied: true,
    duplicate: false,
    stale: false,
    /** A SUCCESS WAS ESTABLISHED only when it did not exist before AND a proxy was actually named. */
    established: !held && next.hasSuccess === true,
    success: next.hasSuccess === true
  };
}

/**
 * ONE RECORD AS A SURFACE READS IT — the exact proxy MASKED, the ids intact.
 *
 * The record itself keeps the exact string (that is what the copy route answers); every snapshot goes through
 * here, so no list, no stream frame and no page ever carries a proxy password.
 *
 * @param {object|null} record
 * @returns {object|null}
 */
export function appointmentView(record) {
  if (!isPlainObject(record)) return null;
  const attempt = isPlainObject(record.attempt) ? record.attempt : null;
  const hasSuccess = record.hasSuccess === true && Boolean(record.proxyId || record.proxy);
  if (!hasSuccess && !attempt) return null;

  return {
    hasSuccess,
    /**
     * THE SUCCESSFUL PROXY, masked. `proxy` is the address a person reads; `proxyId` is what the copy route and
     * the aggregate key on. A legacy report carries only an id, and then `proxy` is that id — the honest thing to
     * show when the server has no credential to mask.
     */
    proxyId: typeof record.proxyId === 'string' && record.proxyId ? record.proxyId : null,
    proxy: typeof record.proxy === 'string' && record.proxy ? maskProxy(record.proxy) : null,
    appointment: isPlainObject(record.appointment) ? { ...record.appointment } : null,
    account: isPlainObject(record.account) ? { ...record.account } : null,
    result: typeof record.result === 'string' ? record.result : null,
    usedAt: typeof record.usedAt === 'string' ? record.usedAt : null,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
    observedAt: typeof record.observedAt === 'string' ? record.observedAt : null,
    eventId: typeof record.eventId === 'string' ? record.eventId : null,
    attempt: attempt
      ? {
          result: typeof attempt.result === 'string' ? attempt.result : 'pending',
          proxyId: typeof attempt.proxyId === 'string' ? attempt.proxyId : null,
          proxy: typeof attempt.proxy === 'string' ? maskProxy(attempt.proxy) : null,
          at: typeof attempt.at === 'string' ? attempt.at : null,
          ...(typeof attempt.reason === 'string' && attempt.reason ? { reason: attempt.reason } : {})
        }
      : null
  };
}

/** The instant a success carries, for ordering. An unparsable value counts as unknown (0). */
const successInstant = (entry) => {
  const time = Date.parse(String(entry?.usedAt ?? ''));
  return Number.isFinite(time) ? time : 0;
};


/**
 * THE ACCOUNT A SUCCESS BELONGS TO — the key a main session keeps ONE successful member session under.
 *
 * An appointment belongs to an authenticated ACCOUNT, and the payload names it (`appointmentAccount`), so the
 * account's address is the first key. A payload that names no account is keyed by the profile the session ran as
 * (`localProfileId`, then the contract `profileId`), and a session with neither falls back to the installation
 * root. The order matters: two members of one main session working the SAME local profile but different accounts
 * are two records, not one.
 *
 * The key is used by the group's persisted map (`session_groups.success_by_profile`), so it must be stable across a
 * restart and across the live/stored shapes of the same record.
 *
 * @param {object} entry - an appointment view, or an aggregate entry
 * @returns {string}
 */
export function successKeyOf(entry = {}) {
  const account = isPlainObject(entry?.account) ? entry.account : {};
  const email = typeof account.email === 'string' ? account.email.trim().toLowerCase() : '';
  if (email) return email;
  // The account a report carries also names the profile it was authenticated as, so a record with no address is
  // keyed by the same profile the aggregate uses — never by "unknown".
  const accountLocal = typeof account.localProfileId === 'string' ? account.localProfileId.trim() : '';
  if (accountLocal) return accountLocal;
  const accountProfile = typeof account.profileId === 'string' ? account.profileId.trim() : '';
  if (accountProfile) return accountProfile;
  const local = typeof entry?.localProfileId === 'string' ? entry.localProfileId.trim() : '';
  if (local) return local;
  const profile = typeof entry?.profileId === 'string' ? entry.profileId.trim() : '';
  if (profile) return profile;
  return 'installation-root';
}

/** One aggregate entry as the successful-session reference a main session exposes. */
function successReference(entry, key) {
  return {
    key,
    /** THE MEMBER SESSION that completed the application step — the only id a surface may act on. */
    sessionId: entry.sessionId ?? null,
    label: typeof entry.label === 'string' ? entry.label : '',
    profileId: entry.profileId ?? null,
    localProfileId: entry.localProfileId ?? null,
    account: isPlainObject(entry.account) ? { ...entry.account } : null,
    proxyId: entry.proxyId ?? null,
    proxy: entry.proxy ?? null,
    appointment: isPlainObject(entry.appointment) ? { ...entry.appointment } : null,
    result: entry.result ?? null,
    usedAt: entry.usedAt ?? null,
    eventId: entry.eventId ?? null
  };
}


/**
 * THE MAIN SESSION'S OWN ANSWER — one success PER AUTHENTICATED ACCOUNT, and which of them is current.
 *
 * WHY IT IS COMPUTED HERE. The card used to read the value out of whichever child happened to report last, so a
 * member that merely rotated and reported more recently could displace another account's record. An appointment
 * belongs to the ACCOUNT that booked it, so the aggregate keeps one entry per child/account and this function —
 * not arrival order — decides which entry the card's headline describes:
 *
 *   1. a success belonging to a child that is CURRENTLY BEING PROCESSED (OPEN) wins — that is the account the main
 *      session is working right now;
 *   2. otherwise the success of the main session's OWN profile (`localProfileId`) — the account this group was
 *      created for;
 *   3. otherwise the most recent success, which is the only one left to name.
 *
 * A SUCCESS IS A SUCCESS WHATEVER FORM THE PROXY ARRIVED IN. The payload may name the egress by its record id
 * (`PRX-…`) or, from an older or third-party payload, by its address (`scheme://user:pass@host:port`). Both were
 * accepted by `mergeAppointment` and stored with `hasSuccess: true`; requiring an id here dropped the address form
 * from the headline, so a main session whose member HAD created an appointment still printed "not reported". A
 * success therefore qualifies when it names a proxy either way, and `proxyId` remains what the copy route and the
 * id-specific readers use.
 *
 * A member's own record is never borrowed by another: `byProfile` keeps one entry per child, each naming its own
 * account, proxy and appointment.
 *
 * @param {Array<object>} children - child snapshots (`session.status()` or a stored row)
 * @param {{localProfileId?: string|null}} [options]
 * @returns {{current: object|null, byProfile: object[], proxyIds: string[], successes: object[]}}
 */
export function groupAppointments(children, { localProfileId = null } = {}) {
  const list = Array.isArray(children) ? children.filter((child) => isPlainObject(child)) : [];

  const entries = [];
  for (const child of list) {
    const appointment = isPlainObject(child.appointment) ? child.appointment : null;
    if (!appointment) continue;
    const hasSuccess = appointment.hasSuccess === true;
    const attempt = isPlainObject(appointment.attempt) ? appointment.attempt : null;
    if (!hasSuccess && !attempt) continue;

    /** A SUCCESS NAMES ITS PROXY — by id or by address. An empty claim is not one. */
    const proxyId =
      hasSuccess && typeof appointment.proxyId === 'string' && appointment.proxyId ? appointment.proxyId : null;
    const proxy =
      hasSuccess && typeof appointment.proxy === 'string' && appointment.proxy ? appointment.proxy : null;
    const succeeded = hasSuccess && Boolean(proxyId || proxy);

    entries.push({
      /** THE MEMBER SESSION this record belongs to — the only session the copy route may ask. */
      sessionId: typeof child.id === 'string' && child.id ? child.id : null,
      label: typeof child.label === 'string' ? child.label : '',
      state: typeof child.state === 'string' ? child.state : null,
      running: child.state === 'OPEN',
      profileId: child.profileId ?? null,
      localProfileId: child.localProfileId ?? null,
      account: appointment.account ?? null,
      hasSuccess: succeeded,
      proxyId,
      proxy,
      appointment: succeeded ? appointment.appointment ?? null : null,
      result: succeeded ? appointment.result ?? null : null,
      eventId: appointment.eventId ?? null,
      usedAt: appointment.usedAt ?? null,
      updatedAt: appointment.updatedAt ?? null,
      observedAt: appointment.observedAt ?? null,
      attempt: succeeded ? null : attempt
    });
  }

  const successes = entries.filter((entry) => entry.hasSuccess === true);
  const byMostRecent = [...successes].sort((left, right) => successInstant(right) - successInstant(left));

  const current =
    byMostRecent.find((entry) => entry.running === true) ??
    (localProfileId ? byMostRecent.find((entry) => entry.localProfileId === localProfileId) : undefined) ??
    byMostRecent[0] ??
    null;

  return {
    current,
    byProfile: entries,
    proxyIds: [...new Set(successes.map((entry) => entry.proxyId).filter(Boolean))],
    /** The successes ONLY — the entries a "successful member session" reference may be taken from. */
    successes
  };
}

/**
 * THE SUCCESSFUL MEMBER SESSIONS A MAIN SESSION KEEPS — one per authenticated account/profile.
 *
 * TWO SOURCES, ONE ANSWER:
 *
 *   the AGGREGATE   computed from the children this process holds right now (`groupAppointments`). It is the
 *                   freshest view, and it names the member session, its proxy and its appointment.
 *   the STORED MAP  `session_groups.success_by_profile` — written the moment a success was established and kept
 *                   when the main session reaches its final target. It is what survives a member row being
 *                   unloaded, a process restart, or the group's own completion, so the main card can still open the
 *                   member that actually completed the application step.
 *
 * The aggregate wins per key (it is derived from the authoritative child record); the stored entry fills in a profile
 * whose member is no longer listed. `current` follows the appointment the card headlines: the aggregate's current
 * success when it is one, else the stored primary (`successSessionId`), else the most recent success. It is NEVER
 * "the most recently updated member" or "the first member available" — a session that did not complete a successful
 * application is not a candidate at all.
 *
 * @param {object} input
 * @param {object|null} input.appointments - `groupAppointments(...)`
 * @param {object|null} input.stored - `{ byProfile, sessionId, at }` as the group row keeps it
 * @returns {{current: object|null, byProfile: object[], sessionId: string|null}}
 */
export function successfulSessions({ appointments = null, stored = null } = {}) {
  const byKey = new Map();

  for (const entry of Array.isArray(stored?.byProfile) ? stored.byProfile : []) {
    if (!isPlainObject(entry) || typeof entry.sessionId !== 'string' || !entry.sessionId) continue;
    const key = typeof entry.key === 'string' && entry.key ? entry.key : successKeyOf(entry);
    byKey.set(key, { ...successReference({ ...entry, usedAt: entry.usedAt ?? entry.at ?? null }, key), at: entry.at ?? null });
  }

  const aggregate = Array.isArray(appointments?.byProfile) ? appointments.byProfile : [];
  for (const entry of aggregate) {
    if (entry?.hasSuccess !== true || (!entry.proxyId && !entry.proxy)) continue;
    if (typeof entry.sessionId !== 'string' || !entry.sessionId) continue;
    const key = successKeyOf(entry);
    /**
     * How this reference was last confirmed. The card states it as the last successful use, so it is the record's
     * own `usedAt` — never the moment the page read it.
     */
    byKey.set(key, { ...successReference(entry, key), at: entry.usedAt ?? null });
  }

  const byProfile = [...byKey.values()];

  /** The aggregate's headline success, when the account it names is one of the successes. */
  const headline = appointments?.current ?? null;
  const headlineKey = headline?.hasSuccess === true && headline?.sessionId ? successKeyOf(headline) : null;

  const byMostRecent = [...byProfile].sort((left, right) => successInstant(right) - successInstant(left));
  const storedId = typeof stored?.sessionId === 'string' && stored.sessionId ? stored.sessionId : null;

  const current =
    (headlineKey ? byProfile.find((entry) => entry.key === headlineKey) ?? null : null) ??
    (storedId ? byProfile.find((entry) => entry.sessionId === storedId) ?? null : null) ??
    byMostRecent[0] ??
    null;

  return { current, byProfile, sessionId: current?.sessionId ?? null };
}

