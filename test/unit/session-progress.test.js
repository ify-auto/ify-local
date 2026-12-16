/**
 * Unit test: payload progress — the contract, the arithmetic, the sounds, and the wiring.
 *
 * WHAT IS REAL: `src/session/progress.js`, `public/js/core/audio.js` and the pure helpers of
 * `public/js/components/progress.js`, imported exactly as the server and the panel import them. The
 * listeners, the socket and the DOM are NOT simulated here; the real end-to-end delivery is covered by
 * the progress section of `contract/session-socket-lane.test.js`.
 *
 * Run with: node test/unit/session-progress.test.js
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STEP_LIMIT,
  STEP_OUTCOMES,
  TEXT_LIMIT,
  isStopStatus,
  mergeProgress,
  normalizeProgress,
  stepStatusOf
} from '../../src/session/progress.js';
import { barWidth, formatPercent, progressPercent, sessionProgress } from '../../public/js/components/progress.js';
import {
  AUDIO_FILES,
  audioUrl,
  createAudioService,
  progressStatusOf,
  shouldPlayProgressAudio,
  silentProgress
} from '../../public/js/core/audio.js';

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
const localRoot = join(here, '..', '..');
const read = (...parts) => readFileSync(join(localRoot, ...parts), 'utf8');
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ');

// ------------------------------------------------------------- [1] the contract
section(1, 'the progress object is open: no status enum, every field optional');

const full = normalizeProgress({
  status: 'Processing',
  audio: 'notification',
  message: 'Checking applicant information',
  current: 3,
  total: 7,
  ignored: 'anything'
});
check(full.ok === true, 'a complete progress event is accepted', JSON.stringify(full));
check(full.progress?.status === 'Processing', 'the status is carried verbatim');
check(full.progress?.message === 'Checking applicant information', 'the message is carried');
check(full.progress?.audio === 'notification', 'the logical sound is carried');
check(full.progress?.current === 3 && full.progress?.total === 7, 'the numbers are carried');
check(!('ignored' in (full.progress ?? {})), 'an unknown property is ignored, not stored');

const arbitrary = normalizeProgress({ status: 'Waiting for the applicant to finish 2FA' });
check(arbitrary.ok === true && arbitrary.progress.status === 'Waiting for the applicant to finish 2FA', 'an arbitrary status is accepted');
check(arbitrary.progress.current === null && arbitrary.progress.total === null, 'missing numbers are null, not zero');
check(arbitrary.progress.message === null && arbitrary.progress.audio === null, 'missing message/audio are null');

const messageOnly = normalizeProgress({ message: 'still working' });
check(messageOnly.ok === true, 'a message without a status is a valid progress event');
const numbersOnly = normalizeProgress({ current: 1.5, total: 2.5 });
check(numbersOnly.ok === true && numbersOnly.progress.current === 1.5, 'decimal values are preserved');
const zeroTotal = normalizeProgress({ current: 0, total: 0 });
check(zeroTotal.ok === true && zeroTotal.progress.total === 0, 'a zero total is a value, not a missing one');

const badNumbers = normalizeProgress({ status: 'Working', current: '3', total: Number.POSITIVE_INFINITY });
check(badNumbers.ok === true, 'invalid numbers do not fail the event');
check(badNumbers.progress.current === null && badNumbers.progress.total === null, 'and are dropped instead of rendered');
check(normalizeProgress({ status: 'x', current: -1 }).progress.current === null, 'a negative count is refused');
check(normalizeProgress({ status: 'x', total: Number.NaN }).progress.total === null, 'NaN is refused');

const long = normalizeProgress({ status: 'x'.repeat(TEXT_LIMIT + 50), message: `  spaced  ` });
check(long.progress.status.length === TEXT_LIMIT, 'a long string is capped', String(long.progress.status.length));
check(long.progress.message === 'spaced', 'a string is trimmed');

check(normalizeProgress(null).ok === false, 'null is refused');
check(normalizeProgress([]).ok === false, 'an array is refused');
check(normalizeProgress('processing').ok === false, 'a string is refused');
check(normalizeProgress({}).ok === false, 'an object with no usable field is refused');
check(normalizeProgress({ irrelevant: true }).ok === false, 'unknown fields alone are not progress');
check(normalizeProgress({}).error === 'invalid_event_data', 'the refusal carries a stable code');

// ------------------------------------------------------------- [1.5] step outcomes and stop
section(1.5, 'step outcomes are the payload’s status values, and a stop skips the remainder');

check(STEP_OUTCOMES.join(',') === 'success,fail,skip,done', 'the four supported outcomes are declared (success, fail, skip, done)');
check(stepStatusOf('success') === 'success' && stepStatusOf(' SUCCESS ') === 'success', 'success is recognized');
check(stepStatusOf('fail') === 'fail' && stepStatusOf('failed') === 'fail', 'fail/failed are the same outcome');
check(stepStatusOf('skip') === 'skip' && stepStatusOf('skipped') === 'skip', 'skip/skipped are the same outcome');
check(stepStatusOf('Processing') === null && stepStatusOf(42) === null, 'any other status is a banner, not an outcome');

check(isStopStatus('stop') === true && isStopStatus('STOPPED') === true, 'stop/stopped mean the automation ended');
check(isStopStatus('stopping') === false && isStopStatus(null) === false, 'nothing else is mistaken for a stop');

const outcomeReport = normalizeProgress({ status: 'success', message: 'S01 sign-in', current: 1, total: 3 });
check(outcomeReport.ok === true && outcomeReport.progress.outcome === 'success', 'a step outcome is normalized');
check(outcomeReport.progress.stopped === false, 'and is not a stop');

const stopReport = normalizeProgress({ status: 'stop', current: 2, total: 3 });
check(stopReport.ok === true && stopReport.progress.stopped === true, 'a stop report is recognized');

const explicitSteps = normalizeProgress({
  status: 'success',
  steps: [
    { name: 'S01 sign-in', status: 'success' },
    { label: 'S02 consent', outcome: 'failed' },
    { name: 'S03 appointment', status: 'skipped' }
  ]
});
check(
  explicitSteps.ok === true && explicitSteps.progress.steps?.length === 3,
  'an explicit steps list is normalized',
  JSON.stringify(explicitSteps.progress?.steps)
);
check(
  explicitSteps.progress.steps?.map((step) => step.status).join(',') === 'success,fail,skip',
  'with the three outcomes preserved'
);
check(normalizeProgress({ steps: [{ name: 'pending', status: 'running' }] }).ok === false, 'a step with no supported outcome is not usable progress');

// THE CARD ACCUMULATES STEPS FROM THE PAYLOAD'S OWN REPORTS.
const step1 = mergeProgress(null, normalizeProgress({ status: 'success', message: 'S01 sign-in', current: 1, total: 3 }).progress);
check(step1.steps?.length === 1 && step1.steps[0].status === 'success', 'the first outcome is the first step');
check(step1.steps[0].name === 'S01 sign-in', 'the payload message names the step');
check(step1.current === 1 && step1.total === 3, 'and its position/total are kept');

const step2 = mergeProgress(step1, normalizeProgress({ status: 'fail', message: 'S02 consent', current: 2, total: 3 }).progress);
check(step2.steps?.map((step) => step.status).join(',') === 'success,fail', 'a failure is recorded as its own step');
check(step2.steps[1].name === 'S02 consent', 'with the failed step’s own name');

const step3 = mergeProgress(step2, normalizeProgress({ status: 'skip', message: 'S03 appointment', current: 3, total: 3 }).progress);
check(step3.steps?.map((step) => step.status).join(',') === 'success,fail,skip', 'a skip is recorded beside them');
check(step3.finished !== true, 'an ordinary outcome does not finish the display');

// STOP TO SKIP: everything not already success/fail becomes skip, and the display finishes.
const stopped = mergeProgress(step1, normalizeProgress({ status: 'stop', current: 1, total: 3 }).progress);
check(stopped.finished === true && stopped.stopped === true, 'a stop finishes the display');
check(
  stopped.steps?.map((step) => step.status).join(',') === 'success,skip,skip',
  'and marks every remaining uncompleted step as skip',
  JSON.stringify(stopped.steps)
);
check(stopped.current === 3 && stopped.total === 3, 'the finished bar is complete, not stranded');
check(stopped.steps?.[1]?.name === 'Step 2' && stopped.steps?.[2]?.name === 'Step 3', 'unnamed steps are named by position');

const stoppedAfterFail = mergeProgress(step2, normalizeProgress({ status: 'stopped', current: 2, total: 4 }).progress);
check(
  stoppedAfterFail.steps?.map((step) => step.status).join(',') === 'success,fail,skip,skip',
  'a stop keeps completed outcomes and skips the rest',
  JSON.stringify(stoppedAfterFail.steps)
);

// A corrupt total cannot allocate an unbounded list.
const huge = mergeProgress(null, normalizeProgress({ status: 'stop', total: 10_000_000 }).progress);
check(huge.steps?.length === STEP_LIMIT, 'a stop caps the step list at the documented limit', String(huge.steps?.length));

// A banner update never erases the steps already recorded.
const banner = mergeProgress(step1, normalizeProgress({ status: 'Waiting for 2FA', message: 'still waiting' }).progress);
check(banner.steps?.length === 1 && banner.steps[0].status === 'success', 'a banner update keeps the step list');
check(banner.status === 'Waiting for 2FA', 'while showing the payload’s current status');
// A STEP THAT HAS ONLY STARTED IS SHOWN AS SOON AS IT IS REPORTED. The position the payload names gets a row
// immediately, as `pending`, so the card shows the work in flight instead of appearing a step behind.
const running = mergeProgress(step1, normalizeProgress({ status: 'running', message: 'GUARD', current: 1, total: 8 }).progress);
check(running.status === 'running' && running.message === 'GUARD', 'a step in flight is displayed by name');
check(running.outcome === null, 'and is not recorded as an outcome');

const working = mergeProgress(step1, normalizeProgress({ status: 'running', message: 'GUARD', current: 2, total: 8 }).progress);
check(working.steps?.length === 2, 'the step being worked on is recorded the moment it is reported', JSON.stringify(working.steps));
check(working.steps?.[1]?.status === 'pending', 'as pending', String(working.steps?.[1]?.status));
check(working.steps?.[1]?.name === 'GUARD', 'named by the payload’s own message');

// THE OUTCOME REPLACES IT, and a later banner for the same position never reopens it.
const worked = mergeProgress(working, normalizeProgress({ status: 'success', current: 2, total: 8 }).progress);
check(worked.steps?.[1]?.status === 'success', 'the outcome replaces the pending row', JSON.stringify(worked.steps));
check(worked.steps?.[1]?.name === 'GUARD', 'keeping the label it was reported with');
const reopened = mergeProgress(worked, normalizeProgress({ status: 'running', message: 'GUARD again', current: 2, total: 8 }).progress);
check(reopened.steps?.[1]?.status === 'success', 'a later banner never reopens a decided step', JSON.stringify(reopened.steps));

// AND A STOP STILL SKIPS WHAT WAS ONLY PENDING.
const pendingThenStop = mergeProgress(
  mergeProgress(null, normalizeProgress({ status: 'running', message: 'OTP', current: 2, total: 3 }).progress),
  normalizeProgress({ status: 'stop', total: 3 }).progress
);
check(pendingThenStop.steps?.length === 3, 'the stop fills the declared total', JSON.stringify(pendingThenStop.steps));
check(pendingThenStop.steps?.[1]?.status === 'skip', 'and the step that was pending becomes skip', JSON.stringify(pendingThenStop.steps));
check(pendingThenStop.steps?.[0]?.name === 'Step 1', 'the gap the payload never named is named by position');
check(running.audio === null, 'with no sound attached');

// An explicit steps list replaces the accumulated one.
const replaced = mergeProgress(step1, normalizeProgress({ steps: [{ name: 'whole run', status: 'skip' }] }).progress);
check(replaced.steps?.length === 1 && replaced.steps[0].name === 'whole run', 'an explicit list replaces the steps');


section(2, 'the bar is computed, clamped and never divides by zero');

const percent = progressPercent(3, 7);
check(Math.abs(percent - 42.857142857) < 0.0001, '3 / 7 is 42.857…%', String(percent));
check(formatPercent(percent) === '42.9', 'and is shown with one decimal');
check(formatPercent(progressPercent(0, 5)) === '0', 'zero is shown as 0, not 0.0');
check(formatPercent(progressPercent(5, 5)) === '100', 'a complete bar is 100');
check(barWidth(percent) === percent, 'a normal percentage is the bar width');
check(barWidth(progressPercent(9, 7)) === 100, 'a percentage above 100 is clamped for the bar');
check(barWidth(progressPercent(0, 5)) === 0, 'a zero percentage is an empty bar');
check(progressPercent(1, 0) === null, 'a zero total has no percentage');
check(progressPercent(1, -1) === null, 'a negative total has no percentage');
check(progressPercent(undefined, 5) === null, 'a missing current has no percentage');
check(progressPercent(Number.NaN, 5) === null, 'NaN has no percentage');
check(progressPercent(2, Number.POSITIVE_INFINITY) === null, 'an infinite total has no percentage');
check(barWidth(progressPercent(2, Number.POSITIVE_INFINITY)) === 0, 'an impossible bar is empty, not NaN');
check(formatPercent(null) === null, 'no percentage formats to null');

// ------------------------------------------------------------- [3] the sounds
section(3, 'the shipped MP3s, the eleven-name vocabulary, and the every-event-is-heard rule');

const mediaRoot = join(localRoot, 'src', 'media');
const mediaFiles = readdirSync(mediaRoot);
const REQUIRED_SOUNDS = [
  'success',
  'accept',
  'done',
  'next',
  'in',
  'out',
  'deny',
  'error',
  'stuck',
  'notice',
  'notification'
];
check(REQUIRED_SOUNDS.every((name) => Object.prototype.hasOwnProperty.call(AUDIO_FILES, name)), 'every required sound name is defined (11)');
check(Object.keys(AUDIO_FILES).length === REQUIRED_SOUNDS.length + 1, 'and `warning` is kept for an older payload (12 in all)');
for (const [type, file] of Object.entries(AUDIO_FILES)) {
  check(mediaFiles.includes(file), `the asset for ${type} exists (${file})`);
  check(existsSync(join(mediaRoot, file)), `and is a real file (${file})`);
}
check(audioUrl('notification') === '/media/notification.mp3', 'a logical name becomes a local URL');
check(audioUrl(' Notification ') === '/media/notification.mp3', 'and is trimmed');
check(audioUrl('alarm') === null, 'an unknown name has no URL');
check(audioUrl(null) === null && audioUrl('../secret') === null, 'nothing can escape the /media mapping');

check(shouldPlayProgressAudio({ status: 'Processing', audio: 'notification' }) === true, 'an event with a known sound is heard');
check(
  shouldPlayProgressAudio({ status: 'Processing', audio: 'notice' }) === true,
  'a REPEATED status is still an event, so its own sound is played'
);
check(
  shouldPlayProgressAudio({ status: 'success', message: 'GUARD', audio: 'success' }) === true,
  'a second `success` step is heard (the payload attached a sound to it)'
);
check(shouldPlayProgressAudio({ status: 'Processing', audio: 'unknown' }) === false, 'an unknown sound is skipped');
check(shouldPlayProgressAudio({ message: 'no audio' }) === false, 'an event that names no sound is silent');
check(shouldPlayProgressAudio(null) === false, 'a missing progress object is silent');
check(progressStatusOf({ status: '  A  ' }) === 'A', 'the status is trimmed');
check(progressStatusOf({ status: 42 }) === null, 'a non-string status is null');
check(silentProgress({ silent: true }) === true, 'a bookkeeping republish is recognized as silent');
check(silentProgress({}) === false && silentProgress(null) === false, 'and a real report is not');

// THE RULE, AS THE PAGE APPLIES IT: every non-silent frame with a sound is played, in order.
const heard = [];
const emit = (payload) => {
  if (payload.progress && silentProgress(payload) !== true && shouldPlayProgressAudio(payload.progress))
    heard.push(payload.progress.audio);
  return payload;
};
emit({ progress: { status: 'success', message: 'AUTH', audio: 'success' } });
emit({ progress: { status: 'success', message: 'GUARD', audio: 'success' } });
emit({ progress: { status: 'running', message: 'APPLICATION' } });
emit({ progress: { status: 'fail', message: 'APPLICATION', audio: 'error' } });
emit({ progress: { status: 'stopped', message: 'bye' }, silent: true });
emit({ progress: null });
check(heard.join(',') === 'success,success,error', 'three sounds for two identical statuses, and none for a running/silent frame', heard.join(','));

// ------------------------------------------------------------- [4] the audio service
section(4, 'one element per sound, reused; a blocked autoplay never throws');

const created = [];
class FakeAudio {
  constructor(src) {
    this.src = src;
    this.preload = '';
    this.currentTime = 99;
    this.muted = false;
    this.paused = true;
    this.plays = 0;
    created.push(this);
  }
  play() {
    this.plays += 1;
    this.paused = false;
    if (FakeAudio.blocked) {
      this.paused = true;
      const error = new Error('blocked');
      error.name = 'NotAllowedError';
      return Promise.reject(error);
    }
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}
FakeAudio.blocked = false;

const service = createAudioService({ AudioCtor: FakeAudio });
const first = await service.play('notification');
check(first.ok === true, 'a known sound plays');
check(created.length === 1 && created[0].src.endsWith('/media/notification.mp3'), 'one element exists for that sound');
await service.play('notification');
check(created.length === 1, 'a second play reuses the SAME element');
check(created[0].currentTime === 0, 'and restarts it from the beginning');
const unknown = await service.play('alarm');
check(unknown.ok === false && unknown.reason === 'unknown_type', 'an unknown sound is skipped');
check(created.length === 1, 'and creates no element');

FakeAudio.blocked = true;
const blocked = await service.play('error');
check(blocked.ok === false && blocked.reason === 'blocked', 'a refused autoplay is reported, not thrown');
check(blocked.error === 'NotAllowedError', 'with the browser reason kept');
FakeAudio.blocked = false;

const primed = service.prime();
check(primed.ok === true && primed.primed === true, 'the first gesture primes the service');
await Promise.resolve();
await Promise.resolve();
check(created.length === Object.keys(AUDIO_FILES).length, 'every shipped sound is prepared once');
const playingNotification = created.find((entry) => entry.src.endsWith('/media/notification.mp3'));
check(
  playingNotification.paused === false && playingNotification.muted === false,
  'the in-flight notification is left playing (priming never mutes an audible sound)'
);
check(
  created.filter((entry) => entry !== playingNotification).every((entry) => entry.paused === true && entry.muted === false),
  'the other sounds are left paused and unmuted'
);
const before = created.reduce((sum, entry) => sum + entry.plays, 0);
service.prime();
check(created.reduce((sum, entry) => sum + entry.plays, 0) === before, 'a second gesture does nothing');

// ------------------------------------------------------------- [4.5] the rendered section
section(4.5, 'the progress section renders status, message, honest values and a clamped bar');

/** The smallest DOM `el()` needs, so the REAL component can be exercised without a browser. */
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attributes = {};
    this.className = '';
    this.textContent = '';
    this.style = {};
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  append(...children) {
    for (const child of children) this.children.push(child);
  }
}
globalThis.document = {
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => ({ nodeType: 3, textContent: String(text), children: [] })
};

const byClass = (node, name) => {
  if (!node) return [];
  const own = String(node.className ?? '').split(/\s+/).includes(name) ? [node] : [];
  return [...own, ...(node.children ?? []).flatMap((child) => byClass(child, name))];
};

const rendered = sessionProgress({
  status: 'Processing',
  message: 'Checking applicant information',
  current: 3,
  total: 7
});
check(rendered !== null, 'a progress object renders one section');
check(byClass(rendered, 'session-progress-status')[0]?.textContent === 'Processing', 'the status is the payload’s, verbatim');
check(
  byClass(rendered, 'session-progress-message')[0]?.textContent === 'Checking applicant information',
  'the message is shown'
);
check(byClass(rendered, 'session-progress-values')[0]?.textContent === '3 / 7', 'the real values are shown');
check(byClass(rendered, 'session-progress-percent')[0]?.textContent === '42.9%', 'and the calculated percentage');
const track = byClass(rendered, 'session-progress-track')[0] ?? null;
check(track?.attributes.role === 'progressbar', 'the bar is a progressbar for assistive technology');
check(track?.attributes['aria-valuenow'] === '43', 'with a clamped, rounded value', String(track?.attributes['aria-valuenow']));
const fill = byClass(rendered, 'session-progress-fill')[0] ?? null;
check(Math.abs(parseFloat(fill?.style?.width ?? 'NaN') - percent) < 0.001, 'and a fill width that is the percentage', fill?.style?.width);

const over = sessionProgress({ status: 'Flooded', current: 9, total: 7 });
check(parseFloat(byClass(over, 'session-progress-fill')[0]?.style.width ?? 'NaN') === 100, 'a fill is clamped at 100');
check(byClass(over, 'session-progress-percent')[0]?.textContent === '100%', 'the displayed percentage is clamped too');
check(byClass(over, 'session-progress-values')[0]?.textContent === '9 / 7', 'while the real values are unchanged');

const noNumbers = sessionProgress({ status: 'Waiting', message: 'for a human' });
check(noNumbers !== null, 'status and message render without numbers');
check(byClass(noNumbers, 'session-progress-track').length === 0, 'with no bar');
check(byClass(noNumbers, 'session-progress-values').length === 0, 'and no invented values');

const zero = sessionProgress({ status: 'Starting', current: 0, total: 0 });
check(byClass(zero, 'session-progress-track').length === 0, 'a zero total draws no bar');
check(byClass(zero, 'session-progress-values')[0]?.textContent === '0 / 0', 'but its real values are shown');

check(sessionProgress({}) === null, 'an empty progress object renders nothing');
check(sessionProgress(null) === null, 'and a null one renders nothing');
check(sessionProgress({ audio: 'notification', executionId: 'EXEC-1' }) === null, 'an audio-only event renders NO empty row');
check(sessionProgress({ status: '   ', message: '', current: null, total: null }) === null, 'nor does blank text');

const beforeMessage = byClass(sessionProgress({ status: 'Processing', message: 'A' }), 'session-progress-message')[0];
const afterMessage = byClass(sessionProgress({ status: 'Processing', message: 'B' }), 'session-progress-message')[0];
check(beforeMessage?.textContent === 'A' && afterMessage?.textContent === 'B', 'a message updates while the status stays');
check(beforeMessage?.attributes.title === 'A', 'and the whole message is available as a title');

// THE STEP ROWS: one per outcome, each with its own class, word and tone.
const stepsRendered = sessionProgress({
  status: 'stop',
  current: 3,
  total: 3,
  finished: true,
  steps: [
    { name: 'S01 sign-in', status: 'success' },
    { name: 'S02 consent', status: 'fail' },
    { name: 'S03 appointment', status: 'skip' },
    { name: 'not reported yet', status: 'pending' }
  ]
});
const stepNodes = byClass(stepsRendered, 'session-progress-step');
check(stepNodes.length === 4, 'one badge per step — including the one still running', String(stepNodes.length));
check(
  stepNodes.map((node) => node.className).join('|') ===
    'session-progress-step is-success|session-progress-step is-fail|session-progress-step is-skip|session-progress-step is-pending',
  'each badge carries its own outcome class',
  stepNodes.map((node) => node.className).join('|')
);
check(
  stepNodes.map((node) => byClass(node, 'session-progress-step-status')[0]?.textContent).join(',') ===
    'Success,Failed,Skipped,Running',
  'each badge prints a clear status word',
  stepNodes.map((node) => byClass(node, 'session-progress-step-status')[0]?.textContent).join(',')
);
check(
  byClass(stepNodes[0], 'session-progress-step-label')[0]?.textContent === 'S01 sign-in',
  'a row shows the payload’s own step name'
);
// THE STEPS ARE ONE LINEAR ROW OF BADGES — the token a card, a manage view and a CSS reader can all rely on.
const cardsCss = read('public', 'css', 'cards.css');
check(
  /\.session-progress-steps \{[\s\S]*?flex-direction: row;/.test(cardsCss),
  'the steps are laid out as ONE row (they wrap, they never stack into a list)'
);
check(
  /\.session-progress-step \{[\s\S]*?border-radius: var\(--radius-pill\);/.test(cardsCss),
  'each step is drawn as a badge'
);
check(/\.session-progress-step\.is-pending \{/.test(cardsCss), 'and a step that is still running has its own tone');
check(
  /pending: ['"]Running['"]/.test(read('public', 'js', 'components', 'progress.js')),
  'the badge prints "Running" for the step the payload is working on'
);
check(
  byClass(stepsRendered, 'session-progress')[0]?.className.includes('is-finished'),
  'a finished display is marked as finished'
);
check(
  byClass(sessionProgress({ steps: [{ name: 'only a step', status: 'success' }] }), 'session-progress').length === 1,
  'a step list alone still renders its section'
);


// ------------------------------------------------------------- [5] the wiring
section(5, 'the event is terminated locally, displayed by the card, and never forwarded');

const page = read('public', 'js', 'pages', 'sessions.js');
const pageCode = codeOf(page);
const cardCode = read('public', 'js', 'components', 'session-card.js');
const streamCode = read('public', 'js', 'core', 'session-stream.js');
check(/["']session\.progress["']/.test(page), 'the page subscribes to the progress event');
check(
  /sessionProgress\(session\?\.progress \?\? null\)/.test(cardCode),
  'the card derives the progress region from the snapshot it was given'
);
check(
  /import \{ cardShell, cardFields, setCardProgress \}/.test(cardCode),
  'and uses the shared shell’s progress setter itself'
);
const applyProgressBlock = pageCode.match(/function patchCard\(sessionId\)[\s\S]*?\n    \}/)?.[0] ?? '';
check(
  /patch\.progress = session\.progress/.test(applyProgressBlock) && /card\.update\(patch\)/.test(applyProgressBlock),
  'a progress frame patches the ONE card that owns it'
);
check(
  /patchSessionProgress\(region, next\)/.test(cardCode) && /setCardProgress\(card, sessionProgress\(next\)\)/.test(cardCode),
  'and the card updates the row IN PLACE, falling back only on a structural change'
);
check(!/sessionsGallery\.render/.test(applyProgressBlock), 'and never repaints the whole gallery for a progress event');
check(
  /createAudioService\(\)/.test(pageCode) && /shouldPlayProgressAudio\(/.test(pageCode),
  'the page uses the shared audio service and the play rule'
);
check(/silentProgress\(payload\)/.test(pageCode), 'a bookkeeping republish is not heard');
check(!/lastAudioStatus/.test(pageCode), 'no per-session status comparison survives (every event is heard)');
check(
  /document\.addEventListener\('visibilitychange', wakeHandler\)/.test(pageCode) &&
    /if \(source\) return false;/.test(streamCode) &&
    /if \(reconnected\) replenish\(\);/.test(pageCode),
  'the stream is idempotent, and a reconnection (or a visible page) re-reads the collection'
);
check(!/setInterval\s*\(/.test(pageCode), 'no polling was introduced');

const shell = read('public', 'js', 'components', 'card-shell.js');
check(/progress = null/.test(shell) && /region\('progress', progress\)/.test(shell), 'the shared shell renders the progress region');

const bridge = read('src', 'browser', 'bridge.js');
const dispatcher = read('src', 'events', 'dispatcher.js');
const progressHandler = read('src', 'events', 'handlers', 'progress-handler.js');
check(/events\.dispatch\(/.test(bridge), 'the bridge delivers every event through the dispatcher');
check(
  /new ProgressHandler\(\{ sessions \}\)/.test(read('src', 'app.js')),
  'the progress handler is the one local handler registered'
);
check(!/applyProgress/.test(bridge), 'the bridge no longer special-cases the progress type');
check(/connection\.localSeen|sessionId/.test(bridge), 'the bridge resolves the session from the trusted context');
check(/sessions\.progress\(\{/.test(progressHandler), 'the session manager owns the interpretation');
check(!/['"]progress['"]/.test(codeOf(dispatcher)), 'the dispatcher resolves by type and names no event');

const facade = read('src', 'browser', 'facade.js');
check(/if \(type === 'progress'\)/.test(facade) === false, 'the page facade names no event type of its own');
check(/call\('event\.send'/.test(facade), 'the facade sends every event through one request');

const manager = read('src', 'session', 'manager.js');
check(/normalizeProgress\(data\)/.test(manager), 'the manager normalizes the payload object');
check(/execution_unknown/.test(manager), 'and isolates the execution context');
check(/session\.setProgress\(/.test(manager), 'the progress is stored on the session');

const session = read('src', 'session', 'session.js');
const sessionCode = codeOf(session);
check(/progress: this\.#progress/.test(sessionCode), 'the session snapshot carries its progress');
const persistBlock = sessionCode.match(/store\.save\(\{[\s\S]*?\n      \}\);/)?.[0] ?? '';
check(/progress: this\.#progress/.test(persistBlock), 'and the persisted row carries it');
check(!/this\.clearProgress\(\)/.test(sessionCode), 'start, stop and failure never clear the progress');
check(/#reopenProgress\(\)/.test(sessionCode), 'a finished run is only reopened for a new start');

const sessionStore = read('src', 'session', 'store.js');
check(/error, progress/.test(sessionStore), 'the store selects the progress column');
check(/progress = excluded\.progress/.test(sessionStore), 'and saves it with the session');

const server = read('src', 'server.js');
check(
  /server\.get\('\/media\/:file'/.test(server) && /isMediaFile/.test(server) && /media\/audio\.js/.test(server),
  'the panel serves only the sounds `media/audio.js` declares'
);

const stub = read('test', 'contract', 'main-server.test.js');
check(/event/.test(stub), 'the main-server contract suite still exercises the event path');

// ------------------------------------------------------------------ one row per STEP, whatever assignment reports it
//
// A live team run reports its steps ONE ASSIGNMENT AT A TIME, and every assignment restarts `current` at 1. The old
// positional rule let the second assignment's first step overwrite the first one's, so a member that had finished AUTH
// and was working SLOTS showed `[AUTH:success, Step 2:pending, SLOTS:pending]` — and on a retry, APPLICATION twice.
const liveAuth = mergeProgress(null, normalizeProgress({ status: 'success', message: 'AUTH', current: 1, total: 7 }).progress);
const liveApply = mergeProgress(liveAuth, normalizeProgress({ status: 'fail', message: 'APPLICATION', current: 2, total: 7 }).progress);
check(
  liveApply.steps.map((step) => `${step.name}:${step.status}`).join(',').startsWith('AUTH:success,APPLICATION:fail'),
  'a second step of the same assignment lands in its own row',
  JSON.stringify(liveApply.steps)
);

const liveRetry = mergeProgress(liveApply, normalizeProgress({ status: 'success', message: 'APPLICATION', current: 2, total: 7 }).progress);
check(
  liveRetry.steps.filter((step) => step.name === 'APPLICATION').length === 1 && liveRetry.steps[1].status === 'success',
  'a retry of the same step UPDATES its row instead of adding a second APPLICATION',
  JSON.stringify(liveRetry.steps)
);

const liveNext = mergeProgress(liveRetry, normalizeProgress({ status: 'success', message: 'SLOTS', current: 1, total: 4 }).progress);
check(
  liveNext.steps[0].name === 'AUTH' && liveNext.steps[0].status === 'success',
  'the NEXT assignment starts at position 1 and does NOT overwrite AUTH',
  JSON.stringify(liveNext.steps)
);
check(
  liveNext.steps.some((step) => step.name === 'SLOTS' && step.status === 'success'),
  'while the new step gets a row of its own',
  JSON.stringify(liveNext.steps)
);

const liveBook = mergeProgress(liveNext, normalizeProgress({ status: 'success', message: 'BOOK', current: 2, total: 4 }).progress);
check(
  liveBook.steps.map((step) => `${step.name}:${step.status}`).join(',') === 'AUTH:success,APPLICATION:success,SLOTS:success,BOOK:success',
  'a whole member run reads as its four steps, in the order they happened',
  JSON.stringify(liveBook.steps.map((step) => `${step.name}:${step.status}`))
);

// ------------------------------------------------------------------ the appointment's proxy survives the run
//
// An appointment belongs to the egress that created it. The payload stores it and reports it; the server keeps it, so a
// rotation can KEEP the appointment and a surface can say which proxy holds it.
const bookedProxy = mergeProgress(
  null,
  normalizeProgress({ status: 'success', message: 'BOOK', current: 4, total: 7, appointmentProxy: 'PRX-9355AFD6' }).progress
);
check(bookedProxy.appointmentProxy === 'PRX-9355AFD6', 'the proxy that created the appointment is stored with the step');
const afterGuardStep = mergeProgress(bookedProxy, normalizeProgress({ status: 'success', message: 'GUARD', current: 5, total: 7 }).progress);
check(afterGuardStep.appointmentProxy === 'PRX-9355AFD6', 'and it survives every later step of the run');
const carried = mergeProgress(afterGuardStep, normalizeProgress({ appointmentProxy: 'PRX-7F4477AD' }).progress);
check(carried.appointmentProxy === 'PRX-7F4477AD', 'a carrier update stores a new proxy');
check(
  carried.status === afterGuardStep.status && carried.steps.length === afterGuardStep.steps.length,
  'and changes NOTHING else — the banner and the step list are untouched',
  JSON.stringify({ status: carried.status, steps: carried.steps.length })
);
const badProxy = normalizeProgress({ status: 'running', appointmentProxy: 'not a proxy id!' });
check(badProxy.ok === true && badProxy.progress?.appointmentProxy === undefined, 'a value that is not an id is dropped, not rendered');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
