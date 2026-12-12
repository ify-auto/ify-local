/**
 * Unit test: the shared motion system (`core/motion.js`) — without a browser.
 *
 * THE MODULE DECIDES WHEN, `components.css` (§27) DECIDES HOW. So this suite checks both halves of that sentence:
 * the helpers stage, mark and settle exactly once, and the classes they use are the ones the stylesheet defines.
 *
 * WHAT IS REAL HERE: the module as the panel serves it, and the stylesheet it drives.
 * WHAT IS NOT: a browser. A minimal element stub carries the class list, the custom properties and the one
 * `animationend` the CSS would fire, so the timing logic is exercised without a rendering engine.
 *
 * TWO PROMISES ARE CHECKED HARDER THAN THE REST, because they are the ones a redesign breaks first:
 *   - NOTHING IS LEFT HIDDEN. Under `prefers-reduced-motion: reduce` no class is added at all, so the content is
 *     already in its final state and an exit happens at once;
 *   - NOTHING RUNS TWICE. An exit settles on the first of (animationend, the bounded wait), never both.
 *
 * Run with: node test/unit/motion.test.js
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ENTER_MS, ENTER_STEP_MS, reducedMotion, enter, flash, afterExit } from '../../public/js/core/motion.js';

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
const publicRoot = join(here, '..', '..', 'public');
const read = (...parts) => readFileSync(join(publicRoot, ...parts), 'utf8');

/** Source without its prose: the comments deliberately explain what was NOT done. */
const codeOf = (source) => source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');

const motionSource = read('js', 'core', 'motion.js');
const motionCode = codeOf(motionSource);
const css = read('css', 'components.css');

/** An element stub: a class list, custom properties, and the one event the CSS would fire. */
function stubNode() {
  const listeners = new Map();
  const classes = new Set();
  const properties = new Map();
  return {
    nodeType: 1,
    classes,
    properties,
    classList: {
      add: (...names) => names.filter(Boolean).forEach((name) => classes.add(name)),
      remove: (...names) => names.filter(Boolean).forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name)
    },
    style: { setProperty: (name, value) => properties.set(name, value) },
    addEventListener: (type, handler) => listeners.set(type, handler),
    removeEventListener: (type) => listeners.delete(type),
    /** Fires the animation the stylesheet would have run. */
    fire: (type) => {
      const handler = listeners.get(type);
      if (handler) handler({ type });
    },
    listening: (type) => listeners.has(type)
  };
}

/** Runs `body` as if the operator had asked for less movement, then puts the environment back. */
async function withReducedMotion(body) {
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const before = globalThis.window;
  globalThis.window = { matchMedia: () => ({ matches: true, media: '(prefers-reduced-motion: reduce)' }) };
  try {
    await body();
  } finally {
    if (hadWindow) globalThis.window = before;
    else delete globalThis.window;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------ [1] the contract
section(1, 'one system: the helpers, the classes they use, and the stylesheet that defines them');

check(
  typeof enter === 'function' && typeof flash === 'function' && typeof afterExit === 'function',
  'three helpers: enter · flash · afterExit'
);
check(ENTER_MS === 360, 'an arriving section takes 360ms', String(ENTER_MS));
check(ENTER_STEP_MS === 28, 'and sections are staged 28ms apart', String(ENTER_STEP_MS));
check(
  motionCode.includes("'motion-enter'") && motionCode.includes("'motion-flash'"),
  'the two classes are named once, in the module'
);
check(motionCode.includes('--motion-delay'), 'the stagger travels through a custom property, never an inline animation');
check(motionCode.includes('prefers-reduced-motion: reduce'), 'reduced motion is asked for the way CSS asks for it');
check(!/querySelector|innerHTML|document\.body/.test(motionCode), 'and the module touches no document and no markup');
check(!/setInterval|requestAnimationFrame/.test(motionCode), 'no polling and no frame loop: only the events the CSS fires');

check(/@keyframes motion-enter \{/.test(css), 'the stylesheet owns the entrance keyframes');
check(
  /\.motion-enter \{[^}]*animation: motion-enter[^}]*animation-delay: var\(--motion-delay, 0ms\)/.test(css),
  'and reads the delay this module writes'
);
check(/\.motion-flash \{[^}]*--motion-flash-color/.test(css), 'the flash is one tinted wipe, driven by a custom property');
check(
  ['is-success', 'is-warning', 'is-error'].every((tone) => css.includes(`.motion-flash.${tone}`)),
  'with a tone per kind of change'
);
check(
  /@media \(prefers-reduced-motion: reduce\)/.test(read('css', 'base.css')),
  'and the stylesheet stills every animation when asked'
);

// ------------------------------------------------------------------ [2] enter
section(2, 'enter(): stages the sections it was given, in order, and never leaves one invisible');

const first = stubNode();
const second = stubNode();
const third = stubNode();
const staged = enter([first, second, third]);

check(staged.length === 3, 'every section is staged', String(staged.length));
check([first, second, third].every((node) => node.classes.has('motion-enter')), 'each one carries the entrance class');
check(first.properties.get('--motion-delay') === '0ms', 'the first arrives at once', String(first.properties.get('--motion-delay')));
check(
  second.properties.get('--motion-delay') === `${ENTER_STEP_MS}ms`,
  'the second one step later',
  String(second.properties.get('--motion-delay'))
);
check(
  third.properties.get('--motion-delay') === `${ENTER_STEP_MS * 2}ms`,
  'the third two steps later',
  String(third.properties.get('--motion-delay'))
);

second.fire('animationend');
check(second.classes.has('motion-enter') === false, 'the class removes itself when its animation ends');
check(first.classes.has('motion-enter') === true, 'and only its own: the others keep theirs');

const custom = stubNode();
enter(custom, { step: 50, delay: 10 });
check(
  custom.properties.get('--motion-delay') === '10ms',
  'a page may set its own step and its own delay',
  String(custom.properties.get('--motion-delay'))
);

check(enter([]).length === 0, 'nothing to stage is not an error');
check(enter([null, undefined, { nodeType: 3 }]).length === 0, 'and a text node is not a section');

await withReducedMotion(async () => {
  const quiet = stubNode();
  const list = enter([quiet]);
  check(list.length === 1, 'reduced motion still returns the sections');
  check(quiet.classes.has('motion-enter') === false, 'but stages nothing — the content is already in its final state');
  check(quiet.properties.has('--motion-delay') === false, 'and writes no property it will never use');
});


// ------------------------------------------------------------------ [3] flash
section(3, 'flash(): one tone at a time, wiped once, quiet again afterwards');

const row = stubNode();
flash(row, 'success');
check(
  row.classes.has('motion-flash') && row.classes.has('is-success'),
  'the tone travels with the class',
  [...row.classes].join(',')
);

flash(row, 'error');
check(
  row.classes.has('is-error') && !row.classes.has('is-success'),
  'a second flash replaces the first tone instead of stacking',
  [...row.classes].join(',')
);

row.fire('animationend');
check(row.classes.has('motion-flash') === false && row.classes.has('is-error') === false, 'and it clears itself when the wipe ends');

const plain = stubNode();
flash(plain);
check(plain.classes.has('is-accent'), 'the default tone is the accent — a change, not a verdict', [...plain.classes].join(','));

check(flash(null) === null, 'a missing node is returned untouched');
check(flash({ nodeType: 3 }) !== undefined, 'and a non-element does not throw');

await withReducedMotion(async () => {
  const quiet = stubNode();
  flash(quiet, 'success');
  check(quiet.classes.size === 0, 'reduced motion marks nothing');
});

// ------------------------------------------------------------------ [4] afterExit
section(4, 'afterExit(): settles ONCE — on the animation if it comes, on the bounded wait if it does not');

let settled = 0;
const leaving = stubNode();
afterExit(
  leaving,
  () => {
    settled += 1;
  },
  40
);
leaving.fire('animationend');
await sleep(80);
check(settled === 1, 'the animation settles the exit', String(settled));
check(leaving.listening('animationend') === false, 'and the listener is released');

let waited = 0;
const slow = stubNode();
afterExit(
  slow,
  () => {
    waited += 1;
  },
  25
);
check(waited === 0, 'a node that never animates is not settled in the same frame');
await sleep(60);
check(waited === 1, 'the bounded wait still settles it, so nothing is stranded mid-exit', String(waited));

let twice = 0;
const doubled = stubNode();
afterExit(
  doubled,
  () => {
    twice += 1;
  },
  20
);
doubled.fire('animationend');
doubled.fire('animationend');
await sleep(60);
check(twice === 1, 'a repeated animationend cannot run the exit twice', String(twice));

let immediate = 0;
afterExit(null, () => {
  immediate += 1;
});
check(immediate === 1, 'a node that is not an element settles at once');

await withReducedMotion(async () => {
  let atOnce = 0;
  afterExit(stubNode(), () => {
    atOnce += 1;
  });
  check(atOnce === 1, 'reduced motion removes the surface at once, with no wait at all', String(atOnce));
  check(reducedMotion() === true, 'and the module agrees that movement is off');
});

// ------------------------------------------------------------------ summary
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);

