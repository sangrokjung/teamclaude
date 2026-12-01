// Per-launch recovery attribution (docs/specs/2026-12-01-recovery-handle-attribution.md).
//
// A v2 recovery marker carries a random per-child handle instead of pinning
// the session to one account. The proxy remembers, per handle and per
// account, the HTTP status of the latest upstream attempt. When the launcher's
// recovery asks /teamclaude/rotate to abandon "the account that just failed",
// this ledger is the only source of that answer, and it answers only when the
// answer is unambiguous: exactly one account failed (401/402/403/429) around
// the newest failure, and no attempt in that span ended in a transport error.
// Parallel requests of one child (subagents, background checks) that fail on
// different accounts at about the same time are NOT guessed between.
// A later success on an account clears only that account's failure.
//
// In memory only. 단순화: Map insertion order as LRU, oldest evicted first at
// the cap → upgrade path: a real LRU if handles ever churn far past the cap.

export const RECOVERY_LEDGER_MAX_ENTRIES = 10_000;
export const RECOVERY_LEDGER_TTL_MS = 24 * 60 * 60 * 1000;
// Failures this close to the newest one are treated as overlapping.
export const RECOVERY_FAILURE_OVERLAP_MS = 30_000;
// The newest failure must be at most this old when /rotate asks.
export const RECOVERY_FAILURE_MAX_AGE_MS = 10 * 60 * 1000;
// After a successful v2 rotation, steer new requests away from the failed
// account so the resumed session's first request does not return to it.
export const RECOVERY_ROTATE_AVOID_MS = 60_000;

const ROTATABLE_STATUSES = new Set([401, 402, 403, 429]);
const UNKNOWN_ACCOUNT = '\0unknown';

export class RecoveryLedger {
  constructor({
    maxEntries = RECOVERY_LEDGER_MAX_ENTRIES,
    ttlMs = RECOVERY_LEDGER_TTL_MS,
    overlapMs = RECOVERY_FAILURE_OVERLAP_MS,
    maxAgeMs = RECOVERY_FAILURE_MAX_AGE_MS,
    now = Date.now,
  } = {}) {
    this._entries = new Map();
    this._maxEntries = maxEntries;
    this._ttlMs = ttlMs;
    this._overlapMs = overlapMs;
    this._maxAgeMs = maxAgeMs;
    this._now = now;
  }

  /** Record the outcome of one upstream attempt. `status` 0 = transport error. */
  record(handle, accountUuid, status) {
    if (typeof handle !== 'string' || handle.length === 0) return;
    const outcomes = this._entries.get(handle) || new Map();
    this._entries.delete(handle);
    outcomes.set(
      typeof accountUuid === 'string' && accountUuid.length > 0 ? accountUuid : UNKNOWN_ACCOUNT,
      { status: Number.isInteger(status) ? status : 0, at: this._now() },
    );
    this._entries.set(handle, outcomes);
    while (this._entries.size > this._maxEntries) {
      this._entries.delete(this._entries.keys().next().value);
    }
  }

  /** The one account whose failure ended this child's last attempts, or null. */
  failedAccountUuid(handle) {
    const outcomes = this._entries.get(handle);
    if (!outcomes) return null;
    const now = this._now();
    let newest = -Infinity;
    for (const { at } of outcomes.values()) newest = Math.max(newest, at);
    if (now - newest > this._ttlMs) {
      this._entries.delete(handle);
      return null;
    }
    const failures = [...outcomes].filter(([, o]) => o.status === 0 || ROTATABLE_STATUSES.has(o.status));
    if (failures.length === 0) return null;
    const newestFailure = Math.max(...failures.map(([, o]) => o.at));
    if (now - newestFailure > this._maxAgeMs) return null;
    const overlapping = failures.filter(([, o]) => newestFailure - o.at <= this._overlapMs);
    if (overlapping.length !== 1) return null;
    const [accountUuid, outcome] = overlapping[0];
    if (outcome.status === 0 || accountUuid === UNKNOWN_ACCOUNT) return null;
    return accountUuid;
  }

  forget(handle) {
    this._entries.delete(handle);
  }

  get size() {
    return this._entries.size;
  }
}

/**
 * /teamclaude/rotate for a v2 marker. Returns `{ status, body }`.
 * 409 attribution_unknown when the ledger cannot name one failed account.
 */
export function rotateForHandle(ledger, accountManager, handle) {
  const failedAccountUuid = ledger.failedAccountUuid(handle);
  if (failedAccountUuid === null) {
    return {
      status: 409,
      body: {
        type: 'error',
        error: { type: 'attribution_unknown', message: 'No attributable upstream failure for this launch.' },
      },
    };
  }
  const result = accountManager.rotateActiveAccount(null, true, failedAccountUuid);
  if (!result.rotated) {
    return {
      status: 409,
      body: {
        type: 'error',
        error: { type: 'no_alternative_account', message: 'No alternate account is available.' },
      },
    };
  }
  ledger.forget(handle);
  const failed = accountManager.accounts.find(a => a.accountUuid === failedAccountUuid);
  if (failed) {
    accountManager.noteUpstreamFailure(failed, null, RECOVERY_ROTATE_AVOID_MS, 'Recovery rotation');
  }
  return { status: 200, body: { ...result, handle } };
}
