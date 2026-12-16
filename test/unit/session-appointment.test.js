/**
 * Unit test: THE APPOINTMENT PROXY — the egress that ACTUALLY created an account's appointment.
 *
 * WHAT IS REAL: the application, SQLite (migration 23 included), the session manager, the session object, the proxy
 * component and the HTTP routes. WHAT IS A SEAM: Chrome — nothing here launches a browser, and the booking itself is
 * a REPORT, because that is the thing under test (what the server does with what the payload said).
 *
 * The promises pinned here are the feature's own:
 *
 *   1. the value a card shows is the proxy a CONFIRMED booking used — never the session's assigned proxy;
 *   2. a failed attempt never overwrites the last successful one, and a rotation is only a candidate;
 *   3. every snapshot carries the MASKED address, and the EXACT string is served by one narrow, `no-store` route;
 *   4. the record belongs to an account, survives a restart, and a second member never displaces another account's
 *      record;
 *   5. a duplicate report is dropped and a delayed one cannot move the card backwards;
 *   6. missing information is answered honestly — no proxy is ever fabricated.
 *
 * Run with: node test/unit/session-appointment.test.js
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

const scratch = mkdtempSync(join(tmpdir(), 'ify-appointment-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'appointment.db');

const appointment = await import('../../src/session/appointment.js');
const { normalizeProgress } = await import('../../src/session/progress.js');
const store = await import('../../src/session/store.js');
const { createApplication } = await import('../../src/app.js');
const { createLocalServer } = await import('../../src/server.js');
const { authorizedApi, authorize } = await import('../helpers/authorized-app.js');

const app = createApplication({ sessionRecoveryMs: 0, serverApi: authorizedApi() });
await authorize(app, { profileId: null });

const listener = createLocalServer({ app, port: 0 }).listen(0, '127.0.0.1');
await new Promise((resolve) => listener.once('listening', resolve));
const base = `http://127.0.0.1:${listener.address().port}`;

const call = async (method, path, body = undefined) => {
  const answer = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: answer.status, headers: answer.headers, body: await answer.json().catch(() => null) };
};

/** Reports one appointment fact the way the payload's progress event does. */
const report = (session, data, at = null) => {
  const progress = normalizeProgress(data);
  const appointmentReport = appointment.normalizeAppointment(data);
  return session.setProgress(progress.progress, {
    appointment: appointmentReport.ok === true ? appointmentReport.report : null,
    at
  });
};

try {
  // ---------------------------------------------------------------- [1] the mask
  section(1, 'a proxy is masked for a snapshot and kept exact for the copy route');

  check(
    appointment.maskProxy('http://user:secret@proxy.example.com:8080') ===
      'http://user:\u2022\u2022\u2022@proxy.example.com:8080',
    'the credentials are masked, the scheme, the user and the address are not',
    appointment.maskProxy('http://user:secret@proxy.example.com:8080')
  );
  check(
    appointment.maskProxy('https://proxy.example.com:443') === 'https://proxy.example.com:443',
    'an address with no credentials is unchanged (nothing to hide)'
  );
  check(appointment.maskProxy('') === null && appointment.maskProxy(null) === null, 'nothing renders as nothing');
  check(
    appointment.maskProxy('PRX-9355AFD6') === 'PRX-9355AFD6',
    'a bare proxy ID stays readable — it is what a legacy report carries'
  );

  // ---------------------------------------------------------------- [2] the report
  section(2, 'what a payload may say, and what is refused');

  const created = appointment.normalizeAppointment({
    appointmentProxy: 'PRX-AAAA1111',
    appointmentResult: 'created',
    appointment: { id: '4711', date: '2026-02-03', status: 'active', number: 'A-1' },
    appointmentAccount: 'acct@gmail.com',
    appointmentEventId: 'RUN-1.appointment.1',
    appointmentAt: '2026-01-01T10:00:00.000Z'
  });
  check(created.ok === true, 'a full booking report is accepted');
  check(created.report.proxyId === 'PRX-AAAA1111', 'with the proxy ID it names');
  check(created.report.result === 'created', 'and the result word it states');
  check(created.report.appointment?.id === '4711', 'and the appointment reference');
  check(created.report.account === 'acct@gmail.com', 'and the account it belongs to');
  check(created.report.eventId === 'RUN-1.appointment.1', 'and the identity of the report itself');
  check(created.report.at === '2026-01-01T10:00:00.000Z', 'and when the proxy was used');

  const legacy = appointment.normalizeAppointment({ appointmentProxy: 'PRX-AAAA1111' });
  check(
    legacy.ok === true && legacy.report.result === 'created',
    'the legacy carrier (a proxy alone) is read as the success report it always was'
  );

  const computed = appointment.normalizeAppointment({ status: 'success', message: 'BOOK', current: 4, total: 7 });
  check(computed.ok === false && computed.error === 'no_appointment', 'an ordinary step report carries no appointment');

  const badWord = appointment.normalizeAppointment({ appointmentProxy: 'PRX-AAAA1111', appointmentResult: 'maybe' });
  check(
    badWord.ok === false && badWord.error === 'invalid_appointment_result',
    'a result word that is not one of the four is refused by name'
  );

  const badProxy = appointment.normalizeAppointment({
    appointmentProxy: 'http://not a proxy/at all',
    appointmentResult: 'created'
  });
  check(badProxy.ok === false, 'a proxy that is neither an id nor an address is dropped rather than stored');

  const failed = appointment.normalizeAppointment({
    appointmentProxy: 'PRX-BBBB2222',
    appointmentResult: 'failed',
    appointmentReason: 'no slot was free'
  });
  check(failed.ok === true && failed.report.result === 'failed', 'a failed attempt may be reported (it is not a success)');
  check(failed.report.reason === 'no slot was free', 'with the reason it failed');


  // ---------------------------------------------------------------- [3] the merge rules
  section(3, 'only a confirmed creation moves the value, and nothing moves it backwards');

  const base3 = { at: '2026-01-01T10:00:00.000Z', sessionId: 'SESSION-A', groupId: 'GROUP-A', account: { email: 'a@x' } };
  const firstSuccess = appointment.mergeAppointment(null, created.report, { ...base3, proxy: 'http://u:p@h:8080' });
  check(firstSuccess.established === true && firstSuccess.success === true, 'a `created` report establishes the success');
  check(firstSuccess.record.proxyId === 'PRX-AAAA1111', 'with the proxy the payload used');
  check(firstSuccess.record.proxy === 'http://u:p@h:8080', 'and the EXACT string the server resolved for it');
  check(firstSuccess.record.sessionId === 'SESSION-A', 'attributed to the member session that reported');
  check(firstSuccess.record.groupId === 'GROUP-A', 'and to its main session');
  check(firstSuccess.record.account?.email === 'a@x', 'and to the account');

  const failedAfter = appointment.mergeAppointment(firstSuccess.record, failed.report, {
    at: '2026-01-01T11:00:00.000Z',
    account: { email: 'a@x' }
  });
  check(failedAfter.record.proxyId === 'PRX-AAAA1111', 'a FAILED attempt does not overwrite the successful proxy');
  check(failedAfter.record.proxy === 'http://u:p@h:8080', 'nor its exact string');
  check(failedAfter.record.attempt?.result === 'failed', 'the failure is recorded as the current attempt');
  check(failedAfter.success === true, 'and the record still holds a success');

  const pendingAfter = appointment.mergeAppointment(
    firstSuccess.record,
    { result: 'pending', proxyId: 'PRX-CAN9' },
    { at: '2026-01-01T11:30:00.000Z' }
  );
  check(pendingAfter.record.proxyId === 'PRX-AAAA1111', 'a rotation CANDIDATE never becomes the appointment proxy');
  check(pendingAfter.record.attempt?.proxyId === 'PRX-CAN9', 'it is kept apart as the attempt');

  const duplicate = appointment.mergeAppointment(firstSuccess.record, created.report, base3);
  check(duplicate.duplicate === true && duplicate.applied === false, 'the same report identity is not applied twice');

  const delayed = appointment.mergeAppointment(
    firstSuccess.record,
    { ...created.report, eventId: 'RUN-0.appointment.9', proxyId: 'PRX-OLD', at: '2026-01-01T09:00:00.000Z' },
    { at: '2026-01-01T09:00:00.000Z', proxy: 'http://old:old@h:1' }
  );
  check(
    delayed.stale === true && delayed.record.proxyId === 'PRX-AAAA1111',
    'a DELAYED success cannot move the card backwards'
  );

  const existing = appointment.normalizeAppointment({
    appointmentProxy: 'PRX-AAAA1111',
    appointmentResult: 'existing',
    appointment: { id: '4711' }
  });
  const corroborated = appointment.mergeAppointment(firstSuccess.record, existing.report, {
    at: '2026-01-01T12:00:00.000Z'
  });
  check(corroborated.record.proxyId === 'PRX-AAAA1111', 'an `existing` report corroborates the record it matches');
  check(corroborated.record.observedAt === '2026-01-01T12:00:00.000Z', 'and refreshes when it was last seen');

  const existingUnknown = appointment.normalizeAppointment({
    appointmentProxy: 'PRX-OTHER',
    appointmentResult: 'existing',
    appointment: { id: '9999' }
  });
  const notEstablished = appointment.mergeAppointment(null, existingUnknown.report, base3);
  check(
    notEstablished.record.hasSuccess === false,
    'an `existing` report NEVER establishes a successful proxy on its own (the payload did not create it)'
  );

  const otherAppointment = appointment.normalizeAppointment({
    appointmentProxy: 'PRX-AAAA1111',
    appointmentResult: 'existing',
    appointment: { id: '9999' }
  });
  const kept = appointment.mergeAppointment(firstSuccess.record, otherAppointment.report, base3);
  check(kept.record.appointment?.id === '4711', 'a corroboration naming another appointment leaves the record alone');


  // ---------------------------------------------------------------- [4] the aggregate
  section(4, 'the main session aggregates PER ACCOUNT, and never borrows another member’s proxy');

  const viewOf = (record) => appointment.appointmentView(record);
  const memberA = viewOf(
    appointment.mergeAppointment(
      null,
      appointment.normalizeAppointment({
        appointmentProxy: 'PRX-A',
        appointmentResult: 'created',
        appointment: { id: '1' }
      }).report,
      { at: '2026-01-01T10:00:00.000Z', proxy: 'http://a:a@a:1', account: { email: 'a@x' } }
    ).record
  );
  const memberB = viewOf(
    appointment.mergeAppointment(
      null,
      appointment.normalizeAppointment({
        appointmentProxy: 'PRX-B',
        appointmentResult: 'created',
        appointment: { id: '2' }
      }).report,
      { at: '2026-01-01T11:00:00.000Z', proxy: 'http://b:b@b:2', account: { email: 'b@x' } }
    ).record
  );

  const twoIdle = appointment.groupAppointments(
    [
      { id: 'SESSION-A', state: 'IDLE', localProfileId: 'PROFILE-A', appointment: memberA },
      { id: 'SESSION-B', state: 'IDLE', localProfileId: 'PROFILE-B', appointment: memberB }
    ],
    { localProfileId: 'PROFILE-A' }
  );
  check(twoIdle.byProfile.length === 2, 'both accounts keep their own entry');
  check(twoIdle.current?.sessionId === 'SESSION-A', 'the group’s own profile is named when nothing is running');
  check(twoIdle.proxyIds.join(',') === 'PRX-A,PRX-B', 'and both proxies are known');

  const running = appointment.groupAppointments(
    [
      { id: 'SESSION-A', state: 'IDLE', localProfileId: 'PROFILE-A', appointment: memberA },
      { id: 'SESSION-B', state: 'OPEN', localProfileId: 'PROFILE-B', appointment: memberB }
    ],
    { localProfileId: 'PROFILE-A' }
  );
  check(
    running.current?.sessionId === 'SESSION-B',
    'a member that is BEING PROCESSED now wins, even when another profile is the group’s own'
  );

  const failedMemberB = viewOf(
    appointment.mergeAppointment(
      appointment.mergeAppointment(
        null,
        appointment.normalizeAppointment({ appointmentProxy: 'PRX-B', appointmentResult: 'created' }).report,
        { at: '2026-01-01T11:00:00.000Z', proxy: 'http://b:b@b:2', account: { email: 'b@x' } }
      ).record,
      appointment.normalizeAppointment({ appointmentProxy: 'PRX-C', appointmentResult: 'failed' }).report,
      { at: '2026-01-01T12:00:00.000Z' }
    ).record
  );
  const afterFailure = appointment.groupAppointments(
    [
      { id: 'SESSION-A', state: 'IDLE', localProfileId: 'PROFILE-A', appointment: memberA },
      { id: 'SESSION-B', state: 'OPEN', localProfileId: 'PROFILE-B', appointment: failedMemberB }
    ],
    { localProfileId: 'PROFILE-A' }
  );
  check(
    afterFailure.current?.proxyId === 'PRX-B',
    'a member’s later FAILED attempt does not erase its own successful proxy'
  );

  const none = appointment.groupAppointments([
    { id: 'SESSION-A', state: 'IDLE', appointment: null },
    { id: 'SESSION-B', state: 'IDLE', appointment: null }
  ]);
  check(none.current === null && none.byProfile.length === 0, 'no records means nothing to name — never a fabricated one');


  // ---------------------------------------------------------------- [5] one session, end to end
  section(5, 'a member session records it, persists it, and answers the exact string');

  const profile = (await call('POST', '/api/profiles', { label: 'Appointments', gmail: 'appointments@gmail.com' }))
    .body?.profile;
  check(Boolean(profile?.id), 'a local profile exists', String(profile?.id));

  const made = await app.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'appointment-member',
    count: 1,
    includeProxy: false
  });
  check(made.ok === true, 'one session is created (no browser is launched)', String(made.error ?? ''));
  const sessionId = made.created[0].id;
  const session = app.sessions.get(sessionId);

  const added = await call('POST', '/api/proxies', { url: 'http://user:secret@127.0.0.1:9101', label: 'Egress A' });
  const proxyA = added.body?.proxy;
  check(Boolean(proxyA?.id), 'a proxy is stored', JSON.stringify(added.body?.error ?? ''));
  check(session.selectProxy(proxyA.id).ok === true, 'and the session selects it');

  const booking = {
    appointmentProxy: proxyA.id,
    appointmentResult: 'created',
    appointment: { id: '4711', date: '2026-02-03' },
    appointmentAccount: 'appointments@gmail.com',
    appointmentEventId: 'SESSION-TEST.appointment.1',
    appointmentAt: '2026-01-01T10:00:00.000Z'
  };
  const recorded = report(session, booking);
  check(recorded.ok === true && recorded.appointment?.established === true, 'the confirmed booking is recorded');

  const snapshot = (await call('GET', `/api/sessions/${sessionId}`)).body?.session;
  check(snapshot?.appointment?.hasSuccess === true, 'the snapshot says a successful proxy exists');
  check(
    snapshot?.appointment?.proxy === 'http://user:\u2022\u2022\u2022@127.0.0.1:9101',
    'with the proxy MASKED — a snapshot never carries the credential',
    JSON.stringify(snapshot?.appointment?.proxy)
  );
  check(
    !JSON.stringify(snapshot).includes('secret'),
    'and no part of the session snapshot leaks the password',
    JSON.stringify(snapshot?.appointment ?? null)
  );
  check(snapshot?.appointment?.appointment?.id === '4711', 'the appointment reference travels with it');
  check(snapshot?.appointment?.account?.localProfileId === profile.id, 'and it is attributed to the session’s profile');
  check(snapshot?.appointment?.account?.email === 'appointments@gmail.com', 'with the account the payload named');

  const row = await call('GET', `/api/sessions/${sessionId}/appointment-proxy`);
  check(row.status === 200 && row.body?.ok === true, 'the copy route answers', String(row.status));
  check(
    row.body?.proxy === 'http://user:secret@127.0.0.1:9101',
    'with the EXACT string the payload used',
    JSON.stringify(row.body?.proxy)
  );
  check(row.headers.get('cache-control') === 'no-store', 'and it is never cached');
  check(row.body?.masked === 'http://user:\u2022\u2022\u2022@127.0.0.1:9101', 'while also saying what a card may show');
  check(row.body?.usedAt === '2026-01-01T10:00:00.000Z', 'and when that proxy was last used successfully');


  // A ROTATION: the egress moves, and the successful record does not.
  const addedB = await call('POST', '/api/proxies', { url: 'http://user2:secret2@127.0.0.1:9102', label: 'Egress B' });
  const proxyB = addedB.body?.proxy;
  session.selectProxy(proxyB.id);
  report(
    session,
    { appointmentProxy: proxyB.id, appointmentResult: 'pending', appointmentEventId: 'SESSION-TEST.appointment.2' },
    '2026-01-01T11:00:00.000Z'
  );
  check(
    session.status().appointment?.proxyId === proxyA.id,
    'a rotated candidate does NOT become the appointment proxy'
  );

  report(
    session,
    {
      appointmentProxy: proxyB.id,
      appointmentResult: 'failed',
      appointmentReason: 'the portal refused the slot',
      appointmentEventId: 'SESSION-TEST.appointment.3'
    },
    '2026-01-01T11:30:00.000Z'
  );
  check(session.status().appointment?.proxyId === proxyA.id, 'and a FAILED attempt through it does not either');
  check(
    session.status().appointment?.attempt?.result === 'failed',
    'the failure is recorded as the attempt, under the success'
  );
  check(session.status().proxyId === proxyB.id, 'the session’s own proxy row DID move (the two facts are separate)');

  // A NEW SUCCESS THROUGH B REPLACES THE VALUE.
  report(
    session,
    {
      appointmentProxy: proxyB.id,
      appointmentResult: 'created',
      appointment: { id: '4712', date: '2026-02-04' },
      appointmentEventId: 'SESSION-TEST.appointment.4',
      appointmentAt: '2026-01-01T12:00:00.000Z'
    },
    '2026-01-01T12:00:00.000Z'
  );
  check(session.status().appointment?.proxyId === proxyB.id, 'a successful booking through the new proxy replaces it');
  const rowB = await call('GET', `/api/sessions/${sessionId}/appointment-proxy`);
  check(rowB.body?.proxy === 'http://user2:secret2@127.0.0.1:9102', 'and its exact string is what Copy now answers');

  // A DROPPED-AND-RESUMED PROCESS: the record is on the row, not in memory.
  const saved = store.get(sessionId);
  check(saved?.appointment?.proxyId === proxyB.id, 'the successful record is PERSISTED with the session row');
  check(
    saved?.appointment?.proxy === 'http://user2:secret2@127.0.0.1:9102',
    'including the exact string, so the copy route answers after the proxy row is edited'
  );
  check(
    saved?.appointment?.sessionId === sessionId && saved?.appointment?.hasSuccess === true,
    'and it names the member session it belongs to'
  );

  // A PROXY THIS SESSION NEVER RAN THROUGH IS REFUSED BY NAME.
  const addedC = await call('POST', '/api/proxies', { url: 'http://c:c@127.0.0.1:9103', label: 'Egress C' });
  const refused = report(session, {
    appointmentProxy: addedC.body?.proxy?.id,
    appointmentResult: 'created',
    appointmentEventId: 'SESSION-TEST.appointment.5'
  });
  check(
    refused.appointment?.ok === false && refused.appointment?.error === 'proxy_not_used',
    'a proxy the session never used cannot be the one that created its appointment',
    JSON.stringify(refused.appointment ?? null)
  );
  check(session.status().appointment?.proxyId === proxyB.id, 'and the refused claim changed nothing');

  // NOTHING REPORTED IS SAID, NOT INVENTED.
  const fresh = await app.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'no-appointment-yet',
    count: 1,
    includeProxy: false
  });
  const freshId = fresh.created[0].id;
  const empty = await call('GET', `/api/sessions/${freshId}/appointment-proxy`);
  check(
    empty.status === 409 && empty.body?.error === 'no_appointment_proxy',
    'with nothing reported the route refuses by name'
  );
  const freshSnapshot = (await call('GET', `/api/sessions/${freshId}`)).body?.session;
  check(freshSnapshot?.appointment === null, 'and the snapshot claims no appointment proxy at all');


  // ---------------------------------------------------------------- [6] the main session
  section(6, 'the main session answers PER ACCOUNT, and a later failure erases nothing');

  const grouped = await app.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'appointments-group',
    count: 2,
    includeProxy: true
  });
  check(grouped.ok === true, 'a main session with two members is created', String(grouped.error ?? ''));
  const [one, two] = (grouped.created ?? []).map((entry) => entry.id);
  const first = app.sessions.get(one);
  const second = app.sessions.get(two);
  check(first.proxyId !== second.proxyId, 'each member was given its own egress');

  report(
    first,
    {
      appointmentProxy: first.proxyId,
      appointmentResult: 'created',
      appointment: { id: '11' },
      appointmentAccount: 'first@gmail.com',
      appointmentEventId: 'MAIN-1',
      appointmentAt: '2026-01-02T08:00:00.000Z'
    },
    '2026-01-02T08:00:00.000Z'
  );
  const groupAfterFirst = app.sessions.group(grouped.group.id);
  check(
    groupAfterFirst?.appointments?.current?.sessionId === one,
    'the first member’s success is the main session’s answer',
    JSON.stringify(groupAfterFirst?.appointments?.current ?? null)
  );
  check(groupAfterFirst?.appointments?.current?.proxyId === first.proxyId, 'with that member’s own proxy');
  check(
    typeof groupAfterFirst?.appointments?.current?.proxy === 'string' &&
      groupAfterFirst.appointments.current.proxy.startsWith('http://'),
    'and the address a card can print (masked)'
  );
  check(
    groupAfterFirst?.appointments?.current?.account?.email === 'first@gmail.com',
    'naming the account it belongs to'
  );

  report(
    second,
    {
      appointmentProxy: second.proxyId,
      appointmentResult: 'created',
      appointment: { id: '22' },
      appointmentAccount: 'second@gmail.com',
      appointmentEventId: 'MAIN-2',
      appointmentAt: '2026-01-02T09:00:00.000Z'
    },
    '2026-01-02T09:00:00.000Z'
  );
  const groupBoth = app.sessions.group(grouped.group.id);
  check(groupBoth?.appointments?.byProfile?.length === 2, 'both members keep a record of their own');
  check(groupBoth?.appointments?.proxyIds?.length === 2, 'and two distinct proxies are known');

  report(
    second,
    {
      appointmentProxy: second.proxyId,
      appointmentResult: 'failed',
      appointmentReason: 'the portal refused the slot',
      appointmentEventId: 'MAIN-3'
    },
    '2026-01-02T10:00:00.000Z'
  );
  const groupFailed = app.sessions.group(grouped.group.id);
  const secondEntry = groupFailed?.appointments?.byProfile?.find((entry) => entry.sessionId === two);
  const firstEntry = groupFailed?.appointments?.byProfile?.find((entry) => entry.sessionId === one);
  check(secondEntry?.proxyId === second.proxyId, 'a member’s later failure erased nothing');
  check(firstEntry?.proxyId === first.proxyId, 'and the OTHER account’s record is untouched');
  check(
    groupFailed?.appointments?.byProfile?.every((entry) => entry.localProfileId === profile.id),
    'each record names the profile/account it belongs to'
  );

  // ---------------------------------------------------------------- [7] the surfaces
  section(7, 'the cards and the routes read the record — the source contract');

  const card = readFileSync(new URL('../../public/js/components/session-card.js', import.meta.url), 'utf8');
  const group = readFileSync(new URL('../../public/js/components/session-group.js', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../../public/js/pages/sessions.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../../public/css/app.css', import.meta.url), 'utf8');

  check(/Appointment proxy/.test(card), 'the member card names the fact');
  check(/session\?\.appointment/.test(card), 'and reads the SERVER’s record, not the progress carrier alone');
  check(/Last successful use: /.test(card), 'it says when the proxy was last used successfully');
  check(/Account: /.test(card), 'and which account it belongs to');
  check(/copyAppointmentProxy/.test(card), 'the member card offers the copy control');
  check(/appointment-proxy/.test(page), 'the page asks the one route that answers the exact string');
  check(
    /view\.group\?\.appointments/.test(group),
    'the main card reads the SERVER’s per-account aggregate'
  );
  check(/copyAppointmentProxy/.test(group), 'and offers the copy control, naming the member that holds it');
  check(
    /not reported/.test(group) && /appointments\?\.current/.test(group),
    'it says "not reported" only in the branch where nothing is known'
  );
  check(/\.session-appointment-meta\s*\{/.test(css), 'the value has its own presentation (the address, its meta)');
  check(
    /server\.get\('\/api\/sessions\/:id\/appointment-proxy'/.test(
      readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8')
    ),
    'and the exact string has its own narrow route'
  );
  check(
    /Cache-Control.*no-store|no-store/.test(
      readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8')
    ),
    'which is never cached'
  );

  // ---------------------------------------------------------------- [8] the live frame
  section(8, 'the card’s state layer applies the value with the frame, and never twice');

  const { createSessionState } = await import('../../public/js/core/session-state.js');
  const surface = createSessionState();
  const changes = [];
  surface.subscribe((change) => changes.push(change.change));

  const baseSession = {
    id: 'SESSION-LIVE',
    state: 'OPEN',
    updatedAt: '2026-01-01T00:00:00.000Z',
    progress: null,
    appointment: null
  };
  surface.applyEvent({ type: 'session.created', at: 'T-CREATE', session: baseSession });

  const progress = { status: 'success', message: 'BOOK', outcome: 'success', steps: [{ name: 'BOOK', status: 'success' }] };
  const firstFrame = {
    type: 'session.progress',
    sessionId: 'SESSION-LIVE',
    at: 'T-1',
    progress,
    appointment: memberA,
    session: { ...baseSession, progress, appointment: memberA }
  };
  const appliedFrame = surface.applyEvent(firstFrame);
  check(appliedFrame.applied === true, 'the frame that carries the booking is applied');
  check(surface.get('SESSION-LIVE')?.appointment?.proxyId === 'PRX-A', 'so the card holds the new proxy at once');
  check(
    surface.get('SESSION-LIVE')?.appointment?.proxy === 'http://a:a@a:1'.replace('a:a@', 'a:\u2022\u2022\u2022@'),
    'masked, exactly as the server sent it'
  );

  const repeat = surface.applyEvent({ ...firstFrame, at: 'T-2' });
  check(repeat.change === 'unchanged', 'the SAME value delivered again is not a second repaint');

  const cleared = surface.applyEvent({
    type: 'session.progress',
    sessionId: 'SESSION-LIVE',
    at: 'T-3',
    progress,
    appointment: null,
    session: { ...baseSession, progress, appointment: null }
  });
  check(cleared.applied === true && surface.get('SESSION-LIVE')?.appointment === null, 'a cleared record is removed');
  check(changes.includes('progress'), 'and every real change was announced to the page');


} catch (error) {
  fail += 1;
  console.log(`  FAIL  the suite could not run — ${error?.stack ?? error}`);
} finally {
  try {
    await new Promise((resolve) => listener.close(resolve));
  } catch {
    // Already closed.
  }
  try {
    const db = await import('../../src/sqlite/index.js');
    db.close();
  } catch {
    // Already closed.
  }
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  } catch {
    // A locked temporary directory must never fail a suite whose assertions passed.
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

