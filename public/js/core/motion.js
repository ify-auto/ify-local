/**
 * The panel's ONE motion system: when a surface ARRIVES, when a change is MARKED, and when a surface LEAVES.
 *
 * WHY A MODULE AND NOT A CLASS PER PAGE. Every page used to invent its own transition — a fade here, a slide
 * there, a `setTimeout` somewhere — so two sections that did the same thing moved differently and nothing could
 * be switched off in one place. This module decides WHEN; `components.css` (§27) decides HOW, from tokens.
 *
 * WHAT IT WILL NEVER DO:
 *
 *   - animate a layout box. Only opacity, transform and a background tint are involved, so a section arriving can
 *     never reflow the page around it;
 *   - loop, pulse or bounce. Every animation here runs once, forwards, and ends in the state the page really has;
 *   - hide content when the animation is not wanted. With `prefers-reduced-motion: reduce` these helpers skip
 *     the work entirely — the node is already in its final state, so nothing is ever left invisible or waiting.
 *
 * THE CLASSES ARE THE CONTRACT (`css/components.css`): `.motion-enter` reads `--motion-delay` for its stagger,
 * `.motion-flash` reads `--motion-flash-color` for its tone, and `.is-closing` / `.is-leaving` are the two exits a
 * surface may already carry. Nothing else in the shell may add those classes by hand.
 */

/** How long one arriving section takes, in milliseconds — the same value `--slow` gives the animation. */
export const ENTER_MS = 360;

/** How many milliseconds apart two arriving sections are, by default. */
export const ENTER_STEP_MS = 28;

const CLASS_ENTER = 'motion-enter';
const CLASS_FLASH = 'motion-flash';

/** True when the person in front of the screen asked for less movement. */
export function reducedMotion() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

/** The nodes a helper was given, flattened and without the empties. */
const listOf = (value) => (Array.isArray(value) ? value.flat(3) : [value]).filter((node) => node && node.nodeType === 1);

/**
 * ARRIVES: one or more sections rise into place, in the order they were given.
 *
 * A page calls it once per paint with the sections that belong to that paint (a chain, a panel, a row), and the
 * stagger is what makes a page read top to bottom instead of appearing all at once. The class removes itself when
 * the animation ends, so a re-render cannot leave an invisible node behind — and no timer is kept.
 *
 * @param {HTMLElement|HTMLElement[]} nodes
 * @param {{step?: number, delay?: number}} [options] - the stagger, and a delay before the first one.
 * @returns {HTMLElement[]} the nodes that were staged.
 */
export function enter(nodes, { step = ENTER_STEP_MS, delay = 0 } = {}) {
  const list = listOf(nodes);
  if (list.length === 0) return list;
  // NOTHING IS HIDDEN WHEN THE ANIMATION IS NOT WANTED: the content is already the final state.
  if (reducedMotion()) return list;

  list.forEach((node, index) => {
    node.style.setProperty('--motion-delay', `${delay + index * step}ms`);
    node.classList.add(CLASS_ENTER);
    node.addEventListener('animationend', () => node.classList.remove(CLASS_ENTER), { once: true });
  });
  return list;
}

/**
 * MARKS a change: one short wipe in the tone of what changed, then the surface is quiet again.
 *
 * It is the answer to "did that do anything?" for an update that does not deserve a dialog — a row that was
 * replaced, a count that moved, a panel whose numbers changed. A node without a class list (a unit test's stub)
 * is returned untouched rather than thrown on.
 *
 * @param {HTMLElement} node
 * @param {'accent'|'success'|'warning'|'error'} [tone]
 * @returns {HTMLElement} the node, so a caller can chain it.
 */
export function flash(node, tone = 'accent') {
  if (!node || node.nodeType !== 1) return node;
  if (reducedMotion()) return node;
  node.classList.remove(CLASS_FLASH, 'is-accent', 'is-success', 'is-warning', 'is-error');
  node.classList.add(CLASS_FLASH, `is-${tone}`);
  node.addEventListener('animationend', () => node.classList.remove(CLASS_FLASH, `is-${tone}`), { once: true });
  return node;
}

/**
 * SETTLES: runs `done` after an exit animation, or immediately when motion is reduced.
 *
 * The dialog and the toast use this so an exit is never a hard cut, and never a wait for someone who asked for
 * less movement. `fallback` bounds the wait: a missed `animationend` (a hidden tab, a node with no animation at
 * all) still settles, and `done` runs EXACTLY ONCE whichever arrives first.
 *
 * @param {HTMLElement} node - the surface on its way out (it already carries `.is-closing` / `.is-leaving`).
 * @param {() => void} done - remove the node, resolve the promise, whatever "gone" means for the caller.
 * @param {number} [fallback] - the longest wait, in milliseconds.
 */
export function afterExit(node, done, fallback = ENTER_MS + 120) {
  if (reducedMotion() || !node || node.nodeType !== 1) {
    done();
    return;
  }

  // EXACTLY ONCE, whichever arrives first: the animation ending, or the bounded wait.
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    node.removeEventListener('animationend', onEnd);
    done();
  };
  const onEnd = () => finish();

  node.addEventListener('animationend', onEnd, { once: true });
  setTimeout(finish, fallback);
}
