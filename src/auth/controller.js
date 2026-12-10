/**
 * The authentication controller — the owner of the auth flow.
 *
 * This module wires the pure boundaries together and is the only place that performs the
 * authentication REQUESTS:
 *
 *   ../main-server.js       transport (the single fetch boundary)
 *   ./server-response.js    what a response IS (the verified contract)
 *   ./auth-state.js         what an outcome MEANS (the state machine)
 *   ./account-store.js      where the account record and the key persist
 *   ./identity.js           the Windows device identifier (`X-BLS-CLIENT`), read on demand
 *
 * It holds no essential state: every answer is reconstructed from storage plus the in-memory
 * key. The transients it keeps (the in-flight check, the `busy` marker, the epoch) exist only
 * to keep operations single-flight and to make a sign-out final.
 *
 * SIGN-IN SEQUENCE (the verified server contract)
 *   1. the DEVICE identifier is read from this Windows installation — nothing is generated or
 *      persisted, and a failure stops here: no request is made;
 *   2. `POST /api/client/register` with `X-BLS-CLIENT` + `X-BLS-KEY`;
 *   3. ONLY a confirmed contract response stores the key (memory, and SEALED for the next launch) and
 *      the account record (SQLite). A rejection stores nothing and deletes anything saved before.
 */

import { applyEvent, createSnapshot, withActions } from './auth-state.js';
import { classify } from './server-response.js';
import {
  clearAccessKey,
  clearAccount,
  credentials,
  hasSavedKey,
  readAccessKey,
  readAccount,
  readCredentialProblem,
  savedKeyAt,
  writeAccessKey,
  writeAccount
} from './account-store.js';
import { clientId as computeClientId, peekDeviceClientId, DEVICE_ID_ERRORS } from './identity.js';

/** A handler input error, carried as a refusal with a stable code. */
export class AuthInputError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AuthInputError';
    this.code = code;
  }
}

/**
 * Builds the auth controller.
 *
 * @param {object} options
 * @param {object} options.api - the main-server boundary.
 * @param {() => Promise<string>} [options.clientId] - resolves the composed client identity.
 * @param {(snapshot: object) => void} [options.onSettled] - notified after every settled
 *   snapshot (the wiring uses it to start/stop the update stream).
 */
export function createAuthController({ api, clientId = computeClientId, onSettled = null } = {}) {
  if (!api || typeof api.register !== 'function') throw new Error('the auth controller needs the server API');

  /** The in-flight server check, shared so checks are single-flight. */
  let inFlightCheck = null;
  /** 'register' | 'refresh' | null — a transient progress marker. */
  let busy = null;
  /**
   * The CURRENT account epoch. Sign-out bumps it, and any operation that started before the
   * bump must not write afterwards: an answer that arrives after the operator signed out
   * describes an account that no longer exists, and writing it would resurrect authenticated
   * state.
   */
  let epoch = 0;

  const notify = (snapshot) => {
    if (typeof onSettled !== 'function') return;
    try {
      onSettled(snapshot);
    } catch {
      // A listener must never break the auth flow.
    }
  };

  /** Persists a settled snapshot and returns its API shape. */
  const settle = (snapshot) => {
    writeAccount(snapshot);
    const shaped = withActions(snapshot);
    notify(shaped);
    return shaped;
  };

  /** Runs one whoami check against the stored credential and classifies it. */
  const checkStored = async () => classify(await api.whoami(), 'whoami');

  return {
    /** The transient progress marker ('register' | 'refresh' | null). */
    get busy() {
      return busy;
    },

    /** Whether a credential is held (no network call). */
    hasCredentials: () => Boolean(readAccessKey()),

    /**
     * The SAVED credential, as a surface may report it: whether one exists, when it was written, and
     * whether it could be opened. Never the key itself, and never a reason to skip server validation.
     */
    savedKey: () => ({ saved: hasSavedKey(), at: savedKeyAt(), problem: readCredentialProblem() }),

    /** The credential triple for the server boundary, or null. */
    credentials,

    /**
     * The CURRENT authorization snapshot, read synchronously from the same account record and
     * sealed key the rest of the auth flow uses.
     *
     * It is deliberately not `status()`: `status()` overlays transient UI progress (`checking`),
     * while the boundary gate needs the last confirmed account facts without a network call.
     * `hasKey` is a boolean, never the key.
     */
    authorization() {
      // `busy === 'register'` is UI progress, NOT an authorization verdict. During the tiny
      // interval between a successful register and its `finally`, the account row and key are
      // already the settled ones; reporting `signing_in`/`hasKey:false` here made the first
      // update frame after login look unauthorized and stopped the payload stream.
      return { ...readAccount(), hasKey: Boolean(readAccessKey()) };
    },

    /**
     * A LOCAL AUTHORIZATION REVOCATION, driven by an explicit main-server refusal or an expired
     * key. It clears the credential (never the account verdict), moves the account to
     * `invalid_key`, and notifies exactly like any other settle. The key is never returned.
     */
    revoke({ code = 'authorization_revoked', message = 'the main server refused this access key', key = null } = {}) {
      // A LATE REFUSAL FROM AN OLD REQUEST MUST NOT KILL A NEWER SESSION. The main-server
      // boundary passes the credential it used; if the held key has changed (sign-out/sign-in),
      // the refusal describes a request whose epoch is over. The key is compared in memory only.
      if (typeof key === 'string' && key) {
        const current = readAccessKey();
        if (!current || current !== key) return { ok: false, ignored: true, reason: 'stale_credential' };
      }

      epoch += 1;
      clearAccessKey();

      const current = readAccount();
      if (current.state === 'signed_out') return withActions(current);

      return settle(
        createSnapshot({
          ...current,
          state: 'invalid_key',
          connection: 'connected',
          lastError: {
            code: typeof code === 'string' && code ? code : 'authorization_revoked',
            message: typeof message === 'string' && message ? message : 'authorization is no longer valid'
          }
        })
      );
    },

    /**
     * START / reconnect. Without a held key there is no account to reconnect: partial
     * bookkeeping is cleared so "no account" always means one thing.
     */
    async startup() {
      const account = readAccount();
      const key = readAccessKey();
      const started = epoch;
      if (started !== epoch) return withActions(readAccount());

      if (!key) {
        if (account.state !== 'signed_out' || account.profileId) clearAccount();
        return withActions(createSnapshot({ state: 'signed_out', connection: 'unknown' }));
      }

      if (!account.profileId) {
        clearAccount();
        return withActions(createSnapshot({ state: 'signed_out', connection: 'unknown' }));
      }

      return this.refresh();
    },

    /**
     * Register/reconnect: `{ key, clientId? }` -> snapshot. Success is reported ONLY after a
     * confirmed response; a rejection shows its safe reason; a missing response retains the
     * pre-submit state with `disconnected`.
     */
    async register({ key, clientId: submitted = null } = {}) {
      const cleanKey = typeof key === 'string' ? key.trim() : '';
      if (!cleanKey) throw new AuthInputError('invalid_payload', 'register needs an access key');

      // The epoch is captured BEFORE the identity is resolved: resolving it awaits, and a sign-out
      // during that wait must win over a submission that had not even started yet.
      const started = epoch;

      let cleanClientId = typeof submitted === 'string' ? submitted.trim() : '';
      if (!cleanClientId) {
        try {
          cleanClientId = await clientId();
        } catch (error) {
          throw new AuthInputError(
            error?.code ?? DEVICE_ID_ERRORS.unavailable,
            error?.message ?? 'this device could not be identified'
          );
        }
      }

      // Signed out while the identity was being resolved: nothing is submitted.
      if (started !== epoch) return withActions(readAccount());

      const from = readAccount();
      const submitting = applyEvent(from, { type: 'submit' });
      if (!submitting.ok) {
        // A duplicate or out-of-order submission: the state is kept unchanged.
        return withActions(from);
      }

      busy = 'register';
      try {
        const transport = await api.register({ clientId: cleanClientId, key: cleanKey });
        // Signed out while this submission was in flight: its answer is about an account that
        // no longer exists. NOTHING is written — not the key, not the record.
        if (started !== epoch) return withActions(readAccount());

        const result = classify(transport, 'register');

        if (result.kind === 'accepted' || result.kind === 'malformed') {
          // A 2xx the server DID answer but the client could not confirm keeps the submitted
          // credential (it must not be silently discarded) and becomes `account_error`.
          writeAccessKey(cleanKey);
        }

        const event =
          result.kind === 'accepted'
            ? {
                type: 'registerResult',
                from: from.state,
                result: { ...result, data: { ...result.data, clientId: cleanClientId } }
              }
            : { type: 'registerResult', from: from.state, result };

        const settled = applyEvent(submitting.snapshot, event);
        if (!settled.ok) {
          return settle(
            createSnapshot({
              ...from,
              connection: 'disconnected',
              lastError: { code: settled.error, message: settled.message }
            })
          );
        }

        const shaped = settle(
          createSnapshot({
            ...settled.snapshot,
            // The freshly computed identity is the one that was submitted.
            clientId: settled.snapshot.clientId ?? cleanClientId
          })
        );

        // A REFUSED credential is never kept: the main server rejected this key, so it must not be
        // saved for the next launch and must not stay in memory. The account record keeps the verdict.
        if (result.kind === 'rejected') clearAccessKey();
        return shaped;
      } finally {
        busy = null;
      }
    },
    /**
     * Read the current account state — no network, no identity computation. Overlays transient
     * progress so a concurrent surface sees it.
     *
     * `clientId` is the device identifier this process has already resolved, never a stored copy:
     * before the first sign-in there is nothing to show, and that is reported as `null` rather than
     * pretending otherwise. The value a sign-in would send is the one `register()` resolves.
     */
    async status() {
      const account = readAccount();
      const clientId = peekDeviceClientId();

      if (busy === 'register') {
        return withActions(createSnapshot({ ...account, clientId, state: 'signing_in', connection: 'checking' }));
      }
      return withActions(
        createSnapshot({ ...account, clientId, connection: inFlightCheck ? 'checking' : account.connection })
      );
    },

    /**
     * Refresh/reconnect: re-runs the stored-credential check (single-flight). Never registers;
     * never recomputes identity.
     */
    async refresh() {
      if (inFlightCheck) return inFlightCheck;

      const run = (async () => {
        busy = 'refresh';
        const started = epoch;
        try {
          const account = readAccount();
          const key = readAccessKey();

          if (!key) {
            if (account.state !== 'signed_out' || account.profileId) clearAccount();
            return withActions(createSnapshot({ state: 'signed_out', connection: 'unknown' }));
          }

          if (!account.profileId) {
            // Nothing confirmed to check. If a submission once looked valid but could not be
            // confirmed, that state is kept and marked disconnected.
            if (account.state === 'account_error') {
              return settle(
                createSnapshot({
                  ...account,
                  connection: 'disconnected',
                  lastError: {
                    code: 'confirm_unavailable',
                    message: 'no confirmed profile to check — sign out and sign in again'
                  }
                })
              );
            }
            clearAccount();
            return withActions(createSnapshot({ state: 'signed_out', connection: 'unknown' }));
          }

          // THE DEVICE COMES FIRST. An unidentified machine is not allowed to authenticate at all:
          // no whoami is attempted, so no server verdict can be invented from a local failure. The
          // account record is kept — this is a blocked check, not a rejection — and the reason is
          // reported with its own code so a retry is obvious.
          try {
            await clientId();
          } catch (error) {
            if (started !== epoch) return withActions(readAccount());
            return settle(
              createSnapshot({
                ...account,
                connection: 'unavailable',
                lastError: {
                  code: typeof error?.code === 'string' ? error.code : DEVICE_ID_ERRORS.unavailable,
                  message: error?.message ?? 'this device could not be identified'
                }
              })
            );
          }

          const result = await checkStored();
          // Signed out while this check was in flight: its answer describes an account that no
          // longer exists, so it is NOT settled — the cleared state is reported.
          if (started !== epoch) return withActions(readAccount());

          const settled = applyEvent(account, { type: 'refreshResult', result });
          const shaped = settle(settled.snapshot);

          // A DEFINITIVE rejection — expired, revoked, unusable, wrong device — clears the SAVED key so
          // the next launch asks for one instead of retrying a credential the server has refused. The
          // account record stays, so the screen can still explain what happened.
          if (result.kind === 'rejected') clearAccessKey();
          return shaped;
        } catch (error) {
          if (started !== epoch) return withActions(readAccount());
          // A local failure is `unavailable`, never an account verdict.
          return settle(
            createSnapshot({
              ...readAccount(),
              connection: 'unavailable',
              lastError: { code: 'unavailable', message: error?.message ?? 'the check could not run' }
            })
          );
        } finally {
          busy = null;
        }
      })();

      inFlightCheck = run.finally(() => {
        inFlightCheck = null;
      });
      return inFlightCheck;
    },

    /**
     * Sign out: invalidates every operation already in flight, then clears the held key and the
     * account record immediately. Idempotent. The epoch bump comes FIRST, so a registration or
     * check that returns after this point is discarded instead of being settled.
     */
    async signOut() {
      epoch += 1;
      clearAccount();
      const settled = applyEvent(createSnapshot({}), { type: 'signOut' });
      const shaped = withActions(settled.snapshot);
      notify(shaped);
      return shaped;
    }
  };
}
