/**
 * Unit test: THE SUCCESSFUL MEMBER SESSION, ITS APPOINTMENT PROXY, AND THE LOCAL TELEGRAM ALERT.
 *
 * WHAT IS REAL: the application, SQLite (migrations 23 and 24 included), the session manager, the session object, the
 * proxy component, the Telegram controller and the HTTP routes. WHAT IS A SEAM: Chrome — nothing here launches a
 * browser, and an appointment is a REPORT the payload sends, because that is what the server consumes.
 *
 * The promises pinned here are the ones this build had to fix:
 *
 *   1. the main session keeps the EXACT member session that completed the application step — per authenticated
 *      account — and still names it after its final target (completion, siblings stopped, reload);
 *   2. the main card's appointment proxy is never "not reported" when a member really created an appointment, in
 *      ID or address form, and a failed attempt never replaces the successful one;
 *   3. an appointment confirmation that arrives after the run stopped is recorded instead of thrown away;
 *   4. `Open successful session` resolves THAT member and refuses anything else — it never falls back to "the last
 *      active" or "the first available" session;
 *   5. a Telegram alert for a selected LOCAL event does not depend on the remote main server: an event whose
 *      `server` delivery failed still alerts, while an event that originated remotely never does.
 *
 * Run with: node test/unit/session-success.test.js
 */

import { mkdtempSync, readFileSync } from 'node:fs';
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

const scratch = mkdtempSync(join(tmpdir(), 'ify-success-'));
process.env.BLS_DATA_DIR = scratch;
process.env.LOCAL_DATA_DIR = scratch;
process.env.LOCAL_DB = join(scratch, 'success.db');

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

/** A whole workflow finished successfully — the group's own completion rule. */
const COMPLETE = {
  status: 'success',
  message: 'finished',
  outcome: 'success',
  current: 3,
  total: 3,
  steps: [
    { name: 'AUTH', status: 'success' },
    { name: 'BOOK', status: 'success' },
    { name: 'OTP', status: 'success' }
  ]
};

try {
  // ------------------------------------------------- [1] the reference, as pure data
  section(1, 'a successful member reference is keyed by ACCOUNT and never invented');

  check(
    appointment.successKeyOf({ account: { email: 'A@X.com' } }) === 'a@x.com',
    'the authenticated account keys the reference (normalized)'
  );
  check(
    appointment.successKeyOf({ account: { localProfileId: 'PROFILE-1' } }) === 'PROFILE-1',
    'a record with no account falls back to the local profile'
  );
  check(appointment.successKeyOf({}) === 'installation-root', 'and nothing at all is the installation root');

  const view = (id, proxy, extra = {}) =>
    appointment.appointmentView(
      appointment.mergeAppointment(
        null,
        appointment.normalizeAppointment({ appointmentProxy: proxy, appointmentResult: 'created', appointment: { id } })
          .report,
        { at: '2026-01-01T10:00:00.000Z', proxy: `http://u:p@h${id}:1`, account: { email: `a${id}@x` }, ...extra }
      ).record
    );

  const firstView = view('1', 'PRX-ONE');
  const secondView = view('2', 'PRX-TWO', { at: '2026-01-01T11:00:00.000Z' });
  const aggregate = appointment.groupAppointments([
    { id: 'SESSION-1', state: 'IDLE', label: 'one', localProfileId: 'PROFILE-1', appointment: firstView },
    { id: 'SESSION-2', state: 'IDLE', label: 'two', localProfileId: 'PROFILE-1', appointment: secondView }
  ]);
  const references = appointment.successfulSessions({ appointments: aggregate, stored: null });
  check(references.byProfile.length === 2, 'one reference per authenticated account', String(references.byProfile.length));
  check(references.sessionId === 'SESSION-2', 'the most recent success is the headline when nothing else decides');
  check(references.current?.proxyId === 'PRX-TWO', 'and it names that member’s own proxy');

  const storedMap = {
    sessionId: 'SESSION-1',
    at: '2026-01-01T10:00:00.000Z',
    byProfile: [
      {
        key: 'a1@x',
        sessionId: 'SESSION-1',
        proxyId: 'PRX-ONE',
        proxy: 'http://u:•••@h1:1',
        usedAt: '2026-01-01T10:00:00.000Z'
      }
    ]
  };
  const merged = appointment.successfulSessions({
    appointments: appointment.groupAppointments([{ id: 'SESSION-2', state: 'IDLE', appointment: secondView }]),
    stored: storedMap
  });
  check(merged.byProfile.length === 2, 'the stored reference fills in a member this process no longer lists');
  check(merged.sessionId === 'SESSION-2', 'while the LIVE aggregate keeps the headline it earned');

  const urlOnly = appointment.appointmentView(
    appointment.mergeAppointment(
      null,
      appointment.normalizeAppointment({ appointmentProxy: 'http://u:p@egress.example:9000', appointmentResult: 'created' })
        .report,
      { at: '2026-01-01T10:00:00.000Z' }
    ).record
  );
  const urlAggregate = appointment.groupAppointments([{ id: 'SESSION-U', state: 'IDLE', appointment: urlOnly }]);
  check(
    urlAggregate.current?.sessionId === 'SESSION-U',
    'an appointment reported as an ADDRESS is a success too — it is never dropped as "not reported"',
    JSON.stringify(urlAggregate.current ?? null)
  );
  check(
    urlAggregate.current?.proxy === 'http://u:•••@egress.example:9000',
    'and the aggregate carries it masked'
  );

  // ------------------------------------------- [2] one main session, end to end
  section(2, 'the main session keeps the member that completed the application step, per account');

  const profile = (await call('POST', '/api/profiles', { label: 'Success', gmail: 'success@gmail.com' })).body?.profile;
  check(Boolean(profile?.id), 'a local profile exists', String(profile?.id));

  // A GROUP THAT RUNS THROUGH PROXIES NEEDS THEM — the batch allocates one per member.
  const egressA = await call('POST', '/api/proxies', { url: 'http://first-a:pass@127.0.0.1:9200', label: 'Egress A' });
  const egressB = await call('POST', '/api/proxies', { url: 'http://first-b:pass@127.0.0.1:9201', label: 'Egress B' });
  check(Boolean(egressA.body?.proxy?.id) && Boolean(egressB.body?.proxy?.id), 'two proxies are stored');

  const grouped = await app.sessions.createFromProfile({
    localProfileId: profile.id,
    label: 'success-group',
    count: 2,
    includeProxy: true
  });
  check(grouped.ok === true, 'a main session with two members is created', String(grouped.error ?? ''));
  const groupId = grouped.group.id;
  const [oneId, twoId] = (grouped.created ?? []).map((entry) => entry.id);
  const firstMember = app.sessions.get(oneId);
  const secondMember = app.sessions.get(twoId);
  check(firstMember.proxyId !== secondMember.proxyId, 'each member has its own egress');

  report(secondMember, {
    appointmentProxy: secondMember.proxyId,
    appointmentResult: 'created',
    appointment: { id: '22' },
    appointmentAccount: 'second@gmail.com',
    appointmentEventId: 'SUCCESS-2',
    appointmentAt: '2026-01-02T09:00:00.000Z'
  });

  let group = app.sessions.group(groupId);
  check(group?.success?.current?.sessionId === twoId, 'the successful member is the one that really booked', JSON.stringify(group?.success ?? null));
  check(group?.successSessionId === twoId, 'and the flat reference names it too');
  check(group?.successfulSession?.proxyId === secondMember.proxyId, 'with its successful appointment proxy');
  check(group?.successfulSession?.account?.email === 'second@gmail.com', 'and the account it belongs to');
  check(group?.appointments?.current?.sessionId === twoId, 'the card’s headline agrees with the reference');

  const storedRow = store.getGroup(groupId);
  check(storedRow?.successSessionId === twoId, 'the reference is PERSISTED on the parent row, not only derived');
  const storedSuccess = store.groupSuccessMap(groupId);
  check(storedSuccess.byProfile.length === 1 && storedSuccess.byProfile[0].sessionId === twoId, 'and the per-account map holds it');

  // THE OTHER ACCOUNT KEEPS ITS OWN REFERENCE.
  report(firstMember, {
    appointmentProxy: firstMember.proxyId,
    appointmentResult: 'created',
    appointment: { id: '11' },
    appointmentAccount: 'first@gmail.com',
    appointmentEventId: 'SUCCESS-1',
    appointmentAt: '2026-01-02T08:00:00.000Z'
  });
  group = app.sessions.group(groupId);
  check(group?.success?.byProfile?.length === 2, 'a second account adds its own reference');
  check(
    group.success.byProfile.some((entry) => entry.sessionId === oneId) &&
      group.success.byProfile.some((entry) => entry.sessionId === twoId),
    'each member is named independently'
  );

  // A FAILED ATTEMPT BY THE SAME ACCOUNT CHANGES NOTHING.
  report(secondMember, {
    appointmentProxy: secondMember.proxyId,
    appointmentResult: 'failed',
    appointmentReason: 'the portal refused the slot',
    appointmentEventId: 'SUCCESS-3'
  });
  group = app.sessions.group(groupId);
  const secondReference = group?.success?.byProfile?.find((entry) => entry.sessionId === twoId);
  check(secondReference?.proxyId === secondMember.proxyId, 'a failed attempt never replaces the successful reference');
  check(secondReference?.appointment?.id === '22', 'nor the appointment it produced');

  // A SUCCESSFUL BOOKING THROUGH ANOTHER PROXY REPLACES THE REFERENCE FOR THAT ACCOUNT.
  const otherProxy = await call('POST', '/api/proxies', { url: 'http://second-b:pass@127.0.0.1:9202', label: 'Egress B' });
  secondMember.selectProxy(otherProxy.body?.proxy?.id);
  report(secondMember, {
    appointmentProxy: otherProxy.body?.proxy?.id,
    appointmentResult: 'created',
    appointment: { id: '23' },
    appointmentAccount: 'second@gmail.com',
    appointmentEventId: 'SUCCESS-4',
    appointmentAt: '2026-01-02T12:00:00.000Z'
  });
  group = app.sessions.group(groupId);
  const replaced = group?.success?.byProfile?.find((entry) => entry.sessionId === twoId);
  check(replaced?.proxyId === otherProxy.body?.proxy?.id, 'a later success through another egress moves that account’s reference');
  check(replaced?.appointment?.id === '23', 'and names the appointment it created');

  // ------------------------------------------- [3] the final target keeps the reference
  section(3, 'the reference survives the main session’s final target, and Open resolves THAT member');

  report(secondMember, COMPLETE);
  group = app.sessions.group(groupId);
  check(group?.winner?.sessionId === twoId, 'the group is decided: a winner is claimed');
  check(group?.successSessionId === twoId, 'and the successful member is still the one recorded');

  const atTarget = store.groupSuccessMap(groupId);
  check(atTarget.byProfile.length === 2, 'every account’s reference is written at completion', String(atTarget.byProfile.length));
  check(
    atTarget.byProfile.find((entry) => entry.sessionId === twoId)?.proxyId === otherProxy.body?.proxy?.id,
    'with the successful proxy, exactly as it was'
  );

  // A MEMBER THAT IS NOT THE SUCCESS CANNOT BE OPENED AS ONE.
  const wrong = await call('POST', `/api/session-groups/${groupId}/successful-session/open`, { sessionId: 'SESSION-NOPE' });
  check(wrong.status === 409 && wrong.body?.error === 'not_successful_session', 'a session that did not complete the step is refused by name', JSON.stringify(wrong.body ?? null));

  // THE REFERENCE IS READ WITHOUT TOUCHING ANYTHING.
  const read = await call('GET', `/api/session-groups/${groupId}/successful-session`);
  check(read.status === 200 && read.body?.session?.sessionId === twoId, 'the route answers the successful member');
  check(read.body?.success?.current?.proxyId === otherProxy.body?.proxy?.id, 'with its successful proxy');

  // OPENING IT NAMES THAT MEMBER — and a finished workflow may also show its browser.
  secondMember.reveal = async () => ({
    ok: true,
    sessionId: secondMember.id,
    visibility: 'headful',
    alreadyVisible: false,
    handoff: true,
    url: 'https://example.test/',
    completed: true
  });
  const opened = await call('POST', `/api/session-groups/${groupId}/successful-session/open`, {});
  check(opened.status === 200, 'the Open route accepts the main session', JSON.stringify(opened.body ?? null));
  check(opened.body?.result?.sessionId === twoId, 'and resolves the recorded successful member — never another');
  check(opened.body?.result?.revealed === true, 'showing its browser through the same controlled handoff as Open');
  check(opened.body?.result?.proxyId === otherProxy.body?.proxy?.id, 'while still reporting the successful proxy it holds');

  const namedOpen = await call('POST', `/api/session-groups/${groupId}/successful-session/open`, { sessionId: oneId });
  check(namedOpen.body?.result?.sessionId === oneId, 'a named account’s reference can be opened on its own');

  const unknown = await call('GET', '/api/session-groups/GROUP-NOT-THERE/successful-session');
  check(unknown.status === 404 && unknown.body?.error === 'unknown_group', 'an unknown main session is a 404, not a guess');

  // ------------------------------------------- [4] a late confirmation is not lost
  section(4, 'an appointment confirmed after the run stopped is still recorded');

  const lateCreated = await app.sessions.create({
    mode: 'headless',
    localProfileId: profile.id,
    proxyId: firstMember.proxyId,
    label: 'late-booking'
  });
  const lateId = lateCreated.session?.id ?? lateCreated.created?.[0]?.id;
  const lateSession = app.sessions.get(lateId);
  check(lateSession?.isOpen !== true, 'the session is not open (it was never started)');

  const stepOnly = app.sessions.progress({
    sessionId: lateId,
    data: { status: 'success', message: 'AUTH', current: 1, total: 3 }
  });
  check(stepOnly.ok === false && stepOnly.error === 'session_not_open', 'a STEP report is still refused for a run that is not live');

  const late = app.sessions.progress({
    sessionId: lateId,
    data: {
      appointmentProxy: firstMember.proxyId,
      appointmentResult: 'created',
      appointment: { id: '99' },
      appointmentAccount: 'late@gmail.com',
      appointmentEventId: 'LATE-1',
      appointmentAt: '2026-01-03T09:00:00.000Z'
    }
  });
  check(late.ok === true && late.late === true, 'but its APPOINTMENT is recorded, not thrown away', JSON.stringify(late));
  check(app.sessions.appointmentProxyRow(lateId)?.ok === true, 'so the exact string is available to copy');
  check(
    app.sessions.get(lateId)?.status()?.appointment?.appointment?.id === '99',
    'and the member’s own card names the appointment'
  );

  // ------------------------------------------- [5] the surfaces read the new reference
  section(5, 'the main card, the page and the routes describe the same fact');

  const groupCode = readFileSync(new URL('../../public/js/components/session-group.js', import.meta.url), 'utf8');
  const pageCode = readFileSync(new URL('../../public/js/pages/sessions.js', import.meta.url), 'utf8');
  const manageCode = readFileSync(new URL('../../public/js/components/session-manage.js', import.meta.url), 'utf8');
  const serverCode = readFileSync(new URL('../../src/server.js', import.meta.url), 'utf8');
  const managerCode = readFileSync(new URL('../../src/session/manager.js', import.meta.url), 'utf8');
  const appointmentCode = readFileSync(new URL('../../src/session/appointment.js', import.meta.url), 'utf8');
  const storeCode = readFileSync(new URL('../../src/session/store.js', import.meta.url), 'utf8');
  const sqliteCode = readFileSync(new URL('../../src/sqlite/index.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../../public/css/app.css', import.meta.url), 'utf8');

  check(/view\.group\?\.success/.test(groupCode), 'the main card reads the SERVER’s successful-session reference');
  check(/view\.group\?\.appointments/.test(groupCode), 'and still reads the per-account appointment aggregate');
  check(/Open successful session/.test(groupCode), 'it offers the action in words');
  check(/openSuccessfulSession/.test(groupCode), 'wired to the page’s handler');
  check(/successful-session\/open/.test(pageCode), 'the page asks the one route that opens that member');
  check(/focusSessionId/.test(pageCode) && /focusSessionId/.test(manageCode), 'and the Manage view is told which member to show');
  check(/server\.get\('\/api\/session-groups\/:id\/successful-session'/.test(serverCode), 'the reference has its own read route');
  check(/openSuccessful/.test(managerCode), 'the manager owns the resolution (never the request)');
  check(/successfulSessions/.test(appointmentCode) && /successKeyOf/.test(appointmentCode), 'the aggregate owns the per-account rule');
  check(/recordGroupSuccess/.test(storeCode) && /groupSuccessMap/.test(storeCode), 'and the parent persists it');
  check(/group-successful-session/.test(sqliteCode), 'with a migration that adds the columns');
  check(/\.session-card\.is-focus/.test(css), 'the focused member has its own presentation');

  // ------------------------------------------- [6] Telegram: LOCAL events only
  section(6, 'a selected local event alerts even when the remote leg fails; a remote event never does');

  const { createTelegramController } = await import('../../src/telegram/controller.js');
  const { createSessionBridge } = await import('../../src/browser/bridge.js');
  const settings = await import('../../src/config/settings.js');

  settings.remove('telegram');
  const sent = [];
  const bot = {
    async sendMessage(token, chatId, text) {
      sent.push({ chatId, text });
      return { ok: true, result: { message_id: sent.length } };
    },
    async getMe() {
      return { ok: true, result: { username: 'ify_bot' } };
    },
    async getUpdates() {
      return { ok: true, result: [] };
    }
  };

  const manifest = {
    id: 'blsify',
    version: '1.0.0',
    schema: {
      events: [
        { type: 'slots', delivery: 'server', description: 'Available appointment slots were found.' },
        { type: 'book', delivery: 'server' },
        { type: 'actions', delivery: 'local' }
      ]
    },
    pages: []
  };
  const pipeline = {
    active: () => ({ ok: true, id: 'blsify', version: '1.0.0', record: { manifest } })
  };

  const NOTIFY_SESSION = 'SESSION-TELEGRAM-1';
  const telegram = createTelegramController({
    payloads: pipeline,
    bot,
    file: join(scratch, 'telegram.key'),
    sleep: async () => {},
    localSession: (id) => id === NOTIFY_SESSION,
    log: { info() {}, warn() {}, problem() {} }
  });

  const saved = telegram.save({ botToken: '123456789:AAH7h2Qk9Lm3Np5Rr8Tt1Vv4Wx6Yz0', chatId: '-1001234567890' });
  check(saved.ok === true, 'a Telegram configuration is saved');
  check(telegram.selectEvents(['slots']).ok === true, 'and only the interesting event is selected');
  check(telegram.setEnabled(true).telegram?.enabled === true, 'and delivery is enabled');

  const quiet = { info() {}, warn() {}, problem() {} };
  const buildBridge = (dispatch) =>
    createSessionBridge({
      sessionId: NOTIFY_SESSION,
      token: 'bridge-token',
      frame: () => ({ tabId: 1, frameId: 0 }),
      page: () => ({ id: 'IFY-PAGE' }),
      dataScope: { forSession: () => ({ ok: true, controller: { get: async () => ({ ok: true, value: null }) } }) },
      events: {
        dispatch,
        declares: (type) => ['slots', 'book', 'actions'].includes(type)
      },
      telegram,
      sessions: { pageNavigation: async () => ({ ok: true }) },
      payloads: pipeline,
      authorized: () => ({ ok: true }),
      ops: {},
      log: quiet
    });

  // THE REMOTE LEG FAILS — and the alert is still delivered, because the event is local.
  const failing = buildBridge(async () => ({ ok: false, error: 'not_delivered', message: 'the main server is unreachable' }));
  const answer = await failing.request(
    {},
    {
      token: 'bridge-token',
      use: 'event.send',
      payload: { type: 'slots', name: 'EVNT-AB12-CD34', data: { title: 'A slot appeared' } },
      url: 'https://morocco.blsinternational.com/appointment'
    }
  );
  check(answer.ok === false && answer.code === 'not_delivered', 'the remote refusal is still the answer the payload receives');
  await telegram.idle();
  check(sent.length === 1, 'and the LOCAL event produced exactly one Telegram message', String(sent.length));
  check(sent[0]?.text?.includes('Event: slots'), 'naming the manifest event');
  check(sent[0]?.text?.includes(`Session: ${NOTIFY_SESSION}`), 'and the local session that emitted it');
  check(!JSON.stringify(sent[0]).includes('123456789:'), 'never the token');

  // AN UNSELECTED EVENT IS NEVER DELIVERED.
  const bookAnswer = await failing.request(
    {},
    {
      token: 'bridge-token',
      use: 'event.send',
      payload: { type: 'book', name: 'EVNT-BO12-OK34', data: {} },
      url: 'https://morocco.blsinternational.com/appointment'
    }
  );
  check(bookAnswer.ok === false, 'an unselected event is still refused by the remote leg');
  await telegram.idle();
  check(sent.length === 1, 'and produces no message');

  // AN EVENT THE LOCAL MANIFEST DOES NOT DECLARE IS NOT AN ALERT EITHER.
  const foreign = await failing.request(
    {},
    {
      token: 'bridge-token',
      use: 'event.send',
      payload: { type: 'from-another-instance', name: 'EVNT-FO11-RE12', data: {} },
      url: 'https://morocco.blsinternational.com/appointment'
    }
  );
  await telegram.idle();
  check(foreign.ok === false && sent.length === 1, 'a foreign event name alerts nobody');

  // A REMOTE ORIGIN IS REFUSED OUTRIGHT, WHATEVER THE NAME.
  const remote = telegram.noteEvent(
    { type: 'slots', name: 'EVNT-RE00-MO00', sessionId: NOTIFY_SESSION, at: new Date().toISOString() },
    { origin: 'remote', sessionId: NOTIFY_SESSION }
  );
  await telegram.idle();
  check(remote.skipped === 'remote_origin', 'an event that originated remotely is rejected by name');
  check(sent.length === 1, 'and sends nothing');

  // A LOCAL ORIGIN THAT NAMES SOMEBODY ELSE'S SESSION IS REFUSED TOO.
  const foreignSession = telegram.noteEvent(
    { type: 'slots', name: 'EVNT-NO00-TL00', sessionId: 'SESSION-SOMEONE-ELSE', at: new Date().toISOString() },
    { origin: 'local-session', sessionId: 'SESSION-SOMEONE-ELSE' }
  );
  check(foreignSession.skipped === 'not_local', 'a session this local server does not own is rejected');
  await telegram.idle();
  check(sent.length === 1, 'and sends nothing');

  // THE SAME EMISSION DELIVERED TWICE IS ONE MESSAGE.
  const repeated = buildBridge(async () => ({ ok: true, type: 'slots', event: { id: 'EVT-1' } }));
  const frame = {
    token: 'bridge-token',
    use: 'event.send',
    payload: { type: 'slots', name: 'EVNT-DU12-PE34', data: {} },
    url: 'https://morocco.blsinternational.com/appointment'
  };
  await repeated.request({}, frame);
  await repeated.request({}, frame);
  await telegram.idle();
  check(sent.length === 2, 'a re-delivered frame produces no second message', String(sent.length));

  const trail = telegram.diagnostics({ limit: 100 });
  const steps = new Set(trail.map((entry) => entry.step));
  check(
    steps.has('received') && steps.has('queued') && steps.has('delivered'),
    'the diagnostic trail records receipt, queueing and delivery',
    [...steps].join(',')
  );
  check(steps.has('rejected'), 'and records a refusal');
  check(
    trail.some((entry) => entry.code === 'remote_origin') && trail.some((entry) => entry.code === 'not_local'),
    'distinguishing a remote origin from a session this server does not own'
  );
  check(!JSON.stringify(trail).includes('123456789:'), 'the trail never contains the token');
  check(!JSON.stringify(trail).includes('@'), 'and no address');

  const listed = await call('GET', '/api/telegram/diagnostics');
  check(listed.status === 200 && Array.isArray(listed.body?.diagnostics), 'GET /api/telegram/diagnostics serves the trail');
  check(!JSON.stringify(listed.body).includes('123456789:'), 'with no token in it');
} finally {
  await app.shutdown?.();
  await new Promise((resolve) => listener.close(resolve));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
