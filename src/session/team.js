/**
 * THE TEAM — one main session's shared workflow, its members, and their assignments.
 *
 * WHAT THIS MODULE IS. The coordination STATE MACHINE of a main session's children, and nothing else:
 * it holds the plan the payload declared, the shared step states, the members and the assignments, and
 * it answers three questions — who may work, on what, and whether the team is finished. It is PURE: no
 * session, no browser, no storage, no clock of its own (`at` is always supplied), so every rule in
 * `docs/organizer-contract.md` §14–§20 can be asserted without Chrome and without the manager.
 *
 * WHY IT EXISTS. The Organizer used to route events and nothing more: each child reported for itself and
 * a member of the main session decided. A team needs the other half — the server has to know which
 * responsibilities exist, which one is eligible, which member may take it, and whether the shared
 * objective was actually reached. None of that is website-specific: the steps, their dependencies, their
 * exclusivity and the final target all come from the payload's plan. This module NEVER names a step, a
 * site or a sequence.
 *
 * THE THREE CONCEPTS, kept apart on purpose:
 *
 *   team target     `plan.target` — the one objective the whole team exists to reach. Owned by the
 *                   main session; never assigned to a member.
 *   member target   `assignment.target` — ONE responsibility from the plan, given to ONE member for as
 *                   long as it takes. It changes throughout the automation; a member that finishes it
 *                   becomes available again, and the team keeps going.
 *   workflow step   `plan.steps[].id` — an executable operation of the shared workflow. A member target
 *                   covers one or more steps, and it is never a copy of the whole workflow.
 *
 * WHAT IT NEVER DOES. It does not deliver anything (the manager owns the session and its document), it
 * does not decide policy the plan did not state (no invented steps, no invented retries, no invented
 * parallelism: a step is exclusive unless the plan says otherwise), and it does not persist.
 */

/** A structured refusal — the same shape every handler in this server answers with. */
const refusal = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

const iso = (at) => (typeof at === 'string' && at ? at : new Date().toISOString());

/** A step id, a target id and a plan id are keys, not prose. */
const ID_LIMIT = 64;
const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** The bounds a plan may not exceed: a coordination table, not an unbounded graph. */
export const PLAN_LIMITS = Object.freeze({ steps: 50, targets: 50, depends: 50, retries: 20, seats: 50 });

/**
 * THE TEAM'S OWN STATES — the shared objective, never a member's.
 *
 * `planned` is before anything happened; `awaiting_auth` is a team that exists but whose members have
 * not all authenticated; `running` means work is assigned; `waiting` means the team is alive with
 * nothing to do right now (a dependency, or no free member); `action_required` is a step a PERSON has to
 * move (never a failure — the workflow keeps its place); `blocked` and `failed` are TERMINAL "it cannot
 * finish", and `completed` is the only successful end.
 */
export const TEAM_STATES = Object.freeze([
  'planned',
  'awaiting_auth',
  'running',
  'waiting',
  'action_required',
  'blocked',
  'failed',
  'completed'
]);

/** How long a failed step waits before it may be handed out again — paced, never capped. */
export const RETRY_BACKOFF_MS = 1500;

/** The longest pause between two attempts of one step, ms: a fast-failing step must not hammer the site. */
export const RETRY_BACKOFF_MAX_MS = 30000;


/**
 * A MEMBER'S STATE. The list keeps "finished my assignment" (`completed`) apart from "waiting for
 * another one" (`available`), because a member finishing its target is NOT the team finishing.
 */
export const MEMBER_STATES = Object.freeze([
  'awaiting_auth',
  /** The member holds its own AUTH assignment: the gate is being worked, not passed yet. */
  'authenticating',
  'available',
  'assigned',
  'working',
  'completed',
  'unavailable',
  'stopped',
  'failed',
  'removed'
]);

/**
 * THE TARGET ID EVERY AUTH ASSIGNMENT CARRIES, and the one member-target id a plan may not use.
 *
 * Authentication is work the server HANDS OUT — one assignment per member, its own attempt, its own result — so
 * it travels through the same envelope as any other assignment. It is not a member target of the shared
 * workflow: that is why the id is reserved here and refused in `planTargets`.
 */
export const AUTH_TARGET = 'auth';

/**
 * THE AUTHENTICATION LIFECYCLE OF ONE MEMBER — tied to its LIVE SESSION, never to a step.
 *
 * `pending`      the gate has not been passed by this session
 * `authenticating` it holds its own `auth` assignment and is working it
 * `authenticated` it passed the gate for THIS live session (the one `executionId` names)
 * `failed`/`stopped` it spent its gate and did not pass
 * `expired`      the session it authenticated with is gone — a new one needs the gate again
 * `reset`        a new execution of the same child began; the previous gate does not carry over
 */
export const MEMBER_AUTH_STATES = Object.freeze([
  'pending',
  'authenticating',
  'authenticated',
  'failed',
  'stopped',
  'expired',
  'reset'
]);

/** AN ASSIGNMENT'S STATE. `released` is the one that says "the attempt ended without an outcome". */
export const ASSIGNMENT_STATES = Object.freeze(['assigned', 'working', 'completed', 'failed', 'stopped', 'released']);

/** A SHARED STEP'S STATE — the five Organizer statuses plus what only a plan can know. */
export const STEP_STATES = Object.freeze(['pending', 'assigned', 'running', 'success', 'fail', 'skip', 'blocked']);

/**
 * WHAT A FAILURE ASKS FOR — the one thing a report may say beyond its five fields.
 *
 * `auto`    another attempt, or another member, can reasonably resolve it: a refused request, a lost race, a
 *           session that went during the step. This is the DEFAULT, because a payload that says nothing must not
 *           be silently parked waiting for a human.
 * `user`    nothing but a person can move it: a CAPTCHA to solve, a one-time code that must be typed, a verification mail,
 *           an account or permission challenge. Retrying it anywhere is a lie.
 */
export const FAILURE_NEEDS = Object.freeze(['auto', 'user']);

/**
 * THE SEVEN STATES A MAIN SESSION CARD MAY SHOW FOR ONE STEP, and the words for them.
 *
 * These are DERIVED (`stepPresentationOf`) from the records and never stored: a step has one state, and whether it
 * reads as "running" or "retrying" is a fact about what the server is doing with it right now. A surface therefore
 * never has to read an error message to decide whether a failure is being recovered.
 */
export const STEP_PRESENTATIONS = Object.freeze({
  running: { label: 'Running', tone: 'running' },
  retrying: { label: 'Retrying', tone: 'warning' },
  reassigned: { label: 'Reassigned', tone: 'warning' },
  waiting: { label: 'Waiting', tone: 'idle' },
  action: { label: 'Action required', tone: 'danger' },
  success: { label: 'Success', tone: 'success' },
  failed: { label: 'Terminal failure', tone: 'danger' },
  skipped: { label: 'Skipped', tone: 'disabled' }
});


/** The states a step can never leave: a required step in one of these means the objective is unreachable. */
const STEP_TERMINAL = Object.freeze(['success', 'fail', 'skip', 'blocked']);

/** The states that mean "this step will never succeed". */
const STEP_IMPOSSIBLE = Object.freeze(['fail', 'skip', 'blocked']);

/** The states that mean "work is happening". */
const ASSIGNMENT_ACTIVE = Object.freeze(['assigned', 'working']);

/** How many assignments one main session keeps in its view. Older closed ones are dropped. */
export const ASSIGNMENT_HISTORY_LIMIT = 100;

/** A boolean field of the plan, or null when it is neither a boolean nor absent. */
const flag = (value, fallback) => (value === undefined ? fallback : typeof value === 'boolean' ? value : null);

/** A bounded non-negative integer field of the plan, or null when the value cannot be one. */
function whole(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || Number.isInteger(value) !== true || value < min || value > max) return null;
  return value;
}

/** One key of the plan's root, refused by name when it is not documented. */
const PLAN_FIELDS = Object.freeze(['id', 'auth', 'steps', 'target', 'targets']);

/** One key of a plan step. */
const STEP_FIELDS = Object.freeze(['id', 'depends', 'exclusive', 'seats', 'optional', 'retries']);

/** One key of a member target. */
const TARGET_FIELDS = Object.freeze(['id', 'steps']);

/** One key of `plan.target`. */
const OBJECTIVE_FIELDS = Object.freeze(['id', 'requires']);

/** A key that is an id: trimmed, bounded, and made of segments. */
function key(value, { error, message }) {
  const wanted = text(value);
  if (!wanted) return refusal(error, message);
  if (wanted.length > ID_LIMIT || SEGMENT.test(wanted) !== true) {
    return refusal(
      error === 'invalid_depends' || error === 'invalid_requires' || error === 'invalid_targets'
        ? error
        : error.replace(/_required$/, '_invalid'),
      `an id is at most ${ID_LIMIT} characters of letters, digits, dot, dash or underscore`
    );
  }
  return { ok: true, value: wanted };
}

/**
 * THE GLOBAL OBJECTIVE, DERIVED FROM THE GRAPH — the REQUIRED TERMINAL work units, and nothing else.
 *
 * The objective is read from the dependencies alone: every non-optional step that no other required step depends
 * on. A step something else needs is a PREREQUISITE, not an end; a step nothing needs is an end. So
 *
 *   A → B → C → D              the objective is D — and adding E makes it E, with no change here or anywhere;
 *   A → B → D,  A → C → E      the objective is { D, E }: every required branch carries one end;
 *   A → B → C?                 the objective is B: an optional step is never an end the team has to reach;
 *   ASK → DONE (DONE optional) the objective is ASK — same rule, one step earlier.
 *
 * A payload's REQUIRED steps are therefore all inside its objective's closure (a step something needs can only be
 * reached through it), and its REQUIRED terminal step IS the objective. Which steps those are is the payload's
 * declaration; nothing here knows a single one.
 *
 * WHY NOT "the last step of the array": an array has an order but no meaning, and a branching workflow has more
 * than one end. WHY NOT "every non-optional step": that is a LIST of work, not an objective — it would turn a
 * step that only an optional branch needs into a permanent requirement the plan never declared, and it would
 * have to be rewritten by hand every time the workflow grows a step.
 *
 * A plan that makes EVERY work step optional has no required end at all (`[]`), which is what it said.
 *
 * @param {{steps?: Array<{id: string, depends?: string[], optional?: boolean}>, auth?: string}} plan
 * @returns {string[]} the step ids the team's completion is decided by
 */
export function objectiveOf(plan) {
  const required = (plan?.steps ?? []).filter((step) => step.optional !== true && step.id !== plan?.auth);
  const depended = new Set();
  for (const step of required) for (const dependency of step.depends ?? []) depended.add(dependency);
  return required.filter((step) => depended.has(step.id) !== true).map((step) => step.id);
}

/**
 * THE OBJECTIVE AND EVERYTHING IT RESTS ON — the objective's dependency closure.
 *
 * Completion is the objective's own words, but a FAILURE anywhere underneath it is the objective becoming
 * unreachable: a prerequisite that permanently failed means its end can never be reached, and saying only
 * "the end is still pending" would hide a dead team behind a pending row.
 */
function objectiveClosure(team, objective) {
  const byId = new Map(team.plan.steps.map((step) => [step.id, step]));
  const seen = new Set();
  const stack = [...objective];
  while (stack.length > 0) {
    const stepId = stack.pop();
    if (seen.has(stepId)) continue;
    seen.add(stepId);
    for (const dependency of byId.get(stepId)?.depends ?? []) stack.push(dependency);
  }
  return [...seen];
}

/**
 * VALIDATES ONE PLAN — the shared workflow the payload declares for this main session.
 *
 * THE PLAN IS THE ONLY PLACE A STEP NAME COMES FROM. The server has no list of steps, no sequence and no
 * idea what a site needs; it accepts the payload's own graph and checks only that the graph is usable:
 * ids, dependencies, one authentication step, targets that cover every step, and the final objective.
 *
 * Everything is refused rather than repaired. A plan the server "fixed" would be a plan the payload never
 * wrote, and the assignments derived from it would be work nobody asked for.
 *
 * @param {unknown} value - the payload's `plan`
 * @returns {{ok: true, plan: object} | {ok: false, error: string, message: string}}
 */
export function normalizePlan(value) {
  if (!isPlainObject(value)) {
    return refusal('invalid_plan', 'a plan is { id, auth, steps, target, targets? }');
  }

  const extra = Object.keys(value).filter((field) => PLAN_FIELDS.includes(field) !== true);
  if (extra.length > 0) {
    return refusal('unknown_plan_field', `a plan carries ${PLAN_FIELDS.join(', ')}; "${extra[0]}" is not one of them`);
  }

  const planKey = key(value.id, { error: 'plan_id_required', message: 'a plan needs an id' });
  if (planKey.ok !== true) return planKey;

  if (Array.isArray(value.steps) !== true || value.steps.length === 0) {
    return refusal('steps_required', 'a plan needs the steps of its shared workflow, in `steps`');
  }
  if (value.steps.length > PLAN_LIMITS.steps) {
    return refusal('too_many_steps', `a plan carries at most ${PLAN_LIMITS.steps} steps`);
  }

  const steps = [];
  const ids = new Set();

  for (let index = 0; index < value.steps.length; index += 1) {
    const parsed = planStep(value.steps[index], index, ids);
    if (parsed.ok !== true) return parsed;
    ids.add(parsed.step.id);
    steps.push(parsed.step);
  }


  // DEPENDENCIES NAME STEPS OF THIS PLAN. A dependency the plan does not declare is not a dependency, it is a
  // typo the server would otherwise silently satisfy.
  for (const step of steps) {
    for (const dependency of step.depends) {
      if (ids.has(dependency) !== true) {
        return refusal(
          'unknown_dependency',
          `the step "${step.id}" depends on "${dependency}", which this plan does not declare`
        );
      }
    }
  }

  const cycle = findCycle(steps);
  if (cycle) return refusal('dependency_cycle', `the steps depend on each other in a cycle: ${cycle.join(' → ')}`);

  const auth = text(value.auth);
  if (!auth) {
    return refusal('auth_step_required', 'a plan must name the step every member authenticates with, in `auth`');
  }
  const authStep = steps.find((step) => step.id === auth);
  if (!authStep) {
    return refusal('unknown_auth_step', `the authentication step "${auth}" is not one of this plan’s steps`);
  }
  if (authStep.depends.length > 0 || steps.some((step) => step.depends.includes(auth))) {
    // AUTHENTICATION IS EACH MEMBER'S OWN GATE, not a step of the shared graph: it cannot wait on shared work,
    // and shared work cannot be handed to a member that has not passed it.
    return refusal(
      'auth_step_dependency',
      'the authentication step belongs to each member, so it depends on nothing and nothing depends on it'
    );
  }

  const objective = value.target === undefined ? {} : value.target;
  if (!isPlainObject(objective)) return refusal('invalid_target', 'a plan’s target is { id?, requires? }');

  const unknownObjective = Object.keys(objective).filter((field) => OBJECTIVE_FIELDS.includes(field) !== true);
  if (unknownObjective.length > 0) {
    return refusal(
      'unknown_target_field',
      `a plan’s target carries ${OBJECTIVE_FIELDS.join(', ')}; "${unknownObjective[0]}" is not one of them`
    );
  }

  const targetId = key(objective.id === undefined ? `${planKey.value}.target` : objective.id, {
    error: 'target_id_required',
    message: 'a plan’s target needs an id'
  });
  if (targetId.ok !== true) return targetId;

  /**
   * THE OBJECTIVE, WHEN THE PLAN DOES NOT SPELL IT OUT — derived from the graph, never from the last row and never
   * from the list of work (§15, §20). A plan that DOES spell it out is taken at its word, because a payload may
   * legitimately narrow or widen what its own workflow is for.
   */
  const defaultRequires = objectiveOf({ steps, auth });
  const requiresRaw = objective.requires === undefined ? defaultRequires : objective.requires;
  if (Array.isArray(requiresRaw) !== true) {
    return refusal('invalid_requires', 'the target’s `requires` is an array of step ids');
  }

  const requires = [];
  for (const wanted of requiresRaw) {
    const stepId = key(wanted, { error: 'invalid_requires', message: 'a required step is named by its id' });
    if (stepId.ok !== true) return stepId;
    if (ids.has(stepId.value) !== true) {
      return refusal('unknown_requires', `the target requires "${stepId.value}", which this plan does not declare`);
    }
    if (stepId.value === auth) {
      return refusal(
        'unknown_requires',
        'the target cannot require the authentication step: that gate is every member’s own'
      );
    }
    if (steps.find((step) => step.id === stepId.value).optional === true) {
      // An optional step that permanently fails is allowed to fail; requiring it would make the objective
      // unreachable by the plan's own words.
      return refusal('required_optional_step', `the step "${stepId.value}" is optional, so the target cannot require it`);
    }
    if (requires.includes(stepId.value) !== true) requires.push(stepId.value);
  }

  const targets = planTargets(value.targets, steps, auth);
  if (targets.ok !== true) return targets;

  return {
    ok: true,
    plan: { id: planKey.value, auth, steps, target: { id: targetId.value, requires }, targets: targets.targets }
  };
}


/** ONE STEP of the plan, validated on its own. `ids` is what the previous steps already claimed. */
function planStep(entry, index, ids) {
  if (!isPlainObject(entry)) return refusal('invalid_step', `step ${index} must be an object`, { index });

  const unknown = Object.keys(entry).filter((field) => STEP_FIELDS.includes(field) !== true);
  if (unknown.length > 0) {
    return refusal(
      'unknown_step_field',
      `a plan step carries ${STEP_FIELDS.join(', ')}; "${unknown[0]}" is not one of them`,
      { index }
    );
  }

  const stepId = key(entry.id, {
    error: 'step_id_required',
    message: `step ${index} needs an id, and it is the name its reports will use`
  });
  if (stepId.ok !== true) return { ...stepId, index };
  if (ids.has(stepId.value)) {
    return refusal('duplicate_step', `the step "${stepId.value}" is declared twice`, { index });
  }

  const dependsRaw = entry.depends === undefined ? [] : entry.depends;
  if (Array.isArray(dependsRaw) !== true) {
    return refusal('invalid_depends', `the dependencies of "${stepId.value}" are an array of step ids`, { index });
  }
  if (dependsRaw.length > PLAN_LIMITS.depends) {
    return refusal('invalid_depends', `a step depends on at most ${PLAN_LIMITS.depends} steps`, { index });
  }

  const depends = [];
  for (const dependency of dependsRaw) {
    const dep = key(dependency, { error: 'invalid_depends', message: 'a dependency is a step id' });
    if (dep.ok !== true) return { ...dep, index };
    if (dep.value === stepId.value) {
      return refusal('self_dependency', `the step "${stepId.value}" cannot depend on itself`, { index });
    }
    if (depends.includes(dep.value) !== true) depends.push(dep.value);
  }

  const exclusive = flag(entry.exclusive, true);
  if (exclusive === null) {
    return refusal(
      'invalid_exclusive',
      `the exclusivity of "${stepId.value}" is a boolean (true — the workflow said nothing about safe concurrency)`,
      { index }
    );
  }

  const seats = whole(entry.seats, 1, 1, PLAN_LIMITS.seats);
  if (seats === null) {
    return refusal('invalid_seats', `the seats of "${stepId.value}" are a whole number from 1`, { index });
  }

  const optional = flag(entry.optional, false);
  if (optional === null) {
    return refusal('invalid_optional', `whether "${stepId.value}" is optional is a boolean`, { index });
  }

  const retries = whole(entry.retries, 0, 0, PLAN_LIMITS.retries);
  if (retries === null) {
    return refusal(
      'invalid_retries',
      `the retries of "${stepId.value}" are a whole number from 0 to ${PLAN_LIMITS.retries}`,
      { index }
    );
  }

  return {
    ok: true,
    step: {
      id: stepId.value,
      depends,
      // THE DEFAULT IS THE SAFE ONE: a step the plan says nothing about is exclusive, so the server never
      // invents a second copy of the same work.
      exclusive,
      seats: exclusive === true ? 1 : seats,
      optional,
      retries
    }
  };
}


/**
 * THE MEMBER TARGETS: which steps travel together in one assignment.
 *
 * A plan that declares none gets ONE TARGET PER STEP — the honest default, because the server cannot know
 * which operations belong together. A plan that declares them is checked for full coverage: a step no target
 * covers could never be assigned, and the objective would be unreachable while every answer looked healthy.
 */
function planTargets(raw, steps, auth) {
  if (raw === undefined) {
    const targets = steps.filter((step) => step.id !== auth).map((step) => ({ id: step.id, steps: [step.id] }));
    return { ok: true, targets };
  }

  if (Array.isArray(raw) !== true) {
    return refusal('invalid_targets', 'a plan’s member targets are an array of { id, steps }');
  }
  if (raw.length > PLAN_LIMITS.targets) {
    return refusal('too_many_targets', `a plan carries at most ${PLAN_LIMITS.targets} member targets`);
  }

  const targets = [];
  const claimed = new Set();

  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!isPlainObject(entry)) return refusal('invalid_targets', `member target ${index} must be an object`, { index });

    const unknown = Object.keys(entry).filter((field) => TARGET_FIELDS.includes(field) !== true);
    if (unknown.length > 0) {
      return refusal(
        'unknown_target_field',
        `a member target carries ${TARGET_FIELDS.join(', ')}; "${unknown[0]}" is not one of them`,
        { index }
      );
    }

    const targetId = key(entry.id, { error: 'target_id_required', message: `member target ${index} needs an id` });
    if (targetId.ok !== true) return { ...targetId, index };
    if (targetId.value === AUTH_TARGET) {
      // THE GATE IS NOT A MEMBER TARGET. The server mints one AUTH assignment per member; a target with that id
      // would be a second, competing way to hand out the same thing.
      return refusal('reserved_target_id', `"${AUTH_TARGET}" is reserved for the authentication assignment`, { index });
    }
    if (targets.some((target) => target.id === targetId.value)) {
      return refusal('duplicate_target', `the member target "${targetId.value}" is declared twice`, { index });
    }
    if (Array.isArray(entry.steps) !== true || entry.steps.length === 0) {
      return refusal('invalid_targets', `the member target "${targetId.value}" names the steps it covers`, { index });
    }

    const targetSteps = [];
    for (const wanted of entry.steps) {
      const stepId = key(wanted, { error: 'invalid_targets', message: 'a member target covers step ids' });
      if (stepId.ok !== true) return { ...stepId, index };
      if (steps.some((step) => step.id === stepId.value) !== true) {
        return refusal(
          'unknown_target_step',
          `the member target "${targetId.value}" covers "${stepId.value}", which this plan does not declare`,
          { index }
        );
      }
      if (stepId.value === auth) {
        return refusal('unknown_target_step', 'the authentication step is never part of a member target', { index });
      }
      if (claimed.has(stepId.value)) {
        return refusal('duplicate_target_step', `the step "${stepId.value}" belongs to more than one member target`, {
          index
        });
      }
      claimed.add(stepId.value);
      targetSteps.push(stepId.value);
    }

    targets.push({ id: targetId.value, steps: targetSteps });
  }

  const uncovered = steps.find((step) => step.id !== auth && claimed.has(step.id) !== true);
  if (uncovered) {
    return refusal(
      'uncovered_step',
      `the step "${uncovered.id}" belongs to no member target, so no member could ever be given it`
    );
  }

  return { ok: true, targets };
}


/** The first cycle in the dependency graph as a readable path, or null. Depths are bounded by the plan. */
function findCycle(steps) {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const visiting = [];
  const done = new Set();

  const walk = (stepId) => {
    if (done.has(stepId)) return null;
    const at = visiting.indexOf(stepId);
    if (at >= 0) return [...visiting.slice(at), stepId];

    visiting.push(stepId);
    const step = byId.get(stepId);
    for (const dependency of step ? step.depends : []) {
      const cycle = walk(dependency);
      if (cycle) return cycle;
    }
    visiting.pop();
    done.add(stepId);
    return null;
  };

  for (const step of steps) {
    const cycle = walk(step.id);
    if (cycle) return cycle;
  }
  return null;
}

/** The plan as one comparable string — how the server tells a re-declaration from a rewrite. */
export const planSignature = (plan) => JSON.stringify(plan ?? null);

// ---- the team's own state ---------------------------------------------------

/**
 * ONE TEAM, created when a main session's coordinator declares its plan.
 *
 * EVERY STEP STARTS `pending`, and every member is adopted by `syncMembers` — the registry's own children
 * are the roster, so nothing here invents membership. `planSignature` is what makes an identical
 * re-declaration idempotent and a different one a refusal.
 *
 * @param {{mainSessionId: string, coordinatorId: string, plan: object, at?: string|null}} input
 * @returns {object} the team, ready for `syncMembers`
 */
export function createTeam({ mainSessionId, coordinatorId, plan, at = null } = {}) {
  const now = iso(at);
  const team = {
    mainSessionId: String(mainSessionId ?? ''),
    coordinatorId: String(coordinatorId ?? ''),
    planId: plan?.id ?? null,
    planSignature: planSignature(plan),
    plan,
    createdAt: now,
    updatedAt: now,
    /** Arrival counter for team-level facts (a report applied, an assignment opened or closed). */
    position: 0,
    assignmentSeq: 0,
    /** stepId -> the shared step's own state. */
    steps: new Map(),
    /** assignmentId -> the assignment. Insertion order is creation order. */
    assignments: new Map(),
    /** memberId (== session id) -> the member's coordination record. */
    members: new Map()
  };

  for (const step of plan?.steps ?? []) {
    team.steps.set(step.id, {
      id: step.id,
      state: 'pending',
      failures: 0,
      assignmentId: null,
      memberId: null,
      updatedAt: now
    });
  }

  return team;
}

/** Counts one team-level fact, so two answers can be ordered without a clock comparison. */
function stamp(team, at) {
  team.position += 1;
  team.updatedAt = iso(at);
  return team.position;
}

/** One member's coordination record, or null. */
export const memberOf = (team, memberId) => team?.members?.get(String(memberId ?? '')) ?? null;

/** One assignment's record, or null. */
export const assignmentOf = (team, assignmentId) =>
  assignmentId ? (team?.assignments?.get(String(assignmentId)) ?? null) : null;

/** The member's open assignment (at most one per member), or null. */
export function activeAssignmentOf(team, memberId) {
  const member = memberOf(team, memberId);
  const assignment = assignmentOf(team, member?.assignmentId);
  if (assignment && ASSIGNMENT_ACTIVE.includes(assignment.state)) return assignment;
  return null;
}

/**
 * THE MEMBER'S OWN AUTH ASSIGNMENT, when it holds one — the attempt its `auth` reports belong to.
 *
 * A member holds at most one assignment at a time, so this is a lookup and not a second bookkeeping: the gate
 * is an assignment like any other (`auth: true`), which is what lets a `running`/`success` report be scoped to
 * one attempt of one member instead of being a bare claim about the shared team.
 */
export function authAssignmentOf(team, memberId) {
  const member = memberOf(team, memberId);
  if (!member || member.authenticated === true) return null;
  const assignment = assignmentOf(team, member.assignmentId);
  if (assignment && assignment.auth === true && ASSIGNMENT_ACTIVE.includes(assignment.state)) return assignment;
  return null;
}

/**
 * THE ASSIGNMENT A REPORT ABOUT ONE STEP BELONGS TO — the open one, or the last closed attempt that
 * carried it.
 *
 * This is what makes an attempt a fact rather than a guess: the reporter names only a step (the five
 * standard fields), and the server resolves WHICH attempt it is talking about from its own records. A
 * retry is therefore a NEW assignment with its own id, and a `running` report for it is not stale — the
 * thing that would otherwise make a retried step impossible to report.
 *
 * @returns {{assignment: object|null, open: boolean}}
 */
export function assignmentForStep(team, memberId, stepId) {
  const member = memberOf(team, memberId);
  const open = assignmentOf(team, member?.assignmentId);
  if (open && ASSIGNMENT_ACTIVE.includes(open.state) && open.steps.includes(stepId)) {
    return { assignment: open, open: true };
  }

  let latest = null;
  for (const assignment of team.assignments.values()) {
    if (assignment.memberId !== member?.id) continue;
    if (assignment.steps.includes(stepId) !== true) continue;
    latest = assignment;
  }
  return { assignment: latest, open: false };
}


// ---- members ---------------------------------------------------------------

/**
 * ADOPTS THE MAIN SESSION'S CURRENT CHILDREN AS MEMBERS, and reconciles the ones that left.
 *
 * THE ROSTER IS THE REGISTRY'S, never the payload's: the session manager passes what `#childrenOf`
 * already answers, so a member exists because the server says it does. Nothing is dropped from the roster
 * here — a member that closed becomes `unavailable`, one whose row is gone becomes `removed`, and both stay
 * listed. That is what keeps "an unauthenticated child" from disappearing out of the accounting.
 *
 * A CHILD THAT REOPENS IS A NEW RUN, so its authentication is cleared: authentication describes the
 * execution that performed it, and the execution is gone with the browser.
 *
 * @param {object} team
 * @param {Array<{id: string, label?: string, open?: boolean}>} roster
 * @param {{at?: string|null}} [options]
 * @returns {{joined: string[], reopened: string[], closed: string[], left: string[]}}
 */
export function syncMembers(team, roster = [], { at = null } = {}) {
  const now = iso(at);
  const joined = [];
  const reopened = [];
  const closed = [];
  const left = [];
  const seen = new Set();

  for (const entry of Array.isArray(roster) ? roster : []) {
    const id = text(entry?.id);
    if (!id) continue;
    seen.add(id);

    let member = team.members.get(id);
    if (!member) {
      member = {
        id,
        label: typeof entry.label === 'string' ? entry.label : '',
        authenticated: false,
        /**
         * THE AUTHENTICATION LIFECYCLE, one word (see `MEMBER_AUTH_STATES`): `pending` here, because a member that
         * has never reported its gate has not passed it. `authenticated` is the boolean truth every rule reads;
         * this is the same fact in the words a surface must be able to say, and it is only ever set beside it.
         */
        auth: 'pending',
        executionId: null,
        authAt: null,
        // A CHILD THAT IS NOT RUNNING CANNOT AUTHENTICATE, so it joins as `unavailable`: it is a member (it
        // counts, it is listed, its row survives) but it has no run to pass the gate with yet.
        state: entry.open === true ? 'awaiting_auth' : 'unavailable',
        assignmentId: null,
        reason: null,
        open: entry.open === true,
        last: null,
        updatedAt: now
      };
      team.members.set(id, member);
      joined.push(id);
      continue;
    }

    if (typeof entry.label === 'string' && entry.label) member.label = entry.label;
    const wasOpen = member.open === true;
    member.open = entry.open === true;

    if (member.open === true && wasOpen !== true && member.state !== 'removed') {
      member.authenticated = false;
      // A REOPENED CHILD IS A NEW LIVE SESSION: whatever it authenticated before died with its browser.
      member.auth = 'reset';
      member.executionId = null;
      member.authAt = null;
      member.reason = null;
      if (['unavailable', 'stopped', 'available', 'completed', 'assigned', 'working', 'authenticating'].includes(member.state)) {
        member.state = 'awaiting_auth';
      }
      reopened.push(id);
    }

    if (member.open !== true && ['failed', 'removed', 'stopped'].includes(member.state) !== true) {
      if (member.state !== 'unavailable') closed.push(id);
      // THE LIVE SESSION IS GONE, so the authentication it carried is expired — not pending, never still valid.
      if (member.authenticated === true) member.auth = 'expired';
      member.authenticated = false;
      member.state = 'unavailable';
    }
  }

  for (const member of team.members.values()) {
    if (seen.has(member.id) || member.state === 'removed') continue;
    member.state = 'removed';
    member.open = false;
    member.reason = 'left';
    member.updatedAt = now;
    left.push(member.id);
  }

  return { joined, reopened, closed, left };
}

/** The members that count for readiness: present, open, and not terminally unusable. */
export function participatingMembers(team) {
  return [...team.members.values()].filter(
    (member) => member.open === true && ['failed', 'stopped', 'removed', 'unavailable'].includes(member.state) === false
  );
}

/** The members that could be given work: authenticated, idle, open, not terminally unusable. */
export function idleMembers(team) {
  return [...team.members.values()].filter(
    (member) =>
      member.open === true &&
      member.authenticated === true &&
      member.assignmentId === null &&
      ['available', 'completed'].includes(member.state)
  );
}


// ---- authentication --------------------------------------------------------

/**
 * THE MANDATORY GATE — one member, its own report, its own execution.
 *
 * THE RULE IS THE SERVER'S, NOT THE PAYLOAD'S: authentication is the one step every member must pass
 * before ordinary work, it cannot be skipped, and one member's success never authenticates another (the
 * identity was already cross-checked against the trusted bridge, so the member here is the reporter).
 *
 * A FAILED AUTHENTICATION IS A FAILURE. It is never converted into a skip or a success: the member becomes
 * `failed` with `reason: 'auth_failed'`, it stays listed, and it receives no work.
 *
 * @param {object} team
 * @param {string} memberId - the TRUSTED emitting session
 * @param {{status: string, executionId?: string|null, at?: string|null}} input
 * @returns {{ok: true, changed: boolean, member: object} | {ok: false, error: string, message: string}}
 */
export function authenticate(team, memberId, { status, executionId = null, at = null } = {}) {
  const member = memberOf(team, memberId);
  if (!member) return refusal('not_a_team_member', 'that session is not a member of this main session’s team');
  const now = iso(at);

  if (status === 'skip') {
    // NOT ATTEMPTED IS NOT AUTHENTICATED, and there is no third answer: a skip would let a member past the
    // one gate the server enforces on every payload's behalf.
    return refusal('auth_not_skippable', 'authentication cannot be skipped: every member must pass its own `auth` step');
  }

  if (status === 'running') {
    member.auth = 'authenticating';
    member.updatedAt = now;
    return { ok: true, changed: false, member };
  }

  if (status === 'success') {
    member.authenticated = true;
    member.auth = 'authenticated';
    member.executionId = typeof executionId === 'string' && executionId ? executionId : member.executionId;
    member.authAt = now;
    member.reason = null;
    if (['awaiting_auth', 'failed', 'stopped'].includes(member.state) && member.assignmentId === null) {
      member.state = 'available';
    }
    member.updatedAt = now;
    stamp(team, now);
    return { ok: true, changed: true, member };
  }

  if (status === 'fail') {
    member.authenticated = false;
    member.auth = 'failed';
    member.executionId = typeof executionId === 'string' && executionId ? executionId : member.executionId;
    member.state = 'failed';
    member.reason = 'auth_failed';
    member.updatedAt = now;
    stamp(team, now);
    return { ok: true, changed: true, member };
  }

  // `stopped`: the member ended its own authentication. It is not authenticated, and it is not a failure
  // either — but it may not be given work until a later execution authenticates.
  member.authenticated = false;
  member.auth = 'stopped';
  member.state = 'stopped';
  member.reason = 'auth_stopped';
  member.updatedAt = now;
  stamp(team, now);
  return { ok: true, changed: true, member };
}


// ---- assignments -----------------------------------------------------------

/** The plan step, or null. */
const planStepOf = (team, stepId) => team.plan.steps.find((step) => step.id === stepId) ?? null;

/**
 * WHEN A FAILED STEP MAY BE HANDED OUT AGAIN — a pause that grows with the failures, and never a limit.
 *
 * The first retry is immediate — a first failure is usually a transient (a lost race, a session that went during the
 * step), and making the team wait for it would cost more than it saves. From the second failure on, each attempt
 * waits `RETRY_BACKOFF_MS`, doubling up to `RETRY_BACKOFF_MAX_MS`. That is what keeps a step that fails in 200 ms
 * from becoming a hot loop across the whole team while still leaving the step retryable forever: the schedule is
 * pacing, and nothing here can terminate the workflow.
 */
function retryAtOf(step, now) {
  const failures = Math.max(1, step?.failures ?? 1);
  if (failures <= 1) return null;
  const pause = Math.min(RETRY_BACKOFF_MAX_MS, RETRY_BACKOFF_MS * 2 ** Math.min(10, failures - 2));
  return new Date(Date.parse(now) + pause).toISOString();
}

/** Whether a step's own pause has elapsed (`retryAt`), so no pass hands it out early. */
function readyToRetry(step, now) {
  const at = step?.retryAt;
  if (typeof at !== 'string' || !at) return true;
  const when = Date.parse(at);
  if (Number.isNaN(when)) return true;
  return when <= Date.parse(now);
}


/** How many members may hold one target at once: one unless the plan says every step is parallel-safe. */
function targetSeats(team, target) {
  const steps = target.steps.map((stepId) => planStepOf(team, stepId)).filter(Boolean);
  if (steps.length === 0) return 0;
  if (steps.some((step) => step.exclusive !== false)) return 1;
  return Math.min(...steps.map((step) => step.seats));
}

/**
 * THE STEPS ONE TARGET MAY BE SCHEDULED ON.
 *
 * `pending` is always schedulable. A step that is already OUT is schedulable again ONLY inside a target the
 * plan declared parallel (`exclusive: false` on every one of its steps) AND only while that target has a free
 * seat — which is exactly the difference between "two members work this together, as the workflow permits" and
 * "this exclusive step got a second copy", which never happens.
 */
function assignableStepsOf(team, target) {
  const parallel =
    target.steps.length > 0 &&
    target.steps.every((stepId) => planStepOf(team, stepId)?.exclusive === false);
  return target.steps.filter((stepId) => {
    const state = team.steps.get(stepId)?.state;
    if (state === 'pending') return true;
    return parallel && (state === 'assigned' || state === 'running');
  });
}

/** How many active assignments one target already has. */
function activeCountOf(team, target) {
  let count = 0;
  for (const assignment of team.assignments.values()) {
    if (assignment.target === target.id && ASSIGNMENT_ACTIVE.includes(assignment.state)) count += 1;
  }
  return count;
}

/** One dependency is satisfied only by a step that SUCCEEDED. */
const dependencyMet = (team, stepId) => team.steps.get(stepId)?.state === 'success';

/**
 * THE STEPS ONE ASSIGNMENT MAY CARRY FROM ONE TARGET — dependency-closed, in the workflow's own order.
 *
 * A MEMBER TARGET IS A CHAIN, NOT A BAG. The payload groups the steps one browser must do together because each
 * one reads what the previous one left in hand (its targets are chains such as `a → b`, `c → d → e`), so the
 * dependency between them is INSIDE the target and inside one member's assignment — the member runs them in
 * order, and the second one's prerequisite is satisfied by the first one succeeding in the same assignment.
 *
 * That is why the choice is a FIXPOINT and not a filter: a step is schedulable when every dependency has
 * SUCCEEDED or is already part of this same assignment. `chosen` therefore comes out in dependency order (the
 * order the payload will run), and a step whose prerequisite is neither done nor included simply waits for a
 * later pass — it is never dropped and never invented.
 */
function schedulableStepsOf(team, target) {
  const candidates = assignableStepsOf(team, target);
  const chosen = [];
  let moved = true;

  while (moved) {
    moved = false;
    for (const stepId of candidates) {
      if (chosen.includes(stepId)) continue;
      const depends = planStepOf(team, stepId)?.depends ?? [];
      const ready = depends.every(
        (dependency) => dependencyMet(team, dependency) === true || chosen.includes(dependency) === true
      );
      if (ready !== true) continue;
      chosen.push(stepId);
      moved = true;
    }
  }

  return chosen;
}

/**
 * THE TARGETS THAT MAY BE ASSIGNED RIGHT NOW, in the plan's own order.
 *
 * A TARGET IS ELIGIBLE WHEN AT LEAST ONE OF ITS STEPS IS. That is the contract's own rule (§16.5, step 3) and it
 * is the difference between a workflow that moves and one that stalls: a target whose SECOND step waits on its
 * FIRST is not waiting for the team — the first step is ready, and the second travels with it (see
 * `schedulableStepsOf`). Asking instead whether EVERY step of the target is ready makes any chained target
 * permanently ineligible, which is exactly how a real payload — whose first target was a chain — could declare a
 * workflow whose every target was skipped forever and whose members waited on `dependency` with nothing out.
 *
 * The rules that remain are all metadata-driven: every remaining step is `pending` (never a second copy of
 * running work), no dependency of the chosen steps is unmet, and the target has a free seat.
 */
export function eligibleTargets(team) {
  const eligible = [];
  for (const target of team.plan.targets) {
    if (activeCountOf(team, target) >= targetSeats(team, target)) continue;
    const steps = schedulableStepsOf(team, target);
    if (steps.length === 0) continue;
    eligible.push({ target, steps });
  }
  return eligible;
}

/**
 * WHICH MEMBER GETS THIS WORK — and the retry rule, in one place.
 *
 * A step that just failed is handed to SOMEBODY ELSE whenever somebody else is free: that is what makes a retry a
 * reassignment rather than a loop on the same browser, without ever losing the step's identity. When every free
 * member has already failed it (a one-member team, or a failure that is not member-specific) the first free member
 * is used — the workflow keeps retrying, which is the point.
 */
function pickMember(members, taken, steps, team, now = iso(null)) {
  const free = members.filter((member) => taken.has(member.id) !== true);
  if (free.length === 0) return null;
  /**
   * THE PAUSE IS PER EGRESS, NOT PER STEP. A member that just failed a step does not get it back until the step's
   * pause has elapsed; ANY OTHER free member may take it immediately, which is what makes a retry a reassignment
   * rather than a wait. With one member the step simply retries after the pause — paced, never capped.
   */
  const usable = free.filter((member) =>
    steps.every((stepId) => {
      const record = team.steps.get(stepId);
      if (!record || record.reassignFrom !== member.id) return true;
      return readyToRetry(record, now);
    })
  );
  if (usable.length === 0) return null;
  const avoid = new Set(
    steps.map((stepId) => team.steps.get(stepId)?.reassignFrom ?? null).filter((id) => typeof id === 'string' && id)
  );
  if (avoid.size === 0) return usable[0];
  return usable.find((member) => avoid.has(member.id) !== true) ?? usable[0];
}

/**
 * ONE ASSIGNMENT — the member target, the steps it covers, and the member that owns it.
 *
 * The id is minted by the server and is unique inside this main session, because it is the correlation
 * every later report is resolved against (`assignmentForStep`).
 */
function openAssignment(team, { target, steps, member, at }) {
  const now = iso(at);
  team.assignmentSeq += 1;
  const id = `ASG-${String(team.assignmentSeq).padStart(4, '0')}`;
  const attempt = 1 + Math.max(0, ...steps.map((stepId) => team.steps.get(stepId)?.failures ?? 0));

  const assignment = {
    id,
    target: target.id,
    steps: [...steps],
    memberId: member.id,
    executionId: member.executionId ?? null,
    attempt,
    state: 'assigned',
    reason: null,
    createdAt: now,
    updatedAt: now
  };
  team.assignments.set(id, assignment);

  for (const stepId of steps) {
    const step = team.steps.get(stepId);
    step.state = 'assigned';
    /**
     * THE ATTEMPT IS RECORDED ON THE STEP, so a surface can say WHO is working it and whether this attempt is a
     * retry — and `reassigned` is the one fact a card needs to say "Reassigning step…" instead of "Retrying".
     */
    step.attempts = (step.attempts ?? 0) + 1;
    step.lastAssigned = { member: member.id, at: now, attempt };
    step.reassigned = typeof step.reassignFrom === 'string' && step.reassignFrom !== member.id;
    step.retryAt = null;
    // A PARALLEL COPY POINTS AT ITS FIRST OWNER: the record keeps the attempt that started the step, while
    // every member holding a copy owns its own assignment.
    if (step.assignmentId === null) {
      step.assignmentId = id;
      step.memberId = member.id;
    }
    step.updatedAt = now;
  }

  member.assignmentId = id;
  member.state = 'assigned';
  member.updatedAt = now;
  stamp(team, now);

  trimHistory(team);
  return assignment;
}

/**
 * ONE MEMBER'S AUTH ASSIGNMENT — the gate, handed out like any other piece of work.
 *
 * It carries the reserved target id (`AUTH_TARGET`), the plan's own `auth` step, the member's execution and its
 * own attempt number. The SHARED step record is not moved: authentication is per member, and the team's answer
 * about it is derived (`stepView`/`authView`), so one member's success can never look like another's.
 *
 * The member's state becomes `authenticating`: it holds work, it is not available for ordinary assignments, and
 * it has not passed the gate.
 */
function openAuthAssignment(team, member, at) {
  const now = iso(at);
  team.assignmentSeq += 1;
  const id = `ASG-${String(team.assignmentSeq).padStart(4, '0')}`;
  const record = team.steps.get(team.plan.auth);

  const assignment = {
    id,
    target: AUTH_TARGET,
    steps: [team.plan.auth],
    auth: true,
    memberId: member.id,
    executionId: member.executionId ?? null,
    attempt: 1 + (record?.failures ?? 0),
    state: 'assigned',
    reason: null,
    createdAt: now,
    updatedAt: now
  };
  team.assignments.set(id, assignment);

  member.assignmentId = id;
  member.state = 'authenticating';
  member.auth = 'authenticating';
  member.updatedAt = now;
  stamp(team, now);

  trimHistory(team);
  return assignment;
}

/** Keeps the newest assignments; older CLOSED ones are dropped so a long run is not unbounded memory. */
function trimHistory(team) {
  for (const [id, assignment] of team.assignments) {
    if (team.assignments.size <= ASSIGNMENT_HISTORY_LIMIT) return;
    if (ASSIGNMENT_ACTIVE.includes(assignment.state)) continue;
    team.assignments.delete(id);
  }
}

/**
 * THE SERVER'S SCHEDULING PASS — the only place work is given out.
 *
 * THE GATE GOES FIRST. Every member that still has to authenticate is handed its OWN `auth` assignment before any
 * shared work is considered, so authentication is a task the server assigns (not a step a payload volunteers).
 * One assignment per member, never for a member that already passed/failed/stopped/left, and never a second one
 * while it still holds the first.
 *
 * Then, and only for members whose own gate is recorded, the plan's targets in plan order, members in roster
 * order, one assignment per member at a time. Parallelism exists only where the plan permits it (`exclusive:
 * false` and `seats`), and an exclusive target is never handed to a second member while the first holds it.
 *
 * A TARGET GOES OUT WITH EVERY STEP IT CAN CARRY — a chain inside one target is ONE assignment to ONE member, in
 * dependency order, because that is what the payload grouped them for. What makes a target eligible is the FIRST
 * ready step, never the last one.
 *
 * @returns {Array<object>} the assignments created, in the order they were created
 */
export function schedule(team, { at = null } = {}) {
  refreshBlocked(team, at);
  const created = [];
  const now = iso(at);

  /**
   * A COMPLETED OBJECTIVE IS NOT SCHEDULED AGAIN. It is reached while the member is still inside the assignment
   * that got it there (an optional tail of the same target, or the last required step of a chain), so the work
   * continues in the document — but a NEW assignment after the objective is nothing the plan asked for, and every
   * pass would mint one for a member whose run has already ended (`handled: false`, rolled back, again next tick).
   */
  if (evaluate(team) === 'completed') return created;

  for (const member of team.members.values()) {
    if (member.open !== true) continue;
    if (member.authenticated === true) continue;
    if (['failed', 'stopped', 'removed', 'unavailable'].includes(member.state)) continue;
    if (member.assignmentId !== null) continue;
    created.push(openAuthAssignment(team, member, now));
  }

  const eligible = eligibleTargets(team);
  if (eligible.length === 0) return created;

  const members = idleMembers(team);
  const taken = new Set();

  for (const entry of eligible) {
    if (taken.size >= members.length) break;
    const seats = targetSeats(team, entry.target);
    let used = activeCountOf(team, entry.target);

    while (used < seats) {
      const steps = entry.steps.filter((stepId) => {
        const state = team.steps.get(stepId)?.state;
        if (state === 'pending') return true;
        // AN EXCLUSIVE STEP IS NEVER PART OF A SECOND ASSIGNMENT, whatever the loop is asked for.
        if (planStepOf(team, stepId)?.exclusive !== false) return false;
        return state === 'assigned' || state === 'running';
      });
      if (steps.length === 0) break;
      const member = pickMember(members, taken, steps, team, now);
      if (!member) break;
      taken.add(member.id);
      created.push(openAssignment(team, { target: entry.target, steps, member, at: now }));
      used += 1;
    }
  }

  return created;
}


/** Closes one assignment and gives its unresolved steps back to the shared workflow. */
function closeAssignment(team, assignment, { state, reason = null, at = null, memberState = null } = {}) {
  const now = iso(at);
  if (ASSIGNMENT_ACTIVE.includes(assignment.state) !== true) return assignment;

  assignment.state = state;
  assignment.reason = reason;
  assignment.updatedAt = now;

  for (const stepId of assignment.steps) {
    const step = team.steps.get(stepId);
    if (!step || step.assignmentId !== assignment.id) continue;
    if (step.state === 'success') continue;
    // THE WORK IS NOT DONE: the step returns to the shared workflow so another attempt (this member or
    // another one) can be given it. A `fail` and a `skip` are decided by `applyWorkReport` BEFORE this runs,
    // and are terminal there, so they are not reopened here.
    if (step.state === 'fail' || step.state === 'skip') continue;
    step.state = 'pending';
    step.assignmentId = null;
    step.memberId = null;
    step.updatedAt = now;
  }

  const member = memberOf(team, assignment.memberId);
  if (member && member.assignmentId === assignment.id) {
    member.assignmentId = null;
    member.state = memberState ?? (member.authenticated ? 'available' : 'awaiting_auth');
    member.updatedAt = now;
  }

  stamp(team, now);
  return assignment;
}

/**
 * TAKES BACK AN ASSIGNMENT THAT NEVER REACHED ITS MEMBER.
 *
 * A delivery that failed must leave nothing behind — no held step, no busy member — exactly as a decision
 * that was not delivered is not recorded. The assignment is DROPPED rather than kept as history, because no
 * member ever saw it and its steps were never attempted.
 */
export function rollbackAssignment(team, assignmentId, { reason = 'undelivered', at = null } = {}) {
  const assignment = assignmentOf(team, assignmentId);
  if (!assignment) return null;
  closeAssignment(team, assignment, { state: 'released', reason, at });
  team.assignments.delete(assignment.id);
  return assignment;
}

/**
 * RECONCILES A MEMBER THAT IS NO LONGER AVAILABLE — a stop, a removal, a browser that closed.
 *
 * The assignment is closed FIRST, then the member is marked, so the steps it held are back in the shared
 * workflow before anyone is allowed to be scheduled onto them. Its replacement is a later pass, never a
 * second copy of work that might still be running.
 */
export function releaseFor(team, memberId, { reason = 'unavailable', at = null } = {}) {
  const member = memberOf(team, memberId);
  if (!member) return null;

  let released = null;
  const assignment = activeAssignmentOf(team, memberId);
  if (assignment) {
    released = closeAssignment(team, assignment, {
      state: reason === 'stopped' ? 'stopped' : 'released',
      reason,
      at,
      memberState: reason === 'removed' ? 'removed' : reason === 'stopped' ? 'stopped' : 'unavailable'
    });
  }

  if (reason === 'removed') member.state = 'removed';
  else if (reason === 'stopped') member.state = 'stopped';
  else if (['failed', 'removed', 'stopped'].includes(member.state) !== true) member.state = 'unavailable';
  /**
   * A MEMBER THAT CAN NO LONGER WORK HAS NO LIVE SESSION TO BE AUTHENTICATED IN, so the gate it passed is
   * `expired` — it is not "pending" (it did pass once) and it is never silently still valid.
   */
  if (reason !== 'new_execution' && member.authenticated === true) {
    member.authenticated = false;
    member.auth = 'expired';
  }
  member.reason = member.reason ?? reason;
  member.updatedAt = iso(at);
  return released;
}

/**
 * A REPORT FROM A NEW EXECUTION OF A MEMBER — a restarted browser, a re-injected document.
 *
 * The old run's authentication and assignment are void: they describe a document that no longer exists.
 * The member goes back to the authentication gate, and its steps return to the workflow.
 */
export function beginExecution(team, memberId, { executionId = null, at = null } = {}) {
  const member = memberOf(team, memberId);
  if (!member) return null;
  releaseFor(team, memberId, { reason: 'new_execution', at });
  member.authenticated = false;
  // A NEW EXECUTION IS A NEW LIVE SESSION: the gate this member passed belonged to a document that no longer
  // exists, so it starts over — and a `reset` says why, rather than looking like a member that never tried.
  member.auth = 'reset';
  member.authAt = null;
  member.executionId = typeof executionId === 'string' && executionId ? executionId : member.executionId;
  member.state = 'awaiting_auth';
  member.reason = null;
  member.updatedAt = iso(at);
  return member;
}


// ---- work reports ----------------------------------------------------------

/**
 * APPLIES ONE WORK REPORT TO THE MEMBER'S OPEN ATTEMPT.
 *
 * THE ATTEMPT IS THE SERVER'S FACT, not the payload's claim: the step names which work, the server resolves
 * which assignment the reporter currently holds for it, and every rule below is scoped to that assignment.
 * That is what makes a retry a retry — a NEW assignment, whose `running` is not stale — while a late report
 * inside the SAME attempt still cannot resurrect a decided step.
 *
 * OUT OF ORDER, in one place: a report about a step the attempt already decided is `stale` — recorded by the
 * ledger, applied nowhere. A report about an attempt that is already closed is refused with
 * `assignment_closed`, so the payload learns it is late instead of believing it changed something.
 *
 * @returns {{ok: true, changed: boolean, stale: boolean, assignment: object, step: object}
 *          | {ok: false, error: string, message: string}}
 */
export function applyWorkReport(team, memberId, event, { at = null } = {}) {
  const member = memberOf(team, memberId);
  if (!member) return refusal('not_a_team_member', 'that session is not a member of this main session’s team');
  if (event.step === team.plan.auth) {
    // THE GATE IS ITS OWN ASSIGNMENT, not shared work: a report about it is resolved against the member's AUTH
    // assignment (`applyAuthReport`), so one member's answer can never be applied to another's attempt.
    return refusal('auth_not_ordinary_work', 'the authentication step is reported against its own assignment', {
      step: event.step,
      auth: team.plan.auth
    });
  }
  if (member.authenticated !== true) {
    return refusal('not_authenticated', 'a member must pass its own `auth` step before it can report ordinary work', {
      step: team.plan.auth
    });
  }

  const found = assignmentForStep(team, memberId, event.step);
  if (!found.assignment) {
    return refusal('no_assignment', `the step "${event.step}" is not part of any assignment this member holds`, {
      step: event.step
    });
  }
  if (found.open !== true) {
    return refusal('assignment_closed', `the assignment the step "${event.step}" belonged to is closed`, {
      step: event.step,
      assignmentId: found.assignment.id
    });
  }

  const assignment = found.assignment;
  const step = team.steps.get(event.step);
  const now = iso(at);

  if (STEP_TERMINAL.includes(step.state) === true) {
    // The attempt already decided this step (a second terminal, or a `running` that raced one). The ledger
    // records the arrival; the shared state does not move.
    return { ok: true, changed: false, stale: true, assignment, step };
  }

  if (event.status === 'running') {
    step.state = 'running';
    step.updatedAt = now;
    if (assignment.state === 'assigned') assignment.state = 'working';
    assignment.updatedAt = now;
    if (member.state === 'assigned') member.state = 'working';
    member.updatedAt = now;
    stamp(team, now);
    return { ok: true, changed: true, stale: false, assignment, step };
  }

  if (event.status === 'stopped') {
    // AN INSTRUCTION, NOT AN OUTCOME: the work did not happen and is not a failure. The attempt ends, the
    // step returns to the shared workflow, and the member is free for something else.
    step.state = 'pending';
    step.assignmentId = null;
    step.memberId = null;
    step.updatedAt = now;
    closeAssignment(team, assignment, { state: 'stopped', reason: 'stopped', at: now });
    return { ok: true, changed: true, stale: false, assignment, step };
  }

  if (event.status === 'skip') {
    // DELIBERATELY NOT ATTEMPTED is terminal for the step, and it is never a success or a failure.
    step.state = 'skip';
    step.updatedAt = now;
    closeAssignment(team, assignment, { state: 'released', reason: 'skipped', at: now });
    return { ok: true, changed: true, stale: false, assignment, step };
  }

  if (event.status === 'success') {
    step.state = 'success';
    step.updatedAt = now;

    // A PARALLEL STEP IS DECIDED BY ITS FIRST SUCCESS: every other member still working a copy of it is
    // released as `superseded`, which is the honest record — their attempt ended because the step was done,
    // not because they failed.
    if (planStepOf(team, event.step)?.exclusive === false) {
      for (const other of [...team.assignments.values()]) {
        if (other.id === assignment.id) continue;
        if (ASSIGNMENT_ACTIVE.includes(other.state) !== true) continue;
        if (other.steps.includes(event.step) !== true) continue;
        closeAssignment(team, other, { state: 'released', reason: 'superseded', at: now });
      }
    }

    const remaining = assignment.steps.filter((stepId) => team.steps.get(stepId)?.state !== 'success');
    if (remaining.length === 0) {
      // THE MEMBER TARGET IS DONE — the member is free again. The TEAM is not: `evaluate` decides that, and a
      // member finishing its assignment is one fact among the workflow's.
      closeAssignment(team, assignment, { state: 'completed', reason: 'completed', at: now, memberState: 'completed' });
      const owner = memberOf(team, memberId);
      if (owner) owner.last = 'completed';
    } else {
      assignment.updatedAt = now;
      stamp(team, now);
    }
    return { ok: true, changed: true, stale: false, assignment, step };
  }

  // `fail`: THE ATTEMPT FAILED — and a failure is NOT the end of a step any more.
  //
  // A recoverable failure keeps the step's IDENTITY and its place in the workflow: it goes back to the shared
  // state as `pending`, with no budget to exhaust, and the next scheduling pass hands it to another member
  // (there is no arbitrary retry limit — see `RETRY_BACKOFF_MS` for the pacing that keeps a fast-failing step
  // from hammering the site). A failure that names a HUMAN (`needs: 'user'`) is the only one that stops: it
  // becomes `blocked`, keeps the workflow where it is, and says what the operator has to do.
  step.failures += 1;
  step.attempts = (step.attempts ?? 0) + 1;
  const needs = event.needs === 'user' ? 'user' : 'auto';
  step.lastFailure = { at: now, member: memberId, needs };
  step.updatedAt = now;

  if (needs === 'user') {
    step.state = 'blocked';
    step.needs = 'user';
    step.actionAt = now;
    step.retryAt = null;
    step.assignmentId = null;
    step.memberId = null;
    closeAssignment(team, assignment, { state: 'failed', reason: 'needs_user', at: now });
    return { ok: true, changed: true, stale: false, assignment, step, needs };
  }

  step.state = 'pending';
  step.needs = null;
  step.assignmentId = null;
  step.memberId = null;
  /** WHO JUST FAILED IT — the next pass prefers anybody else, so a retry is a reassignment where one is possible. */
  step.reassignFrom = memberId;
  step.retryAt = retryAtOf(step, now);
  closeAssignment(team, assignment, { state: 'failed', reason: 'failed', at: now });
  return { ok: true, changed: true, stale: false, assignment, step, needs };
}


// ---- what the team has become ----------------------------------------------

/**
 * ONE MEMBER'S REPORT ABOUT ITS OWN `auth` STEP — the gate, resolved against the assignment the server gave it.
 *
 * THE ASSIGNMENT IS THE ATTEMPT: a member that never received one has nothing to report against
 * (`auth_not_assigned`), which is what makes "AUTH executes only when assigned" a rule of the server rather than a
 * promise of the payload. A `success` records the member as authenticated for THIS execution, closes the attempt
 * as completed and makes it available for ordinary work. A `fail` spends the attempt: the plan's own `retries` on
 * the auth step decide whether the member goes back to the gate (and is handed a NEW assignment) or is marked
 * `failed` for good. A `stopped` ends it as a stop — never a failure, never a success. `skip` is refused: the one
 * gate the server enforces on every payload's behalf cannot be skipped.
 *
 * A report that arrives after the member already passed is not an error the payload must handle: it is STALE — the
 * team state the first arrival produced stands, and no second assignment is created.
 *
 * @returns {{ok: true, changed: boolean, stale: boolean, member: object, assignment: object|null}
 *          | {ok: false, error: string, message: string}}
 */
export function applyAuthReport(team, memberId, event, { executionId = null, at = null } = {}) {
  const member = memberOf(team, memberId);
  if (!member) return refusal('not_a_team_member', 'that session is not a member of this main session’s team');
  if (event.step !== team.plan.auth) {
    return refusal('not_the_auth_step', `only the plan’s own \`auth\` step (${team.plan.auth}) belongs here`, {
      step: event.step
    });
  }

  const now = iso(at);
  const claim = typeof executionId === 'string' && executionId ? executionId : member.executionId;

  /**
   * A REPORT FROM AN EXECUTION THIS MEMBER NO LONGER HAS IS NOT ABOUT THIS MEMBER'S GATE.
   *
   * A gateway report is scoped to one LIVE session (`member.executionId`, which the manager refreshes on a new
   * execution). A document that has since been replaced can no longer authenticate for the one that is running —
   * accepting it would mark a browser authenticated that never logged in, which is exactly how a stale page used to
   * unlock work for a document that had already gone.
   */
  if (claim && member.executionId && member.executionId !== claim) {
    return refusal('auth_stale_execution', 'that report belongs to an execution this member no longer has', {
      executionId: claim,
      current: member.executionId,
      step: team.plan.auth
    });
  }

  if (event.status === 'skip') {
    return refusal('auth_not_skippable', 'authentication cannot be skipped: every member must pass its own `auth` step');
  }

  const assignment = authAssignmentOf(team, memberId);
  if (!assignment) {
    // ALREADY PAST THE GATE: a late or repeated answer is stale, and the state it repeats stands.
    if (member.authenticated === true) {
      return { ok: true, changed: false, stale: true, member, assignment: null };
    }
    return refusal(
      'auth_not_assigned',
      'a member reports its `auth` step against the assignment the server gave it; this member holds none',
      { step: team.plan.auth }
    );
  }

  if (event.status === 'running') {
    assignment.state = 'working';
    assignment.updatedAt = now;
    if (member.state !== 'authenticating') member.state = 'authenticating';
    member.updatedAt = now;
    stamp(team, now);
    return { ok: true, changed: true, stale: false, member, assignment };
  }

  if (event.status === 'stopped') {
    closeAssignment(team, assignment, { state: 'stopped', reason: 'auth_stopped', at: now });
    const ended = authenticate(team, memberId, { status: 'stopped', executionId: claim, at: now });
    return { ok: true, changed: ended.ok === true, stale: false, member: memberOf(team, memberId), assignment };
  }

  if (event.status === 'success') {
    const passed = authenticate(team, memberId, { status: 'success', executionId: claim, at: now });
    if (passed.ok !== true) return passed;
    closeAssignment(team, assignment, { state: 'completed', reason: 'authenticated', at: now, memberState: 'available' });
    return { ok: true, changed: true, stale: false, member: memberOf(team, memberId), assignment };
  }

  // `fail`: the attempt failed. A `needs: 'user'` failure (a CAPTCHA, a challenge that only a person can answer) spends
  // the member's gate for good; otherwise the plan's own `retries` on the auth step decide whether the member is handed
  // a NEW attempt at the gate or is marked `failed`. The budget is PER MEMBER: one member's failures never spend
  // another's, which is what a team of several accounts needs.
  const needs = event.needs === 'user' ? 'user' : 'auto';
  const record = team.steps.get(team.plan.auth);
  if (record) record.failures = (record.failures ?? 0) + 1;
  member.authFailures = (member.authFailures ?? 0) + 1;
  const retries = planStepOf(team, team.plan.auth)?.retries ?? 0;
  const again = needs !== 'user' && member.authFailures <= retries;
  closeAssignment(team, assignment, {
    state: 'failed',
    reason: needs === 'user' ? 'auth_needs_user' : 'auth_failed',
    at: now,
    memberState: again ? 'awaiting_auth' : 'failed'
  });

  if (again) {
    member.state = 'awaiting_auth';
    member.auth = 'pending';
    member.reason = 'auth_failed';
    member.updatedAt = now;
    stamp(team, now);
    return { ok: true, changed: true, stale: false, member, assignment, needs };
  }

  const ended = authenticate(team, memberId, { status: 'fail', executionId: claim, at: now });
  if (needs === 'user') member.reason = 'auth_needs_user';
  return { ok: true, changed: ended.ok === true, stale: false, member: memberOf(team, memberId), assignment, needs };
}


// ---- what the team has become ----------------------------------------------

/**
 * MARKS THE STEPS THAT CAN NO LONGER HAPPEN.
 *
 * A step whose dependency permanently failed, skipped or was itself blocked can never be started, so it is
 * `blocked` — not "waiting", and never silently dropped. The loop repeats because one blocked step can block
 * the next; the plan's cycle check makes it terminate.
 */
export function refreshBlocked(team, at = null) {
  const now = iso(at);
  let changed = true;

  while (changed) {
    changed = false;
    for (const step of team.plan.steps) {
      if (step.id === team.plan.auth) continue;
      const record = team.steps.get(step.id);
      if (!record) continue;

      const impossible = step.depends.some((dependency) => STEP_IMPOSSIBLE.includes(team.steps.get(dependency)?.state));

      if (record.state === 'pending' && impossible === true) {
        record.state = 'blocked';
        record.assignmentId = null;
        record.memberId = null;
        record.updatedAt = now;
        changed = true;
        continue;
      }

      /**
       * A BLOCK IS NOT ALWAYS FOREVER. A step that was blocked because a dependency failed is un-blocked the moment
       * no dependency is impossible any more — which happens when the operator resumes the step that needed a
       * person. Without this the workflow could never move again after `action_required` was cleared, and the
       * resume would look like it did nothing.
       */
      if (record.state === 'blocked' && record.needs !== 'user' && impossible !== true) {
        record.state = 'pending';
        record.updatedAt = now;
        changed = true;
      }
    }
  }
}

/**
 * RESUMES ONE STEP A PERSON HAD TO MOVE — the other end of `action_required`.
 *
 * The step keeps its identity, its failures and its history; what is cleared is the block itself. It goes back to
 * `pending`, its dependents un-block on the next `refreshBlocked`, and the next scheduling pass hands it out again.
 * Nothing here decides that the human DID the thing: the operator says so, which is the only honest source.
 *
 * @returns {{ok: true, changed: boolean, step: object} | {ok: false, error: string, message: string}}
 */
export function resumeStep(team, stepId, { at = null } = {}) {
  const id = String(stepId ?? '');
  if (!planStepOf(team, id)) return refusal('unknown_step', `the workflow declares no step "${id}"`);
  if (id === team.plan.auth) {
    return refusal('auth_not_resumable', 'authentication is resumed by the member that must pass it, not by a step');
  }
  const record = team.steps.get(id);
  if (!record) return refusal('unknown_step', `the workflow declares no step "${id}"`);
  if (record.needs !== 'user' && record.state !== 'blocked') {
    return refusal('step_not_waiting', `the step "${id}" is not waiting for anybody: it is ${record.state}`);
  }

  const now = iso(at);
  record.state = 'pending';
  record.needs = null;
  record.actionAt = null;
  record.retryAt = null;
  record.reassignFrom = null;
  record.resumedAt = now;
  record.updatedAt = now;
  refreshBlocked(team, now);
  stamp(team, now);
  return { ok: true, changed: true, step: record };
}

/** Whether every implementing member has authenticated. Unavailable members are not implementing. */
export function isReady(team) {
  const participating = participatingMembers(team);
  return participating.length > 0 && participating.every((member) => member.authenticated === true);
}

/**
 * THE TEAM'S STATE, DERIVED AND ONLY DERIVED.
 *
 * Order is the whole rule. COMPLETED is the only successful end and it is the objective's own words; FAILED
 * and BLOCKED are the two ways the objective became unreachable; RUNNING means work is out; WAITING means the
 * team is alive with nothing to do; AWAITING_AUTH means the gate has not been passed by everyone yet.
 *
 * Nothing here reads "every member is idle", "the queue is empty" or "all children authenticated" as success.
 */
export function evaluate(team) {
  const objective = team.plan.target.requires;
  const stateOf = (stepId) => team.steps.get(stepId)?.state ?? 'pending';

  /**
   * COMPLETION IS THE OBJECTIVE'S OWN WORDS — every required end succeeded. Nothing else can be read as it: not
   * a step, not a member finishing its assignment, not an empty queue, not a team that is merely waiting, and not
   * "all members are idle". An optional tail that is still pending does not hold the team here, and the steps the
   * members are still running (the tail of the same assignment) do not hold it either.
   */
  if (objective.length > 0 && objective.every((stepId) => stateOf(stepId) === 'success')) return 'completed';

  /**
   * FAILED AND BLOCKED ARE READ OVER THE OBJECTIVE'S CLOSURE, not over the objective alone: a prerequisite that
   * permanently failed makes the end unreachable, and calling that "the end is still pending" would report a dead
   * team as a busy one. `fail` is a real failure the plan's retries were spent on; a `skip`/`blocked` prerequisite
   * is work nobody will ever attempt again, which is a block.
   */
  const needed = objectiveClosure(team, objective);

  /**
   * A STEP THAT NEEDS A PERSON IS NOT A FAILURE, and it is not "still running" either: the workflow keeps its
   * place, nothing is retried anywhere, and the team can only say `action_required` until the operator has done
   * what the step asked for. This is checked BEFORE `fail`/`blocked`, because the step that needs the human is the
   * one that explains everything downstream of it.
   */
  if (needed.some((stepId) => team.steps.get(stepId)?.needs === 'user')) return 'action_required';

  if (needed.some((stepId) => stateOf(stepId) === 'fail')) return 'failed';
  if (needed.some((stepId) => ['skip', 'blocked'].includes(stateOf(stepId)))) return 'blocked';

  const live = [...team.assignments.values()].filter((assignment) => ASSIGNMENT_ACTIVE.includes(assignment.state));
  // A GATE IN PROGRESS IS NOT "RUNNING": a team whose only open assignments are AUTH is still AT its gate, and a
  // surface must be able to say so (the member's own `authState` says more still).
  if (live.some((assignment) => assignment.auth !== true)) return 'running';

  const participating = participatingMembers(team);
  // NO MEMBER THAT COULD PASS THE GATE is a team at its gate, not a team that is "waiting": every member is
  // closed or out of the team, and reopening one returns it to authentication.
  if (participating.length === 0) return team.members.size > 0 ? 'awaiting_auth' : 'planned';
  if (participating.some((member) => member.authenticated !== true)) return 'awaiting_auth';
  return 'waiting';
}

/**
 * WHY NOTHING IS HAPPENING — never "because we are done".
 *
 * `assignment`               work is out with members
 * `awaiting_auth_assignment` a member is at its gate and HOLDS NO GATE: the server owes it one. This is the state
 *                            that used to read as a generic "waiting" — a child waiting for an AUTH assignment
 *                            that never arrived looked exactly like a team with nothing to do
 * `member`                   eligible work exists but no authenticated member is free
 * `dependency`               nothing is eligible because steps are waiting on steps
 * `null`                     the objective is terminal, or there is nothing left to wait for
 */
export function waitingReason(team) {
  const state = evaluate(team);
  if (state === 'completed' || state === 'failed' || state === 'blocked' || state === 'action_required') return null;

  const active = [...team.assignments.values()].some((assignment) => ASSIGNMENT_ACTIVE.includes(assignment.state));
  if (active) return 'assignment';

  /** A member the server has not handed its gate to yet is the FIRST thing to say, before anything about work. */
  const gateMissing = [...team.members.values()].some(
    (member) =>
      member.open === true &&
      member.authenticated !== true &&
      member.assignmentId === null &&
      member.state !== 'failed' &&
      member.state !== 'stopped' &&
      member.state !== 'removed' &&
      member.state !== 'unavailable'
  );
  if (gateMissing) return 'awaiting_auth_assignment';

  const eligible = eligibleTargets(team);
  if (eligible.length > 0) return idleMembers(team).length === 0 ? 'member' : null;

  /**
   * A STEP THAT IS ONLY WAITING FOR ITS OWN PAUSE says so: "waiting on a dependency" would be a different fact,
   * and an operator watching a retry needs the one that is true.
   */
  const cooling = team.plan.steps.some((step) => {
    const record = team.steps.get(step.id);
    return step.id !== team.plan.auth && record && record.state === 'pending' && !readyToRetry(record, iso(null));
  });
  if (cooling) return 'retry';

  const pending = team.plan.steps.filter((step) => {
    const record = team.steps.get(step.id);
    return step.id !== team.plan.auth && record && record.state === 'pending';
  });
  return pending.length > 0 ? 'dependency' : null;
}


/**
 * ONE STEP'S PRESENTATION — the word a card may print, DERIVED from the record and never from a message.
 *
 * `Running` and `Retrying` are different facts, and so are `Waiting`, `Reassigned` and `Action required`: a surface
 * that had to decide between them by reading an error string would be inventing the server's state. The tone is the
 * existing vocabulary of the design system (running / warning / danger / success / idle / disabled), and the word is
 * always printed beside it, so colour is never the only signal.
 */
function stepPresentationOf(record, { others = 0, reassignedTo = null } = {}) {
  const state = record?.state ?? 'pending';
  const tried = (record?.failures ?? 0) > 0;
  let key;
  if (state === 'success') key = 'success';
  else if (state === 'running') key = 'running';
  else if (state === 'assigned') key = tried === true ? (record?.reassigned === true ? 'reassigned' : 'retrying') : 'running';
  else if (state === 'pending') key = tried === true ? 'retrying' : 'waiting';
  else if (state === 'blocked') key = record?.needs === 'user' ? 'action' : 'waiting';
  else if (state === 'fail') key = 'failed';
  else key = 'skipped';

  const spec = STEP_PRESENTATIONS[key];
  const hint =
    key === 'retrying'
      ? others > 0
        ? 'Retrying on another session…'
        : 'Retrying…'
      : key === 'reassigned'
        ? 'Reassigning step…'
        : key === 'action'
          ? 'a person is needed before this step can continue'
          : key === 'waiting'
            ? 'waiting for an eligible session'
            : null;

  return { key, label: spec.label, tone: spec.tone, hint, member: reassignedTo ?? record?.lastAssigned?.member ?? null };
}

/** One step as a surface reads it, with the plan's own declaration beside the live state. */
function stepView(team, step) {
  const record = team.steps.get(step.id);
  /**
   * THE AUTHENTICATION ROW IS DERIVED, because that step is not shared work: every member passes its own gate,
   * and what the team can say about it is whether EVERY participating member has. A shared `pending` record
   * that no report will ever move would read like work nobody started.
   */
  if (step.id === team.plan.auth) {
    const members = [...team.members.values()];
    const assignments = members.map((member) => authAssignmentOf(team, member.id)).filter(Boolean);
    const working = assignments.some((assignment) => assignment.state === 'working');
    const failed = members.some((member) => member.reason === 'auth_failed' || member.state === 'failed');
    const stopped = members.some((member) => member.state === 'stopped');
    const state = isReady(team)
      ? 'success'
      : working
        ? 'running'
        : assignments.length > 0
          ? 'assigned'
          : failed
            ? 'fail'
            : stopped
              ? 'skip'
              : 'pending';
    return {
      id: step.id,
      state,
      depends: [],
      // NOT EXCLUSIVE: every member holds its own gate at the same time — that is the whole point of a gate.
      exclusive: false,
      seats: Math.max(1, members.length),
      retries: planStepOf(team, team.plan.auth)?.retries ?? 0,
      failures: record?.failures ?? 0,
      attempts: record?.attempts ?? 0,
      member: null,
      assignment: assignments[0]?.id ?? null,
      assignments: assignments.map((assignment) => ({ id: assignment.id, member: assignment.memberId, state: assignment.state })),
      derived: true,
      needs: null,
      retryAt: null,
      presentation: {
        key: state === 'success' ? 'success' : working ? 'running' : assignments.length > 0 ? 'running' : 'waiting',
        label: state === 'success' ? 'Success' : working || assignments.length > 0 ? 'Running' : 'Waiting',
        tone: state === 'success' ? 'success' : working || assignments.length > 0 ? 'running' : 'idle',
        hint: null,
        member: null
      },
      at: team.updatedAt
    };
  }

  const others = idleMembers(team).length;
  const presentation = stepPresentationOf(record, { others });
  return {
    id: step.id,
    state: record?.state ?? 'pending',
    depends: [...step.depends],
    exclusive: step.exclusive,
    seats: step.seats,
    retries: step.retries,
    failures: record?.failures ?? 0,
    attempts: record?.attempts ?? 0,
    /** WHAT A PERSON (OR THE SERVER) LAST SAW: who failed it, whether it needs a human, and when it may retry. */
    needs: record?.needs ?? null,
    retryAt: record?.retryAt ?? null,
    reassignFrom: record?.reassignFrom ?? null,
    reassigned: record?.reassigned === true,
    lastFailure: record?.lastFailure ? { ...record.lastFailure } : null,
    lastAssigned: record?.lastAssigned ? { ...record.lastAssigned } : null,
    actionAt: record?.actionAt ?? null,
    presentation,
    member: record?.memberId ?? null,
    assignment: record?.assignmentId ?? null,
    at: record?.updatedAt ?? null
  };
}

/** One assignment as a surface reads it — the MEMBER target, never the team's. */
export const assignmentView = (assignment) =>
  assignment
    ? {
        id: assignment.id,
        target: assignment.target,
        steps: [...assignment.steps],
        member: assignment.memberId,
        executionId: assignment.executionId ?? null,
        attempt: assignment.attempt,
        state: assignment.state,
        reason: assignment.reason ?? null,
        at: assignment.updatedAt ?? null
      }
    : null;

/** One member as a surface (or the coordinator) reads it. */
function memberView(team, member) {
  const assignment = assignmentOf(team, member.assignmentId);
  const active = assignment && ASSIGNMENT_ACTIVE.includes(assignment.state) ? assignment : null;
  return {
    id: member.id,
    label: member.label ?? '',
    state: member.state,
    open: member.open === true,
    authenticated: member.authenticated === true,
    /** THE LIFECYCLE WORD — `pending` until this live session passes its gate, `expired`/`reset` when it must again. */
    auth: member.auth ?? (member.authenticated === true ? 'authenticated' : 'pending'),
    executionId: member.executionId ?? null,
    authAt: member.authAt ?? null,
    target: active ? active.target : null,
    assignment: active ? active.id : null,
    /** The member's own AUTH assignment, when it is at its gate (null once it has passed). */
    authAssignment: authAssignmentOf(team, member.id)?.id ?? null,
    last: member.last ?? null,
    reason: member.reason ?? null,
    at: member.updatedAt ?? null
  };
}

/** The authentication ledger: who passed their own gate, who has not, and who failed it. */
function authView(team) {
  // EVERY MEMBER IS LISTED, including one that was removed: a member must never disappear from the accounting
  // just because it left, or a team could look fully authenticated by losing its unauthenticated child.
  const members = [...team.members.values()];
  const authenticated = members.filter((member) => member.authenticated === true).map((member) => member.id);
  const failed = members
    .filter((member) => member.state === 'failed' || member.reason === 'auth_failed')
    .map((member) => member.id);
  const awaiting = members
    .filter(
      (member) =>
        member.open === true &&
        member.authenticated !== true &&
        failed.includes(member.id) !== true &&
        // A MEMBER THAT IS NOT AT ITS GATE IS NOT WAITING AT IT: stopped, unavailable and removed members are
        // listed in `members` (with their own state), never counted as "awaiting authentication".
        ['awaiting_auth', 'authenticating', 'assigned', 'working', 'available', 'completed'].includes(member.state)
    )
    .map((member) => member.id);

  return {
    step: team.plan.auth,
    required: true,
    ok: isReady(team),
    authenticated,
    awaiting,
    failed,
    members: members.map((member) => {
      const assignment = authAssignmentOf(team, member.id);
      /**
       * THE SIX STATES THE MAIN SESSION MUST BE ABLE TO TELL APART (§5): a gate that was never handed out, one that
       * was handed out, one being worked, one that passed, one that failed and one that was stopped. They are
       * DERIVED from the member and its own assignment, never stored twice.
       */
      const authState =
        member.authenticated === true
          ? 'success'
          : assignment
            ? assignment.state === 'working'
              ? 'running'
              : 'assigned'
            : member.state === 'failed'
              ? 'fail'
              : member.state === 'stopped'
                ? 'stopped'
                : 'pending';
      return {
        id: member.id,
        authenticated: member.authenticated === true,
        auth: member.auth ?? (member.authenticated === true ? 'authenticated' : 'pending'),
        state: member.state,
        authState,
        assignment: assignment?.id ?? null,
        executionId: member.executionId ?? null,
        at: member.authAt ?? null
      };
    })
  };
}


/**
 * THE TEAM, AS ONE ANSWER — the whole coordination view a payload may read.
 *
 * It is DERIVED every time it is asked for, from the plan and the live records, so no surface can show a
 * state the records contradict. `target` is the TEAM's objective; every `assignment` carries a MEMBER's.
 */
export function teamView(team, { at = null } = {}) {
  const now = iso(at);
  refreshBlocked(team, now);

  const state = evaluate(team);
  const steps = team.plan.steps.map((step) => stepView(team, step));
  const counted = steps.filter((step) => step.id !== team.plan.auth);
  const countOf = (stepState) => counted.filter((step) => step.state === stepState).length;

  return {
    mainSessionId: team.mainSessionId,
    planId: team.planId,
    coordinator: team.coordinatorId,
    target: { id: team.plan.target.id, requires: [...team.plan.target.requires] },
    state,
    ready: isReady(team),
    complete: state === 'completed',
    failed: state === 'failed',
    blocked: state === 'blocked',
    waiting: waitingReason(team),
    /**
     * THE STEPS THAT ARE NOT SIMPLY RUNNING — the three facts a card needs so it never calls a recoverable failure a
     * terminal one: `actionRequired` (a person must move them, with the step that asked), `retrying` (failed, and a
     * new attempt is being prepared) and `reassigned` (handed to another member).
     */
    actionRequired: steps
      .filter((step) => step.needs === 'user')
      .map((step) => ({ step: step.id, at: step.actionAt ?? null, member: step.lastFailure?.member ?? null })),
    retrying: steps.filter((step) => step.presentation?.key === 'retrying').map((step) => step.id),
    reassigned: steps.filter((step) => step.presentation?.key === 'reassigned').map((step) => step.id),
    auth: authView(team),
    steps,
    assignments: [...team.assignments.values()].map(assignmentView),
    members: [...team.members.values()].map((member) => memberView(team, member)),
    progress: {
      total: counted.length,
      success: countOf('success'),
      failed: countOf('fail'),
      skipped: countOf('skip'),
      blocked: countOf('blocked'),
      running: countOf('running') + countOf('assigned'),
      pending: countOf('pending')
    },
    position: team.position,
    createdAt: team.createdAt,
    at: now
  };
}

/** One member's own authentication, as its answers carry it. */
export function memberAuthView(team, memberId) {
  const member = memberOf(team, memberId);
  if (!member) return null;
  return {
    step: team.plan.auth,
    required: true,
    authenticated: member.authenticated === true,
    state: member.state,
    executionId: member.executionId ?? null,
    at: member.authAt ?? null
  };
}

/** The member's own assignment, as its answers carry it (`null` when it holds none). */
export const memberAssignmentView = (team, memberId) => assignmentView(activeAssignmentOf(team, memberId));

