/**
 * Unit test: STEP STATUSES (`success`, `done`, `skip`) and the MAIN SESSION'S AGGREGATE PROGRESS.
 *
 * WHAT THIS PINS. The payload reports a step's own state; `src/session/progress.js` is the ONE interpreter of
 * it, and everything a surface shows — a child's rows, a parent's totals — is computed from that one merge.
 * These checks are the contract stated in that module, exercised directly:
 *
 *   - a step that RAN and worked is `success`, and nothing replaces it;
 *   - a step met AGAIN after it succeeded is `done`: it is NOT `skip` (it was not refused) and it does not
 *     add a unit or rewrite the earlier `success`;
 *   - `skip` is only for a step that was NOT attempted, and it carries the reason;
 *   - the aggregate counts every child's step once, a duplicate report changes nothing, an in-flight child's
 *     unreported work is `running` and a stopped child's is `pending`, and `percent` stays `null` until there
 *     is a denominator.
 *
 * Run with: node test/unit/progress-group.test.js
 */

import {
  STEP_OUTCOMES,
  groupProgress,
  isCompleteSuccess,
  mergeProgress,
  normalizeProgress,
  stepStatusOf
} from '../../src/session/progress.js';
import { AUDIO_TYPES, LEGACY_AUDIO_TYPES, audioTypeOf } from '../../src/media/audio.js';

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
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);

/** One merge, the way the manager does it: normalize the payload's object, then fold it in. */
const apply = (previous, data) => {
  const normalized = normalizeProgress(data);
  if (normalized.ok !== true) throw new Error(`refused: ${normalized.error}`);
  return mergeProgress(previous, normalized.progress);
};

section(1, 'success, done and skip are three different things');

equal(STEP_OUTCOMES.join(','), 'success,fail,skip,done', 'the four outcomes are declared, in order');
equal(stepStatusOf('done'), 'done', '`done` is an outcome');
equal(stepStatusOf('skipped'), 'skip', 'and a payload`s past tense is still read');

{
  // A first success, then the same step met again during a retry.
  let progress = apply(null, { status: 'success', message: 'SLOTS', current: 1, total: 3 });
  equal(progress.steps[0].status, 'success', 'a step that RAN is `success`');

  progress = apply(progress, { status: 'done', message: 'SLOTS', current: 1, total: 3 });
  equal(progress.steps[0].status, 'success', 'a later `done` NEVER rewrites the success it already recorded');
  equal(progress.steps.length, 1, 'and does not add a second row for the same step');
  equal(progress.status, 'done', 'while the banner of the moment says `done`');

  // A `done` for a position history does not know (a resumed page) becomes that row.
  let resumed = apply(null, { status: 'done', message: 'AUTH', current: 1, total: 3 });
  equal(resumed.steps[0].status, 'done', 'a `done` for an unknown position records the row as `done`');

  // A step that runs AFTER a `done` was recorded is upgraded to the success it earned.
  resumed = apply(resumed, { status: 'success', message: 'AUTH', current: 1, total: 3 });
  equal(resumed.steps[0].status, 'success', 'and a real success after it wins');
}

{
  const skipped = apply(null, {
    status: 'skip',
    message: 'OTP',
    reason: 'its dependency PHOTO did not succeed (skip)',
    current: 2,
    total: 2
  });
  equal(skipped.steps[1].status, 'skip', 'a step that was NOT attempted is `skip`');
  check(
    /PHOTO/.test(skipped.steps[1].reason ?? ''),
    'and its row carries the dependency that prevented it',
    JSON.stringify(skipped.steps[1])
  );
  equal(skipped.outcome, 'skip', 'the report`s own outcome is `skip`');
  check(isCompleteSuccess(skipped) === false, 'a skipped step means the workflow did not complete');
}

{
  // `done` is a completed step: it satisfies completion when the run`s own last word was a success.
  const done = apply(null, { status: 'success', message: 'AUTH', current: 1, total: 2 });
  const both = apply(done, { status: 'done', message: 'GUARD', current: 2, total: 2 });
  equal(both.steps[1].status, 'done', 'the second row is `done`');
  check(isCompleteSuccess({ ...both, outcome: 'success' }) === true, 'and a done row counts as a completed step');
  check(isCompleteSuccess({ ...both, outcome: 'done' }) === false, 'but a `done` banner is not the run`s completion');
}

section(2, 'the stop rule leaves decided steps alone');

{
  const state = apply(null, { status: 'success', message: 'AUTH', current: 1, total: 3 });
  const stopped = apply(state, { status: 'stopped', message: 'the caller stopped the run', current: 1, total: 3 });
  equal(stopped.steps[0].status, 'success', 'a success survives a stop');
  equal(stopped.steps[1].status, 'skip', 'the un-run step becomes `skip`');
  check(Boolean(stopped.steps[1].reason), 'with the reason it was not attempted', JSON.stringify(stopped.steps[1]));
  equal(stopped.steps[2].status, 'skip', 'and so does the last one');
  equal(stopped.stopped, true, 'the record keeps the stop');
}

{
  const state = apply(null, { status: 'done', message: 'AUTH', current: 1, total: 2 });
  const stopped = apply(state, { status: 'stopped', message: 'stop', current: 1, total: 2 });
  equal(stopped.steps[0].status, 'done', 'a `done` step is finished, so a stop does not turn it into a skip');
}

/**
 * THE ROW VOCABULARY, AS THE PRODUCT USES IT — the fact §3 of the phase asks to check.
 *
 * A row can only ever be `success`, `fail`, `skip`, `done` (or `pending` before it is decided). `blocked` and
 * `stopped` are NOT row statuses: the first exists only as a BUCKET in the group aggregate, the second is a
 * banner word. So a stop and a dependency refusal BOTH read `skip` on a row, and only `reason` tells them
 * apart — the one overload this model has, recorded here so it cannot be forgotten.
 */
{
  const seen = new Set();
  const feed = [
    { status: 'success', message: 'A', current: 1 },
    { status: 'fail', message: 'B', current: 2 },
    { status: 'skip', message: 'C', current: 3, reason: 'a dependency' },
    { status: 'done', message: 'D', current: 4 },
    { status: 'stopped', message: 'stop', current: 4 }
  ];
  let state = null;
  for (const report of feed) {
    state = apply(state, { ...report, total: 4 });
    for (const row of state.steps) seen.add(row.status);
  }
  equal(
    [...seen].sort().join(','),
    'done,fail,skip,success',
    'only the four step words ever reach a row (no `blocked`, no `stopped`)'
  );

  const stoppedOnly = apply(apply(null, { status: 'success', message: 'AUTH', current: 1, total: 3 }), {
    status: 'stopped',
    message: 'stop',
    current: 1,
    total: 3
  });
  check(
    stoppedOnly.steps.slice(1).every((step) => step.status === 'skip' && /stopped/.test(step.reason ?? '')),
    'un-run work after a stop is `skip` WITH a reason saying the run stopped — the distinction survives in `reason`'
  );
}

section(3, 'the audio attribute: the payload chooses, the server validates');

equal(AUDIO_TYPES.length, 11, 'eleven sound names are declared');
for (const name of AUDIO_TYPES) {
  equal(audioTypeOf(name), name, `\`${name}\` is accepted`);
}
equal(audioTypeOf(' WARNING '), 'warning', 'the legacy name is still accepted (an older payload asks for it)');
equal(LEGACY_AUDIO_TYPES.join(','), 'warning', 'and is declared as legacy, not advertised');
equal(audioTypeOf('success.mp3'), null, 'a FILE NAME is not a logical name');
equal(audioTypeOf('../media/error'), null, 'a path is not a logical name');
equal(audioTypeOf('https://example.test/error.mp3'), null, 'a URL is not a logical name');
equal(audioTypeOf('alarm'), null, 'an unknown word is not a sound');

{
  const kept = normalizeProgress({ status: 'success', message: 'AUTH', audio: 'accept' });
  equal(kept.ok, true, 'an event naming a sound is accepted');
  equal(kept.progress.audio, 'accept', 'and the sound is kept');
  equal(kept.progress.audioRejected, undefined, 'with nothing rejected');
}

{
  const refusedAudio = normalizeProgress({ status: 'success', message: 'AUTH', audio: 'alarm' });
  equal(refusedAudio.ok, true, 'an unknown sound does NOT refuse the progress event');
  equal(refusedAudio.progress.audio, null, 'it is dropped');
  equal(refusedAudio.progress.audioRejected, true, 'and reported as an invalid identifier');
  equal(refusedAudio.progress.status, 'success', 'while the report itself is still recorded');
}

{
  const silent = normalizeProgress({ status: 'success', message: 'AUTH' });
  equal(silent.progress.audio, null, 'an event with no audio stays silent');
  equal(silent.progress.audioRejected, undefined, 'and nothing was rejected');
  equal(normalizeProgress({ status: 'fail', message: 'SLOTS' }).progress.audio, null, 'the server never infers a sound from a status');
  equal(normalizeProgress({ status: 'stopped', message: 'stop' }).progress.audio, null, 'nor from a stop');
}

section(4, 'the aggregate: every child`s step, counted once');

/** A child's stored progress, built by the real merge — the same shape the session keeps. */
const childProgress = (reports, total) =>
  reports.reduce((state, report) => apply(state, { ...report, total }), null);

const three = [
  {
    id: 'S-A',
    state: 'OPEN',
    progress: childProgress(
      [
        { status: 'success', message: 'AUTH', current: 1 },
        { status: 'success', message: 'SLOTS', current: 2 },
        { status: 'running', message: 'BOOK', current: 2 }
      ],
      4
    )
  },
  {
    id: 'S-B',
    state: 'OPEN',
    progress: childProgress([{ status: 'success', message: 'AUTH', current: 1 }], 4)
  },
  { id: 'S-C', state: 'STOP', progress: null }
];

const aggregate = groupProgress(three);
equal(aggregate.children.total, 3, 'three children are counted');
equal(aggregate.children.running, 2, 'two are in flight');
equal(aggregate.children.stopped, 1, 'one is stopped');
equal(aggregate.steps.total, 8, 'the declared work is every child`s own total (4 + 4; a child with no progress declares none)');
equal(aggregate.current, 3, 'three steps are decided (AUTH, SLOTS on A; AUTH on B)');
equal(aggregate.steps.success, 3, 'and all three are successes');
check(aggregate.steps.running >= 1, 'the in-flight child`s unreported work is `running`', JSON.stringify(aggregate.steps));
check(aggregate.percent !== null && aggregate.percent > 0 && aggregate.percent < 100, 'a percentage exists, and is partial', String(aggregate.percent));

{
  // A DUPLICATE report changes nothing: the merge replaces a row, it never adds one.
  const once = childProgress([{ status: 'success', message: 'AUTH', current: 1 }], 3);
  const twice = apply(once, { status: 'success', message: 'AUTH', current: 1, total: 3 });
  const before = groupProgress([{ id: 'S-D', state: 'OPEN', progress: once }]);
  const after = groupProgress([{ id: 'S-D', state: 'OPEN', progress: twice }]);
  equal(after.steps.total, before.steps.total, 'a repeated report does not add a step');
  equal(after.current, before.current, 'nor a completed unit');
  equal(after.steps.success, before.steps.success, 'nor a success');
}

{
  // A `done` is not a second unit either.
  const state = apply(null, { status: 'success', message: 'AUTH', current: 1, total: 2 });
  const again = apply(state, { status: 'done', message: 'AUTH', current: 1, total: 2 });
  const view = groupProgress([{ id: 'S-E', state: 'OPEN', progress: again }]);
  equal(view.steps.total, 2, 'the declared total is unchanged');
  equal(view.steps.success, 1, 'the step is still ONE success');
  equal(view.steps.done, 0, 'and is not counted again as `done`');
}

{
  // An idle child's unreported work is `pending`; a stopped child keeps what it reported.
  const idle = groupProgress([
    { id: 'S-F', state: 'IDLE', progress: childProgress([{ status: 'success', message: 'AUTH', current: 1 }], 2) }
  ]);
  equal(idle.steps.running, 0, 'an idle child has nothing running');
  equal(idle.steps.pending, 1, 'and its unreported step is pending');
}

{
  // Removal: the numbers drop by exactly what the removed child contributed.
  const kept = groupProgress(three.slice(0, 2));
  equal(kept.children.total, 2, 'the removed child is no longer counted');
  equal(kept.steps.total, 8, 'and its declared work went with it');
  equal(kept.current, 3, 'while every decided step of the others remains');
}

{
  // A failed child is `failed`; a completed group is `completed`; an empty one has no percentage.
  const failed = groupProgress([
    { id: 'S-G', state: 'IDLE', error: { code: 'start_failed' }, progress: null },
    { id: 'S-H', state: 'OPEN', progress: null }
  ]);
  equal(failed.status, 'failed', 'a child that failed makes the group `failed`');
  const empty = groupProgress([]);
  equal(empty.status, 'empty', 'no children is `empty`');
  equal(empty.percent, null, 'and there is NO percentage without a denominator');
  equal(empty.total, 0, 'with no units either');

  const finished = childProgress(
    [
      { status: 'success', message: 'AUTH', current: 1 },
      { status: 'success', message: 'SLOTS', current: 2 }
    ],
    2
  );
  const completed = groupProgress([
    { id: 'S-I', state: 'STOP', completed: true, progress: { ...finished, outcome: 'success' } },
    { id: 'S-J', state: 'STOP', completed: true, progress: { ...finished, outcome: 'success' } }
  ]);
  equal(completed.status, 'completed', 'every child completed is `completed`');
  equal(completed.percent, 100, 'and the group really is at 100%');
}

{
  // The aggregate is PURE: the same children answer the same numbers twice.
  const again = groupProgress(three);
  equal(again.steps.total, aggregate.steps.total, 'recomputing is idempotent (total)');
  equal(again.current, aggregate.current, 'recomputing is idempotent (decided)');
  equal(again.status, aggregate.status, 'recomputing is idempotent (status)');
}

{
  /**
   * THE MAIN SESSION'S STEPS, BY NAME. Counts alone cannot say WHICH step is failing on which member; an operator
   * watching a team needs that. `steps.byStep` is the same numbers grouped by the step's own name, in first-seen
   * order — one entry per step, whatever member reported it.
   */
  const mixed = groupProgress([
    { state: 'OPEN', progress: { at: 'now', steps: [{ name: 'AUTH', status: 'success' }, { name: 'APPLICATION', status: 'success' }] } },
    { state: 'OPEN', progress: { at: 'now', steps: [{ name: 'AUTH', status: 'success' }, { name: 'APPLICATION', status: 'fail' }] } },
    { state: 'STOP', progress: { at: 'now', steps: [{ name: 'AUTH', status: 'success' }] } }
  ]);
  const byName = new Map((mixed.steps.byStep ?? []).map((entry) => [entry.name, entry]));
  equal([...byName.keys()].join(','), 'AUTH,APPLICATION', 'byStep lists each step once, in the order it was seen');
  equal(byName.get('AUTH')?.success, 3, 'AUTH counts all three members that passed it');
  equal(byName.get('APPLICATION')?.success, 1, 'and APPLICATION keeps its own pass');
  equal(byName.get('APPLICATION')?.fail, 1, 'with the failure that happened, visible by name');
  equal(byName.get('AUTH')?.total, 3, 'each entry counts the rows it grouped');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
