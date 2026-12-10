/**
 * The local log.
 *
 * TWO RULES, both because this process holds a credential:
 *
 *   1. NOTHING credential-shaped is ever written. The logger refuses keys named like a
 *      secret and never receives a request header or a request body in the first place;
 *      `redact()` is the second line of defence for structured detail.
 *   2. A log line is a FACT (a step name, a state, a count), never a payload, a script,
 *      a hash or a page's own data.
 *
 * The sink is stdout plus, when enabled, `data/logs/ify-local.log`. The file is opened in
 * append mode and never rotated — this is a local operator tool, not a service.
 *
 * The repository's own convention is lowercase, bracket-prefixed lines (`[blsify] ...`);
 * this module keeps that and adds a level so a reader can filter.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { logDir } from './paths.js';

/** Property names whose VALUE must never be written, at any depth. */
export const SECRET_KEYS = Object.freeze([
  'key',
  'accesskey',
  'password',
  'pass',
  'secret',
  'token',
  'authorization',
  'cookie',
  'x-bls-key',
  'x-bls-client',
  'x-bls-prof'
]);

const isSecretKey = (name) => SECRET_KEYS.includes(String(name).toLowerCase());

/** Replaces every secret-looking value with a marker. Cycles are cut, not followed. */
export function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (depth > 4) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => redact(entry, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [name, entry] of Object.entries(value)) {
      out[name] = isSecretKey(name) ? '[redacted]' : redact(entry, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}…`;
  return value;
}

/** Whether the file sink is active. `LOCAL_LOG_FILE=0` turns it off. */
const fileEnabled = () => process.env.LOCAL_LOG_FILE !== '0';

let filePath = null;

function sink() {
  if (!fileEnabled()) return null;
  if (filePath) return filePath;
  try {
    mkdirSync(logDir, { recursive: true });
    filePath = resolve(logDir, 'ify-local.log');
    return filePath;
  } catch {
    // A read-only data directory must not stop the application from logging to stdout.
    return null;
  }
}

/**
 * Builds a logger. `scope` names the module, so a line reads
 * `[ify-local] auth  signed in`.
 */
export function createLogger(scope = 'app', { echo = true, file = true } = {}) {
  const write = (level, step, detail) => {
    const line = `[ify-local] ${scope}  ${step}${detail === undefined ? '' : ` ${JSON.stringify(redact(detail))}`}`;
    if (echo) console.log(level === 'problem' ? line.replace('[ify-local]', '[ify-local][problem]') : line);
    if (file !== false) {
      const target = sink();
      if (target) {
        try {
          appendFileSync(target, `${new Date().toISOString()} ${level} ${scope} ${step}${
            detail === undefined ? '' : ` ${JSON.stringify(redact(detail))}`
          }\n`);
        } catch {
          // Never let logging break a request.
        }
      }
    }
  };

  return {
    scope,
    info: (step, detail) => write('info', step, detail),
    warn: (step, detail) => write('warn', step, detail),
    problem: (step, detail) => write('problem', step, detail),
    error: (step, detail) => write('error', step, detail)
  };
}

/** The application-wide logger. */
export const log = createLogger('app');
