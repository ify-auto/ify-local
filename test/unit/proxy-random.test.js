/**
 * Unit test: WHICH PROXY A NEW BATCH IS HANDED — random among the eligible, reserved atomically.
 *
 * WHAT THIS PINS:
 *
 *   - the draw is over the SAME eligible set the deterministic version used: stored, enabled, not reserved by
 *     anybody, and the caller's `exclude` applied. A disabled, reserved or excluded proxy is never chosen;
 *   - the draw is RANDOM inside that set: it is not the first N in the pool's order, and two different random
 *     sources choose differently from the same pool;
 *   - the reservation is written in the same synchronous pass that chose it, so concurrent creations can never
 *     be handed the same proxy, and a refused batch reserves nothing at all;
 *   - a pool too small for the ask is a REFUSAL (`insufficient_proxies`) — never a partial batch, never a
 *     silent fall back to direct;
 *   - a MANUAL pick and a rotation walk do not use randomness at all.
 *
 * NO NETWORK, NO CHROME: the proxy component is pure bookkeeping over the database.
 *
 * Run with: node test/unit/proxy-random.test.js
 */
import { mkdtempSync } from 'node:fs';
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
const equal = (actual, expected, label) =>
  check(actual === expected, label, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
const section = (n, title) => console.log(`\n[${n}] ${title}`);

const quiet = { info() {}, warn() {}, problem() {}, error() {} };
const scratch = mkdtempSync(join(tmpdir(), 'ify-proxy-random-'));
process.env.LOCAL_DATA_DIR = scratch;

const db = await import('../../src/sqlite/index.js');
db.open(join(scratch, 'random.db'));

const { createProxyController } = await import('../../src/proxy/index.js');

/** A pool of eight proxies, in a known order. */
const controller = createProxyController({ log: quiet, random: () => 0.5 });
const ids = [];
for (let index = 0; index < 8; index += 1) {
  const added = await controller.add({ url: `http://127.0.0.1:${9600 + index}`, label: `p${index}` });
  ids.push(added.proxy.id);
}

section(1, 'only the eligible set is ever considered');

{
  // One disabled, one held by a manual pick, one excluded by the caller.
  await controller.update(ids[1], { enabled: false });
  const manual = controller.claim(ids[2], 'PROF-MANUAL', { sessionId: 'SESSION-M' });
  check(manual.ok === true, 'a proxy can be claimed manually');

  const before = controller.availability();
  const drawn = controller.reserveBatch({ ownerKey: 'PROF-BATCH', count: 3, exclude: [ids[3]] });
  check(drawn.ok === true, 'a batch of 3 is drawn', JSON.stringify(drawn).slice(0, 160));
  check(!drawn.records.some((one) => one.id === ids[1]), 'the DISABLED proxy is never drawn');
  check(!drawn.records.some((one) => one.id === ids[2]), 'a proxy another owner holds is never drawn');
  check(!drawn.records.some((one) => one.id === ids[3]), 'a proxy the caller excluded is never drawn');
  equal(drawn.records.length, 3, 'exactly the number asked for, no more');
  equal(controller.availability(), before - 3, 'and the pool is three smaller');
  controller.releaseBatch(
    drawn.records.map((one) => one.id),
    'PROF-BATCH'
  );
  await controller.update(ids[1], { enabled: true });
  controller.release(ids[2], 'PROF-MANUAL');
}

section(2, 'the draw is random inside the eligible set, not the first N in order');

{
  const firstN = (records, count) =>
    records
      .slice()
      .sort((left, right) => left.order - right.order || String(left.id).localeCompare(String(right.id)))
      .slice(0, count)
      .map((one) => one.id);

  const eligible = controller.pool();
  const low = createProxyController({ log: quiet, random: () => 0 });
  const lowDraw = low.reserveBatch({ ownerKey: 'PROF-LOW', count: 2 });
  check(lowDraw.ok === true, 'a draw with one source succeeds');
  check(
    lowDraw.records.map((one) => one.id).join(',') !== firstN(eligible, 2).join(','),
    'it does NOT return the first two proxies in the pool`s order',
    `drew ${lowDraw.records.map((one) => one.id).join(',')}`
  );
  low.releaseBatch(
    lowDraw.records.map((one) => one.id),
    'PROF-LOW'
  );

  const high = createProxyController({ log: quiet, random: () => 0.999 });
  const highDraw = high.reserveBatch({ ownerKey: 'PROF-HIGH', count: 2 });
  check(highDraw.ok === true, 'a draw with another source succeeds');
  check(
    highDraw.records.map((one) => one.id).join(',') !== lowDraw.records.map((one) => one.id).join(','),
    'and a different source chooses a different pair'
  );
  high.releaseBatch(
    highDraw.records.map((one) => one.id),
    'PROF-HIGH'
  );

  const everything = controller.reserveBatch({ ownerKey: 'PROF-ALL', count: eligible.length });
  check(everything.ok === true, 'the whole pool can be drawn at once');
  equal(new Set(everything.records.map((one) => one.id)).size, eligible.length, 'and the draw holds no duplicate');
  controller.releaseBatch(
    everything.records.map((one) => one.id),
    'PROF-ALL'
  );
}

section(3, 'reservation is atomic: concurrent starts cannot share a proxy');

{
  const before = controller.availability();
  const owners = [];
  const results = [];
  // Ten creations in the same tick, each wanting two proxies: the synchronous reservation loop is the lock.
  for (let index = 0; index < 10; index += 1) {
    owners.push(`PROF-CONCURRENT-${index}`);
    results.push(controller.reserveBatch({ ownerKey: `PROF-CONCURRENT-${index}`, count: 2 }));
  }
  const granted = results.filter((one) => one.ok === true);
  const refused = results.filter((one) => one.ok !== true);
  const handed = granted.flatMap((one) => one.records.map((record) => record.id));
  equal(new Set(handed).size, handed.length, 'no proxy was handed to two batches');
  equal(handed.length, granted.length * 2, 'every granted batch holds exactly two');
  equal(granted.length + refused.length, 10, 'every call answered (granted or refused)');
  check(
    refused.every((one) => one.error === 'insufficient_proxies'),
    'a refusal is the named one',
    JSON.stringify(refused[0] ?? {})
  );
  equal(controller.availability(), before - handed.length, 'the pool accounts for every reservation');
  for (const owner of owners) {
    controller.releaseBatch(
      controller
        .owners()
        .filter((one) => one.ownerKey === owner)
        .map((one) => one.proxyId),
      owner
    );
  }
}

section(4, 'a pool that cannot satisfy the ask refuses, and reserves nothing');

{
  const all = controller.pool();
  check(all.length > 0, 'the pool has proxies');
  const grabbed = controller.reserveBatch({ ownerKey: 'PROF-GRAB', count: all.length });
  check(grabbed.ok === true, 'every remaining proxy is taken by one owner');
  equal(controller.availability(), 0, 'so nothing is available');

  const refused = controller.reserveBatch({ ownerKey: 'PROF-NEEDY', count: 1 });
  equal(refused.ok, false, 'a batch that needs one is REFUSED');
  equal(refused.error, 'insufficient_proxies', 'with the named refusal');
  equal(refused.available, 0, 'and the count that explains it');
  equal(controller.availability(), 0, 'nothing was reserved by the refusal');
  controller.releaseBatch(
    grabbed.records.map((one) => one.id),
    'PROF-GRAB'
  );
  check(controller.availability() > 0, 'and the pool comes back when the batch is released');
}

section(5, 'a manual pick and a rotation walk never use randomness');

{
  // A source that THROWS: anything that touched it would fail loudly.
  const strict = createProxyController({
    log: quiet,
    random: () => {
      throw new Error('randomness is not used here');
    }
  });
  const claimed = strict.claim(ids[0], 'PROF-MANUAL-2', { sessionId: 'SESSION-X' });
  check(claimed.ok === true, 'a manual claim works with a random source that cannot be used');
  const walk = strict.nextFor('PROF-MANUAL-2', ids[0], {});
  check(walk !== null && walk.id !== ids[0], 'and the rotation walk answers deterministically', JSON.stringify(walk));
  strict.release(ids[0], 'PROF-MANUAL-2');
}

section(6, 'the DISTRIBUTION of the draw, measured — not sampled once or twice');

{
  /**
   * A SEEDED source, so this is a measurement a reader can repeat: a 32-bit LCG (the same numbers every run).
   * The draw is exercised MANY times against one pool, and every proxy must appear, in a spread that is not the
   * pool's order. A "random" picker that returned the first eligible entry, or one that only ever shuffled the
   * tail, fails these bounds.
   */
  const seeded = (seed) => {
    let state = seed >>> 0;
    return () => {
      state = (state * 1664525 + 1013904223) >>> 0;
      return state / 4294967296;
    };
  };

  const pool = controller.pool().map((one) => one.id);
  const singles = new Map(pool.map((id) => [id, 0]));
  const pairs = new Map();
  const trials = 600;

  const local = createProxyController({ log: quiet, random: seeded(20260101) });
  for (let turn = 0; turn < trials; turn += 1) {
    const drawn = local.reserveBatch({ ownerKey: 'PROF-DIST', count: 2 });
    if (drawn.ok !== true) {
      fail += 1;
      console.log(`  FAIL  a draw inside the distribution test was refused — ${JSON.stringify(drawn)}`);
      break;
    }
    const ids = drawn.records.map((one) => one.id);
    for (const id of ids) singles.set(id, (singles.get(id) ?? 0) + 1);
    const key = ids.slice().sort().join('+');
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
    local.releaseBatch(ids, 'PROF-DIST');
  }

  check(
    [...singles.values()].every((count) => count > 0),
    'every eligible proxy is selected at least once over the draws',
    JSON.stringify([...singles.values()])
  );

  const total = [...singles.values()].reduce((sum, count) => sum + count, 0);
  const expected = total / pool.length; // every selection is spread over the whole pool
  const worst = Math.max(...[...singles.values()].map((count) => Math.abs(count - expected) / expected));
  check(
    worst <= 0.25,
    'and no proxy takes a share more than 25% away from an even one (600 draws, two per draw)',
    `expected ≈ ${expected.toFixed(1)} each, worst deviation ${(worst * 100).toFixed(1)}% — ${JSON.stringify([...singles.entries()])}`
  );

  const ordered = pool.slice(0, 2).sort().join('+');
  check(
    pairs.size > pool.length && pairs.size <= 28,
    'many different PAIRS occur, so the draw is not a rotation of the pool`s order',
    `${pairs.size} distinct pairs`
  );
  check(pairs.has(ordered), 'including the pair the pool`s order would always produce', ordered);
  const repeats = Math.max(...pairs.values());
  check(repeats < trials / 2, 'and no single pair dominates the draws', `${repeats} of ${trials}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
