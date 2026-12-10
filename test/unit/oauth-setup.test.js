/**
 * Unit test: THE OAUTH SETUP ORCHESTRATOR — the four stages, resume, no duplicate resources, and secrecy.
 *
 * The console boundary is a FAKE transport; the service's own rules are what is tested: each stage runs
 * once and is persisted, a retry RESUMES from the stage that failed (it never re-creates a project or a
 * client), the client secret is handed to the credential store and appears in NO record or status, and the
 * default (unavailable) transport refuses instead of pretending.
 *
 * Run with: node test/unit/oauth-setup.test.js
 */

import { createOauthSetupService, SETUP_ORDER } from '../../src/gmail/setup.js';
import { createUnavailableTransport, CONSOLE_UNAVAILABLE } from '../../src/gmail/console.js';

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

const quiet = { info() {}, warn() {}, problem() {} };
const memory = () => {
  const map = new Map();
  return { get: (key, fallback = null) => (map.has(key) ? map.get(key) : fallback), set: (key, value) => (map.set(key, value), value) };
};

/** A transport that performs every stage and records which ones it was asked for. */
function setupTransport({ failStage = null } = {}) {
  const calls = [];
  let alreadyFailed = false;
  return {
    available: true,
    reason: null,
    calls,
    async getAudience() {
      return { ok: true, emails: [] };
    },
    async setAudience() {
      return { ok: true, emails: [] };
    },
    async runSetupStage(stage) {
      calls.push(stage);
      if (stage === failStage && !alreadyFailed) {
        alreadyFailed = true;
        return { ok: false, error: 'stage_boom', message: `${stage} could not be completed` };
      }
      if (stage === 'project') return { ok: true, projectId: 'proj-1', projectNumber: '4242' };
      if (stage === 'branding') return { ok: true, applicationName: 'IFY' };
      if (stage === 'client') return { ok: true, clientId: 'cid.apps.googleusercontent.com', clientSecret: 'SECRET-VALUE' };
      return { ok: true, verified: true };
    }
  };
}

// ------------------------------------------------------------------ [1] no console session
section(1, 'with no console session, the setup REFUSES and does nothing');

const offline = createOauthSetupService({ transport: createUnavailableTransport(), storage: memory(), log: quiet });
const refused = await offline.configure();
check(refused.ok === false && refused.error === CONSOLE_UNAVAILABLE, 'configure is refused with console_unavailable', JSON.stringify(refused.error));
check(offline.status().available === false, 'and the status says it is not available');
check(Boolean(offline.status().reason), 'with an actionable reason');

// ------------------------------------------------------------------ [2] a full, honest run
section(2, 'the four stages run in order, the secret reaches ONLY the credential store');

const saved = [];
const transport = setupTransport();
const setup = createOauthSetupService({
  transport,
  saveCredentials: (input) => {
    saved.push(input);
    return { ok: true };
  },
  storage: memory(),
  log: quiet
});

const run = await setup.configure();
check(run.ok === true && run.state === 'completed', 'the run completes', JSON.stringify(run.state));
check(transport.calls.join(',') === SETUP_ORDER.join(','), 'every stage ran, in order', transport.calls.join(','));
check(saved.length === 1, 'the credentials were saved exactly once');
check(saved[0].clientId === 'cid.apps.googleusercontent.com' && saved[0].clientSecret === 'SECRET-VALUE', 'with the id and the secret');

const afterRun = setup.status();
check(afterRun.stages.every((stage) => stage.status === 'done'), 'every stage reports done');
check(afterRun.project.id === 'proj-1' && afterRun.project.number === '4242', 'the non-secret project facts are kept');
check(!JSON.stringify(afterRun).includes('SECRET-VALUE'), 'and the secret is NOWHERE in the status');

// ------------------------------------------------------------------ [3] resume, no duplicates
section(3, 'a failure is RESUMED from its stage — no duplicate project or client');

const resumeTransport = setupTransport({ failStage: 'client' });
const resume = createOauthSetupService({ transport: resumeTransport, saveCredentials: () => ({ ok: true }), storage: memory(), log: quiet });

const firstTry = await resume.configure();
check(firstTry.ok === false && firstTry.state === 'failed', 'the first attempt fails at the client stage', JSON.stringify(firstTry.state));
check(resume.status().error?.stage === 'client', 'and names the stage that failed');

const secondTry = await resume.configure();
check(secondTry.ok === true && secondTry.state === 'completed', 'the second attempt completes', JSON.stringify(secondTry.state));
check(resumeTransport.calls.filter((stage) => stage === 'project').length === 1, 'the project was created ONCE across both runs');
check(resumeTransport.calls.filter((stage) => stage === 'branding').length === 1, 'so was the branding');
check(resumeTransport.calls.filter((stage) => stage === 'client').length === 2, 'only the failed stage was retried');

// ------------------------------------------------------------------ [4] persisted + reset
section(4, 'the progress is persisted, and reset clears it');

const shared = memory();
const persisted = createOauthSetupService({ transport: setupTransport(), saveCredentials: () => ({ ok: true }), storage: shared, log: quiet });
await persisted.configure();
const reopened = createOauthSetupService({ transport: setupTransport(), saveCredentials: () => ({ ok: true }), storage: shared, log: quiet });
check(reopened.status().state === 'completed', 'a fresh service sees the persisted progress');
check(reopened.status().stages.every((stage) => stage.status === 'done'), 'including every completed stage');
reopened.reset();
check(reopened.status().state === 'not_configured', 'reset returns it to not_configured');

// ------------------------------------------------------------------ [5] a credential save that fails
section(5, 'a failed credential write stops the run and is reported');

const failing = createOauthSetupService({
  transport: setupTransport(),
  saveCredentials: () => ({ ok: false, error: 'seal_failed', message: 'the secret could not be sealed' }),
  storage: memory(),
  log: quiet
});
const badSave = await failing.configure();
check(badSave.ok === false && badSave.error === 'seal_failed', 'the run fails on the credential write', JSON.stringify(badSave.error));
check(failing.status().error?.stage === 'client', 'and reports the client stage');

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;

