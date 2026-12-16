/**
 * UNIT: the shared audio service.
 *
 * The notification center relies on two non-obvious rules here:
 *   - `play()` reports a blocked autoplay rejection as a RESULT, never throws;
 *   - `prime()` must not pause an unmuted sound that started on the same element while the
 *     muted priming play was still resolving. That race would cut off the notification sound.
 */

import { audioUrl, createAudioService } from '../../public/js/core/audio.js';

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
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

class FakeAudio {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.preload = '';
    this.muted = false;
    this.currentTime = 0;
    this.paused = true;
    this.pauseCalls = 0;
    this.plays = [];
    FakeAudio.instances.push(this);
  }

  play() {
    this.paused = false;
    const entry = { muted: this.muted, at: this.currentTime };
    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
    });
    this.plays.push(entry);
    return entry.promise;
  }

  pause() {
    this.paused = true;
    this.pauseCalls += 1;
  }
}

const at = (url) => FakeAudio.instances.find((instance) => instance.url.endsWith(url));

/** Resolves every play promise still pending, so the process has nothing left hanging at exit. */
const settle = () => {
  for (const instance of FakeAudio.instances) {
    for (const play of instance.plays) {
      try {
        play.resolve();
      } catch {
        // Already settled (or rejected) — nothing to do.
      }
    }
  }
};

section(1, 'the logical names map to the shipped files');

check(audioUrl('notification') === '/media/notification.mp3', 'notification maps to its file');
check(audioUrl(' NOTICE ') === '/media/notice.mp3', 'names are trimmed and case-insensitive');
check(audioUrl('sixth') === null, 'an unknown sound has no URL');
check(audioUrl(null) === null, 'a missing name has no URL');

section(2, 'play reports success and refusal as values');

{
  FakeAudio.instances = [];
  const audio = createAudioService({ AudioCtor: FakeAudio });
  const playing = audio.play('notification');
  const element = at('/media/notification.mp3');

  check(element !== undefined, 'the requested element is created');
  check(element.plays.length === 1 && element.plays[0].muted === false, 'it is played unmuted');
  check(element.plays[0].at === 0, 'from the beginning');

  element.plays[0].resolve();
  const outcome = await playing;
  check(outcome.ok === true, 'a permitted play reports ok', JSON.stringify(outcome));

  const unknown = await audio.play('sixth');
  check(unknown.ok === false && unknown.reason === 'unknown_type', 'an unknown sound is not played', JSON.stringify(unknown));
}

{
  FakeAudio.instances = [];
  const audio = createAudioService({ AudioCtor: FakeAudio });
  const playing = audio.play('notification');
  const element = at('/media/notification.mp3');
  element.plays[0].reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  const outcome = await playing;
  check(
    outcome.ok === false && outcome.reason === 'blocked' && outcome.error === 'NotAllowedError',
    'a blocked autoplay is a result, not a thrown error',
    JSON.stringify(outcome)
  );
}

{
  FakeAudio.instances = [];
  const audio = createAudioService({ AudioCtor: FakeAudio });
  const playing = audio.play('notification');
  const element = at('/media/notification.mp3');
  element.plays[0].reject(Object.assign(new Error('bad file'), { name: 'NotSupportedError' }));
  const outcome = await playing;
  check(
    outcome.ok === false && outcome.reason === 'unavailable',
    'a decode/unsupported failure is NOT queued as an autoplay block',
    JSON.stringify(outcome)
  );
}

section(3, 'prime is silent, idempotent, and never cuts off a sound that started during it');

{
  FakeAudio.instances = [];
  const audio = createAudioService({ AudioCtor: FakeAudio });
  const first = audio.prime();

  check(first.ok === true && first.primed === true, 'the first prime runs');
  check(FakeAudio.instances.length === 12, 'every shipped sound is prepared (11 + the legacy warning)', String(FakeAudio.instances.length));
  check(
    FakeAudio.instances.every((element) => element.plays.length === 1 && element.plays[0].muted === true),
    'every priming play is muted'
  );

  const errorSound = at('/media/error.mp3');
  errorSound.plays[0].resolve();
  await tick();
  check(errorSound.pauseCalls === 1 && errorSound.currentTime === 0, 'a still-muted priming play is paused and reset');
  check(errorSound.muted === false, 'and left ready for an audible play');

  const notification = at('/media/notification.mp3');
  const playing = audio.play('notification');
  check(notification.plays.length === 2 && notification.plays[1].muted === false, 'an audible play starts while prime is still resolving');

  // The PRIME promise resolves after the audible play has claimed the element.
  notification.plays[0].resolve();
  await tick();
  check(notification.pauseCalls === 0, 'prime does NOT pause the audible play');
  check(notification.muted === false, 'and does not re-mute it');

  notification.plays[1].resolve();
  const outcome = await playing;
  check(outcome.ok === true, 'the audible play still succeeds', JSON.stringify(outcome));

  const second = audio.prime();
  check(second.ok === true && second.primed === false, 'a second prime is a no-op');
  check(notification.plays.length === 2, 'and creates no additional plays');
}

section(4, 'prime never mutes a sound that is already audible');

{
  FakeAudio.instances = [];
  const audio = createAudioService({ AudioCtor: FakeAudio });
  const playing = audio.play('notification');
  const notification = at('/media/notification.mp3');

  check(notification.paused === false && notification.muted === false, 'an audible sound is in flight');

  audio.prime();
  check(notification.plays.length === 1, 'prime leaves the audible element alone');
  check(notification.muted === false, 'and does not mute it');

  notification.plays[0].resolve();
  const outcome = await playing;
  check(outcome.ok === true, 'the in-flight sound is unaffected', JSON.stringify(outcome));
}

section(5, 'distinct sounds are all heard; the same sound is restarted, never layered');

/** An element that can report `ended`, like a real one. */
class EndableAudio extends FakeAudio {
  constructor(url) {
    super(url);
    this.listeners = new Map();
  }

  addEventListener(name, handler) {
    const list = this.listeners.get(name) ?? [];
    list.push(handler);
    this.listeners.set(name, list);
  }

  ended() {
    for (const handler of this.listeners.get('ended') ?? []) handler();
    this.listeners.set('ended', []);
  }
}

{
  FakeAudio.instances = [];
  const audio = createAudioService({ AudioCtor: EndableAudio });
  const heard = [];
  const first = audio.play('in');
  const element = at('/media/in.mp3');
  heard.push(element.plays.length);
  element.plays[0].resolve();
  const started = await first;
  check(started.ok === true && started.played === true, 'the first sound starts at once');

  // A DIFFERENT sound is heard immediately — delaying it would report the workflow late.
  const other = audio.play('deny');
  check(at('/media/deny.mp3')?.plays.length === 1, 'a different sound plays immediately, beside it', JSON.stringify(heard));
  at('/media/deny.mp3').plays[0].resolve();
  const second = await other;
  check(second.ok === true && second.restarted === undefined, 'and it is its own event', JSON.stringify(second));

  // THE SAME SOUND AGAIN restarts the element instead of stacking a second copy.
  const again = audio.play('deny');
  const deny = at('/media/deny.mp3');
  check(deny.plays.length === 2 && deny.plays[1].at === 0, 'the same sound restarts from the beginning');
  deny.plays[1].resolve();
  const repeated = await again;
  check(repeated.restarted === true, 'and is reported as a restart', JSON.stringify(repeated));

  check(audio.state().playing === 'deny', 'the element in flight is the one last started', JSON.stringify(audio.state()));
  deny.ended();
  check(audio.state().playing === null, 'and it is forgotten when it ends');
  settle();
}

{
  FakeAudio.instances = [];
  const audio = createAudioService({ AudioCtor: EndableAudio });
  const first = audio.play('in');
  const element = at('/media/in.mp3');
  element.plays[0].reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  const outcome = await first;
  check(outcome.ok === false && outcome.reason === 'blocked', 'a refused sound is a result', JSON.stringify(outcome));
  check(audio.state().playing === null, 'and it does not stay claimed as playing');
}

{
  FakeAudio.instances = [];
  const audio = createAudioService({ AudioCtor: EndableAudio });
  const unknown = await audio.play('alarm');
  check(unknown.ok === false && unknown.reason === 'unknown_type', 'an unknown name plays nothing');
  check(FakeAudio.instances.length === 0, 'and creates no element');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

