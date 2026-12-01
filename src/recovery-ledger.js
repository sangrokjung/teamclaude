// Per-launch recovery attribution (docs/specs/2026-12-01-recovery-handle-attribution.md).
//
// A v2 recovery marker carries a random per-launch handle instead of pinning
// the session to one account. The proxy remembers, per handle, the account and
// HTTP status of the LAST upstream attempt made for that launch. When the
// launcher's recovery asks /teamclaude/rotate to abandon "the account that just
// failed", this is the only source of that answer: a failure status on a known
// account is rotatable, anything else (no record, a later success, a network
// error) is not attributable and the rotation is refused.
//
// In memory only. 단순화: Map insertion order as LRU, oldest evicted first at
// the cap → upgrade path: a real LRU if handles ever churn far past the cap.

export const RECOVERY_LEDGER_MAX_ENTRIES = 10_000;
export const RECOVERY_LEDGER_TTL_MS = 24 * 60 * 60 * 1000;

const ROTATABLE_STATUSES = new Set([401, 402, 403, 429]);

export class RecoveryLedger {
  constructor({
    maxEntries = RECOVERY_LEDGER_MAX_ENTRIES,
    ttlMs = RECOVERY_LEDGER_TTL_MS,
    now = Date.now,
  } = {}) {
    this._entries = new Map();
    this._maxEntries = maxEntries;
    this._ttlMs = ttlMs;
    this._now = now;
  }

  /** Record the outcome of one upstream attempt. `status` 0 = transport error. */
  record(handle, accountUuid, status) {
    if (typeof handle !== 'string' || handle.length === 0) return;
    this._entries.delete(handle);
    this._entries.set(handle, {
      accountUuid: typeof accountUuid === 'string' ? accountUuid : null,
      status: Number.isInteger(status) ? status : 0,
      at: this._now(),
    });
    while (this._entries.size > this._maxEntries) {
      this._entries.delete(this._entries.keys().next().value);
    }
  }

  /** The account whose failure ended this launch's last attempt, or null. */
  failedAccountUuid(handle) {
    const entry = this._entries.get(handle);
    if (!entry) return null;
    if (this._now() - entry.at > this._ttlMs) {
      this._entries.delete(handle);
      return null;
    }
    if (!entry.accountUuid || !ROTATABLE_STATUSES.has(entry.status)) return null;
    return entry.accountUuid;
  }

  forget(handle) {
    this._entries.delete(handle);
  }

  get size() {
    return this._entries.size;
  }
}
