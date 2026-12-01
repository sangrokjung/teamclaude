// Per-child recovery attribution (docs/specs/2026-12-01-recovery-handle-attribution.md).
//
// A v2 recovery marker carries a random per-child handle instead of pinning
// the session to one account. The proxy keeps, per handle, the recent upstream
// FAILURES (account + status, or a transport error) and answers /rotate only
// when that answer is unambiguous: every failure within 30s of the newest one
// is on the SAME account and is a status failure (401/402/403/429). Successes
// are never evidence: a request already in flight on the failed account may
// still succeed afterwards, and that must not shift the blame to another
// account. Parallel failures on different accounts are never guessed between.
// A successful rotation tombstones the handle, so late responses of the
// stopping child cannot revive it.
//
// In memory only. 단순화: Map insertion order as LRU, oldest evicted first at
// the cap → upgrade path: a real LRU if handles ever churn far past the cap.

export const RECOVERY_LEDGER_MAX_ENTRIES = 10_000;
export const RECOVERY_LEDGER_MAX_FAILURES = 16;
// Failures this close to the newest one are treated as overlapping.
export const RECOVERY_FAILURE_OVERLAP_MS = 30_000;
// The newest failure must be at most this old when /rotate asks; also the
// lifetime of a rotated handle's tombstone.
export const RECOVERY_FAILURE_MAX_AGE_MS = 10 * 60 * 1000;

const ROTATABLE_STATUSES = new Set([401, 402, 403, 429]);

export class RecoveryLedger {
  constructor({
    maxEntries = RECOVERY_LEDGER_MAX_ENTRIES,
    maxFailures = RECOVERY_LEDGER_MAX_FAILURES,
    overlapMs = RECOVERY_FAILURE_OVERLAP_MS,
    maxAgeMs = RECOVERY_FAILURE_MAX_AGE_MS,
    now = Date.now,
  } = {}) {
    // handle → { events: [{ accountUuid, status, at }], droppedAt }
    // droppedAt: time of the newest failure dropped at the per-handle cap.
    this._failures = new Map();
    this._consumed = new Map();      // handle → tombstone time
    this._maxEntries = maxEntries;
    this._maxFailures = maxFailures;
    this._overlapMs = overlapMs;
    this._maxAgeMs = maxAgeMs;
    this._now = now;
  }

  /**
   * Record the outcome of one upstream attempt. `status` 0 = transport error.
   * Only failures are kept; a consumed (rotated) handle records nothing.
   */
  record(handle, accountUuid, status) {
    if (typeof handle !== 'string' || handle.length === 0) return;
    const now = this._now();
    if (this._isConsumed(handle, now)) return;
    const code = Number.isInteger(status) ? status : 0;
    if (code !== 0 && !ROTATABLE_STATUSES.has(code)) return;
    const entry = this._failures.get(handle) || { events: [], droppedAt: null };
    this._failures.delete(handle);
    entry.events = entry.events.filter(event => now - event.at <= this._maxAgeMs);
    entry.events.push({
      accountUuid: typeof accountUuid === 'string' && accountUuid.length > 0 ? accountUuid : null,
      status: code,
      at: now,
    });
    if (entry.events.length > this._maxFailures) {
      const dropped = entry.events.splice(0, entry.events.length - this._maxFailures);
      entry.droppedAt = Math.max(entry.droppedAt ?? -Infinity, ...dropped.map(event => event.at));
    }
    this._failures.set(handle, entry);
    while (this._failures.size > this._maxEntries) {
      this._failures.delete(this._failures.keys().next().value);
    }
  }

  /** The one account whose failure ended this child's last attempts, or null. */
  failedAccountUuid(handle) {
    const entry = this._failures.get(handle);
    if (!entry || entry.events.length === 0) return null;
    const now = this._now();
    const newest = entry.events[entry.events.length - 1];
    if (now - newest.at > this._maxAgeMs) return null;
    // A failure dropped at the cap inside the overlap window could have been
    // another account: refuse. One dropped long before does not matter.
    if (entry.droppedAt !== null && newest.at - entry.droppedAt <= this._overlapMs) return null;
    const overlapping = entry.events.filter(event => newest.at - event.at <= this._overlapMs);
    const accounts = new Set(overlapping.map(event => event.accountUuid));
    if (accounts.size !== 1 || overlapping.some(event => event.status === 0)) return null;
    return newest.accountUuid;
  }

  /** Close a handle after a successful rotation; later outcomes are ignored. */
  consume(handle) {
    this._failures.delete(handle);
    this._consumed.delete(handle);
    this._consumed.set(handle, this._now());
    while (this._consumed.size > this._maxEntries) {
      this._consumed.delete(this._consumed.keys().next().value);
    }
  }

  _isConsumed(handle, now) {
    const at = this._consumed.get(handle);
    if (at === undefined) return false;
    if (now - at > this._maxAgeMs) {
      this._consumed.delete(handle);
      return false;
    }
    return true;
  }

  get size() {
    return this._failures.size;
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
  ledger.consume(handle);
  return { status: 200, body: { ...result, handle } };
}
