/* eslint-disable */
/**
 * THE CHILD'S PAYLOAD SCRIPT — the bytes `team-live.test.js` delivers as the package's `MAIN` script.
 *
 * It is a PAYLOAD, not test code: it runs in the page's main world, speaks the Organizer protocol through
 * `window.IFY` only, and knows nothing about the suite that delivered it. It is read as TEXT and hashed, so
 * the signature the pipeline verifies covers exactly these bytes.
 */
(async () => {
  const log = [];
  const say = (line) => {
    log.push(String(line));
  };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const ify = window.IFY;
  const ctx = ify.context();
  const emit = (lan, action, data) => ify.events.emit('actions', { lan, action, data });
  /**
   * A REFUSAL ARRIVES AS A REJECTION on this host (`IFY.events.emit` throws a failure carrying `code`), which
   * is what the delivered payload's `Organizer` expects (`try/catch` → `refusedAnswer`). A probe script must
   * do the same, or one refused call would kill the page's loop.
   */
  const safe = async (lan, action, data) => {
    try {
      return await emit(lan, action, data);
    } catch (error) {
      return {
        ok: false,
        code: (error && (error.code || error.name)) || 'refused',
        message: String((error && error.message) || error)
      };
    }
  };
  /**
   * A NON-ACTION event (`progress`) is emitted by its own type — `IFY.events.emit('progress', data)` — never
   * through the `actions` class, which serves `proxy`, `ui` and `organizer` only.
   */
  const safeType = async (type, data) => {
    try {
      return await ify.events.emit(type, data);
    } catch (error) {
      return {
        ok: false,
        code: (error && (error.code || error.name)) || 'refused',
        message: String((error && error.message) || error)
      };
    }
  };
  const report = (step, status, target, id) =>
    safe('organizer', 'report', {
      id: id || 'R-' + ctx.sessionId + '-' + step + '-' + status + '-' + Date.now(),
      from: ctx.sessionId,
      step,
      status,
      target
    });
  const progress = (step, status, current, total, extra) =>
    safeType('progress', Object.assign({ status, message: step, current, total }, extra || {}));
  const team = async () => {
    const answer = await safe('organizer', 'team', {});
    return answer && answer.ok ? answer : null;
  };

  const plan = {
    id: 'PLAN-LIVE',
    auth: 'auth',
    steps: [{ id: 'auth' }, { id: 'profile' }, { id: 'slots', retries: 1 }, { id: 'book', depends: ['profile', 'slots'] }],
    targets: [
      { id: 'fill_profile', steps: ['profile'] },
      { id: 'find_slots', steps: ['slots'] },
      { id: 'book_it', steps: ['book'] }
    ],
    target: { id: 'booked', requires: ['book'] }
  };

  /**
   * A CHAINED, BRANCHING WORKFLOW — the shape the real payload declares, with two independent branches that must be
   * worked AT THE SAME TIME by different members, and a join that needs both. No `requires`: the server derives the
   * objective from the dependencies (`book`), which is what the suite checks.
   *
   *   auth → apply[app → guard] → slots ─┐
   *                            → mail  ─┴→ book → photo?
   */
  const branchPlan = {
    id: 'PLAN-BRANCH',
    auth: 'auth',
    steps: [
      { id: 'auth' },
      { id: 'app' },
      { id: 'guard', depends: ['app'] },
      { id: 'slots', depends: ['guard'] },
      { id: 'mail', depends: ['guard'] },
      { id: 'book', depends: ['slots', 'mail'] },
      { id: 'photo', depends: ['book'], optional: true }
    ],
    targets: [
      { id: 'apply', steps: ['app', 'guard'] },
      { id: 'find_slots', steps: ['slots'] },
      { id: 'read_mail', steps: ['mail'] },
      { id: 'book_it', steps: ['book', 'photo'] }
    ],
    target: { id: 'booked' }
  };
  /** WHICH workflow this document declares — chosen by the button the suite presses, never by the page. */
  let activePlan = plan;

  const state = {
    auth: 'unknown',
    assignments: [],
    team: null,
    failedSlots: false,
    lastSuccess: null,
    started: false,
    /** What the server said this document is, and why nothing is running (§15/§19). */
    role: null,
    planDeclared: null,
    waiting: null,
    coordinator: null,
    /** The AUTH assignments the last team read listed — one per member, distinct, for the suite to compare. */
    gates: [],
    /** The objective the SERVER derived for this workflow (`team.target.requires`) — never one the page wrote. */
    requires: []
  };
  let declaring = null;
  /** Resolves when this page's declaration came back — a probe waits for it instead of racing it. */
  let declaredResolve = null;
  const declared = new Promise((resolve) => {
    declaredResolve = resolve;
  });

  async function declare() {
    const answer = await safe('organizer', 'plan', { plan: activePlan });
    const code = (answer && (answer.code ?? answer.error)) || null;
    declaring = {
      ok: Boolean(answer && answer.ok),
      code,
      planId: (answer && answer.planId) || null,
      coordinator: (answer && answer.coordinator) || null
    };
    if (answer && answer.team && answer.team.state) state.team = answer.team.state;
    say(
      'plan ' +
        JSON.stringify({
          ok: declaring.ok,
          code,
          planId: (answer && answer.planId) || null,
          coordinator: (answer && answer.coordinator) || null,
          team: (answer && answer.team && answer.team.state) || null
        })
    );
    return answer;
  }

  async function gate() {
    await report('auth', 'running', 'success');
    const answer = await report('auth', 'success', 'success');
    /**
     * THE SERVER'S OWN RECORD, not the fact that the call was answered: a report about authentication is only a
     * success when the server says the MEMBER is authenticated (`auth.authenticated`). A gate reported before the
     * main session has a plan — or against no assignment — is refused, and this page must see that.
     */
    state.auth =
      answer && answer.auth && answer.auth.authenticated === true ? 'success' : 'fail';
    say(
      'gate ' +
        JSON.stringify({ ok: Boolean(answer && answer.ok), code: (answer && (answer.code ?? answer.error)) || null, state: state.auth })
    );
  }

  /** ONE assignment: exactly its steps, in order, each reported and then covered by progress. */
  async function work(assignment) {
    const named = Array.isArray(assignment.steps) ? assignment.steps.slice() : [];
    /**
     * THE GATE IS AN ASSIGNMENT TOO (§17): when the server hands this member its `auth` step, that IS the work, and
     * the report goes against the assignment this member holds — exactly as for any other. It is deliberately not
     * recorded among the ordinary targets, so "no ordinary work before the gate" stays observable.
     */
    if (named.length === 1 && String(named[0]) === 'auth') {
      await gate();
      return;
    }
    state.assignments.push({
      id: assignment.assignmentId,
      target: assignment.target,
      steps: assignment.steps.slice(),
      auth: state.auth
    });
    say('assign ' + JSON.stringify({ target: assignment.target, steps: assignment.steps, auth: state.auth }));
    let index = 0;
    for (const step of assignment.steps) {
      index += 1;
      if (step === 'auth') continue;
      // ONE DESIGNED FAILURE, so the retry path is exercised for real: the first member to reach `slots`
      // fails it once. The plan allows one retry, the server re-schedules it, and the step stays ONE unit.
      if (step === 'slots' && state.failedSlots !== true && window.__failSlots === true) {
        state.failedSlots = true;
        await report(step, 'running', 'success');
        await progress(step, 'fail', index, assignment.steps.length, { audio: 'error' });
        const failed = await report(step, 'fail', 'success');
        say('slots-fail ' + JSON.stringify({ ok: Boolean(failed && failed.ok), code: (failed && failed.code) || null }));
        return;
      }
      await report(step, 'running', 'success');
      say('progress-send ' + step);
      const answerProgress = await progress(step, 'success', index, assignment.steps.length, { audio: 'success' });
      say('progress-done ' + step + ' ' + JSON.stringify({ ok: Boolean(answerProgress && answerProgress.ok), code: (answerProgress && (answerProgress.code ?? answerProgress.error)) || null, message: (answerProgress && answerProgress.message) || null }));
      const ok = await report(step, 'success', 'success');
      if (ok && ok.ok) state.lastSuccess = { step, id: 'R-' + ctx.sessionId + '-' + step + '-success-last' };
      say('step ' + JSON.stringify({ step, ok: Boolean(ok && ok.ok), code: (ok && (ok.code ?? ok.error)) || null }));
      if (!ok || ok.ok !== true) return;
    }
  }

  async function loop() {
    for (let round = 0; round < 400; round += 1) {
      const view = await team();
      if (view) {
        state.team = view.team ? view.team.state : null;
        if (typeof view.role === 'string') state.role = view.role;
        if (typeof view.planDeclared === 'boolean') state.planDeclared = view.planDeclared;
        if (typeof view.waiting === 'string') state.waiting = view.waiting;
        if (typeof view.coordinator === 'string') state.coordinator = view.coordinator;
        if (view.team && Array.isArray(view.team.assignments)) {
          state.gates = view.team.assignments.filter((one) => one.target === 'auth').map((one) => one.id);
        }
        if (view.team && view.team.target && Array.isArray(view.team.target.requires)) {
          state.requires = view.team.target.requires.slice();
        }
      }
      const terminal =
        view && view.team && (view.team.state === 'completed' || view.team.state === 'stopped' || view.team.state === 'failed');
      if (terminal) {
        say('terminal ' + view.team.state);
        return;
      }
      const assignment = view && view.assignment ? view.assignment : null;
      if (assignment) await work(assignment);
      else await sleep(120);
    }
    say('loop-timeout');
  }

  // THE PROBE: what this page saw, in the product's own channel (a registered button's answer).
  ify.events.on('actions', async (envelope) => {
    if (!envelope || envelope.lan !== 'ui' || envelope.action !== 'trigger') return { ok: true };
    const id = envelope.data && envelope.data.id;
    if (id === 'probe') {
      // A probe NEVER waits: waiting inside a handler would block a server push this same page must answer.
      // It says whether the declaration has come back yet; the suite polls until it has.
      return {
        ok: true,
        ready: declaring !== null,
        probe: {
          sessionId: ctx.sessionId,
          executionId: ctx.executionId,
          plan: declaring,
          auth: state.auth,
          started: state.started,
          assignments: state.assignments,
          team: state.team,
          role: state.role,
          planDeclared: state.planDeclared,
          waiting: state.waiting,
          coordinator: state.coordinator,
          gates: state.gates,
          requires: state.requires,
          log: log.slice(-60)
        }
      };
    }
    if (id === 'plan') {
      if (declaring === null) await declare();
      declaredResolve();
      return { ok: true, plan: declaring };
    }
    /** THE SECOND WORKFLOW: chained targets and two independent branches, declared by whichever member presses it. */
    if (id === 'plan-branch') {
      activePlan = branchPlan;
      if (declaring === null) await declare();
      declaredResolve();
      return { ok: true, plan: declaring };
    }
    /**
     * THE GATE. Authentication is a fact of THIS member: the suite presses it on each child separately, and
     * inside a child it is one awaited step — so "no work before my own gate" is observable, not inferred.
     */
    if (id === 'gate' || id === 'gate-fail') {
      if (state.started !== true) {
        state.started = true;
        window.__failSlots = id === 'gate-fail';
        await gate();
        loop();
      }
      return { ok: true, auth: state.auth };
    }
    if (id === 'duplicate') {
      if (!state.lastSuccess) return { ok: false, code: 'nothing_to_duplicate' };
      const again = await report(state.lastSuccess.step, 'success', 'success', state.lastSuccess.id);
      return { ok: true, answer: { duplicate: Boolean(again && again.duplicate), code: (again && again.code) || null } };
    }
    if (id === 'out-of-order') {
      const back = await report('profile', 'running', 'success');
      return { ok: true, answer: { ok: Boolean(back && back.ok), code: (back && back.code) || null } };
    }
    return { ok: true };
  });
  await emit('ui', 'render', { id: 'probe', label: 'probe', disappear: 'off' });
  await emit('ui', 'render', { id: 'plan', label: 'plan', disappear: 'off' });
  await emit('ui', 'render', { id: 'plan-branch', label: 'plan-branch', disappear: 'off' });
  await emit('ui', 'render', { id: 'gate', label: 'gate', disappear: 'off' });
  await emit('ui', 'render', { id: 'gate-fail', label: 'gate-fail', disappear: 'off' });
  await emit('ui', 'render', { id: 'duplicate', label: 'duplicate', disappear: 'off' });
  await emit('ui', 'render', { id: 'out-of-order', label: 'out-of-order', disappear: 'off' });

  window.__teamReady = true;
})().catch((error) => {
  window.__teamError = String((error && error.message) || error);
});
