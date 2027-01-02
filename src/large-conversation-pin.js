// Large-conversation pin: keep a big conversation on the account that holds
// its prompt cache instead of spilling it to another account the moment that
// "home" is at its concurrency cap.
//
//  - stage 1, mode 'shadow': no routing change, only measure what waiting for
//    the home would have cost (docs/specs/2026-12-09-large-conversation-pin.md);
//  - stage 2, mode 'on': a big conversation actually waits (bounded) for a free
//    slot on its home (docs/specs/2026-12-11-large-conversation-pin-on.md).
//
// "Big" is the prompt size the conversation's responses reported; a request
// with a small body neither lowers that size nor waits itself
// (docs/specs/2026-12-25-large-conversation-pin-size-memory.md).
//
// State lives on the AccountManager (`pinLarge`, `onPin`, `onPinShadow`,
// `_promptTokens`, `_pinShadowQueues`); these functions hold the logic so the
// manager only delegates. No proxy state, no I/O: lines are formatted by the
// server through the callbacks.

import { isApiKeyAccount } from './api-credit.js';

export const DEFAULT_MIN_TOKENS = 100_000;
export const DEFAULT_MAX_WAIT_MS = 60_000;
export const MIN_MAX_WAIT_MS = 1_000;
export const MAX_MAX_WAIT_MS = 5 * 60_000;
// Pending shadow records per home (memory bound).
export const PIN_SHADOW_MAX_PER_HOME = 1000;
// How often a pin waiter re-checks that its home can still serve it. Disable /
// enable and releases re-check at once (they drain the queue); this catches
// the changes that do not drain it (removal, quota exhaustion, steer-away).
// 단순화: 주기 재확인 → 필요하면 removeAccount/updateQuota 이벤트 훅으로.
export const PIN_RECHECK_MS = 250;
// A request body with fewer bytes than this per `minTokens` token almost never
// carries a big prompt. Estimated from this host's transcripts: 99% of prompts
// of 100k-200k tokens ran at 2 bytes a token or more (system text and tool
// definitions not counted); a densely packed PDF can be the exception. The side
// requests Claude Code sends on a conversation's key (no cache) were at most
// ~26k tokens; their body bytes were not recorded.
// See docs/specs/2026-12-25-large-conversation-pin-size-memory.md.
export const MIN_BODY_BYTES_PER_TOKEN = 1.5;

/**
 * Effective large-conversation pin settings: mode 'off' | 'shadow' | 'on'
 * (env `TEAMCLAUDE_PIN_LARGE` over config `mode`, default 'shadow'; without a
 * route log there is nowhere to write the records, so it is 'off'),
 * `minTokens` (> 0), `maxWaitMs` (clamped to 1 s .. 5 min) and `warmup`
 * (default false, only read in mode 'on'; see `keepsHomeInWarmup`).
 */
export function resolveLargeConversationPin(raw, envMode, routeLog = true) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const minTokens = Number.isFinite(cfg.minTokens) && cfg.minTokens > 0 ? cfg.minTokens : DEFAULT_MIN_TOKENS;
  const maxWaitMs = Number.isFinite(cfg.maxWaitMs) && cfg.maxWaitMs > 0
    ? Math.min(MAX_MAX_WAIT_MS, Math.max(MIN_MAX_WAIT_MS, cfg.maxWaitMs))
    : DEFAULT_MAX_WAIT_MS;
  const norm = v => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null);
  const requested = norm(envMode) ?? norm(cfg.mode);
  let mode = requested === 'off' || requested === 'on' ? requested : 'shadow';
  if (!routeLog) mode = 'off';
  return { mode, minTokens, maxWaitMs, warmup: cfg.warmup === true };
}

function isObjectKey(key) {
  return key != null && (typeof key === 'object' || typeof key === 'function');
}

/**
 * Is this request's body (`bodyBytes`, its byte length) too small to carry a
 * prompt of `minTokens` tokens? An unknown size (null / undefined) is not small.
 */
function isSmallBody(am, bodyBytes) {
  return bodyBytes != null && bodyBytes < am.pinLarge.minTokens * MIN_BODY_BYTES_PER_TOKEN;
}

/**
 * Remember the prompt size (tokens) a response reported for an affinity key.
 * The last response wins, except that a request with a small body never lowers
 * the size: side requests share the conversation's key, and their few tokens
 * say nothing about the conversation.
 */
export function notePromptTokens(am, affinityKey, tokens, bodyBytes = null) {
  if (am.pinLarge.mode === 'off' || !isObjectKey(affinityKey)) return;
  if (!(Number.isFinite(tokens) && tokens > 0)) return;
  if (isSmallBody(am, bodyBytes) && tokens < am._promptTokens.get(affinityKey)) return;
  am._promptTokens.set(affinityKey, tokens);
}

/**
 * May this conversation keep its home although some account is still
 * unmeasured (config `largeConversationPin.warmup`)? Warm-up skips affinity so
 * one connection cannot starve the others of quota data, but every rollover of
 * any account's quota window restarts it, and a big conversation then rewrites
 * its whole prompt cache on another account. Conversations with no or a small
 * remembered size (and the active probe) still do the measuring. The size is
 * the remembered one, so a side request on a big conversation's key keeps the
 * home as well. The home's own usability is checked by the callers, exactly as
 * outside warm-up.
 */
export function keepsHomeInWarmup(am, affinityKey) {
  return am.pinLarge.mode === 'on' && am.pinLarge.warmup === true
    && isObjectKey(affinityKey)
    && am._promptTokens.get(affinityKey) >= am.pinLarge.minTokens;
}

// ---------------------------------------------------------------- shadow ----

/** A spill off a capped home: time how long until the home frees a slot. */
export function recordPinShadow(am, home, affinityKey, account, model = null) {
  if (am.pinLarge.mode !== 'shadow' || typeof am.onPinShadow !== 'function') return;
  const tokens = am._promptTokens.get(affinityKey) ?? -1;
  const record = {
    t0: Date.now(), home, model, key: affinityKey, tokens,
    // Indexes as of the spill: a later removeAccount re-indexes the array.
    homeIndex: home.index, accountIndex: account.index,
    big: tokens >= am.pinLarge.minTokens, timer: null,
  };
  let queue = am._pinShadowQueues.get(home);
  if (!queue) {
    queue = [];
    am._pinShadowQueues.set(home, queue);
  }
  queue.push(record);
  record.timer = setTimeout(() => finishPinShadow(
    am, record, shadowHomeCanServe(am, record) ? 'timeout' : 'unavailable'), am.pinLarge.maxWaitMs * 2);
  record.timer.unref?.();
  if (queue.length > PIN_SHADOW_MAX_PER_HOME) finishPinShadow(am, queue[0], 'evicted');
}

/**
 * Close a shadow record once and emit it. `outcome`: 'freed' (the home took
 * it after `waitedMs`), 'timeout' (no slot within twice the max wait),
 * 'unavailable' (the home could no longer serve it when a slot freed) or
 * 'evicted' (dropped by the per-home memory bound).
 */
function finishPinShadow(am, record, outcome, waitedMs = null) {
  const queue = am._pinShadowQueues.get(record.home);
  const i = queue ? queue.indexOf(record) : -1;
  if (i < 0) return;
  queue.splice(i, 1);
  if (queue.length === 0) am._pinShadowQueues.delete(record.home);
  clearTimeout(record.timer);
  try {
    am.onPinShadow?.({
      key: record.key, home: record.homeIndex, account: record.accountIndex,
      tokens: record.tokens, big: record.big, outcome, waitedMs,
    });
  } catch { /* logging must never break a release */ }
}

/** Could the record's home still serve it (registered, not steered away, available for its model)? */
function shadowHomeCanServe(am, record) {
  const home = record.home;
  return am.accounts[home.index] === home && !am._isAvoided(home)
    && am._isAvailable(home, record.model, { readOnly: true });
}

/**
 * The home just freed a slot. Under the pin rule the oldest waiting big
 * conversation takes it (one per release); small spills would not have
 * waited at all, so every one of them closes on the first release. A home
 * that can no longer serve the record (removed, disabled, exhausted,
 * steered away) is not a finished wait: those records close 'unavailable'.
 */
export function settlePinShadow(am, home) {
  const queue = am._pinShadowQueues.get(home);
  if (!queue) return;
  const now = Date.now();
  let bigTaken = false;
  for (const r of [...queue]) {
    if (!shadowHomeCanServe(am, r)) {
      finishPinShadow(am, r, 'unavailable');
    } else if (!r.big || !bigTaken) {
      if (r.big) bigTaken = true;
      finishPinShadow(am, r, 'freed', now - r.t0);
    }
  }
}

// -------------------------------------------------------------------- on ----

/**
 * Could `home` serve this request if it had a free slot? Registered, measured
 * (or an API key), available for the model, not steered away, not excluded.
 */
function homeCanServe(am, home, model, exclude, creditScope) {
  return am.accounts[home.index] === home
    && (isApiKeyAccount(home) || am._isMeasured(home))
    && am._isAvailable(home, model, { scope: creditScope })
    && !am._isAvoided(home)
    && !(exclude && exclude.has(home));
}

/**
 * The home a request should wait for in mode 'on', with the conversation's
 * remembered size, or null when it must not wait (affinity off — non-object
 * key, byok, warm-up — a preferred account, a request with a small body, no /
 * unusable home, a home with a free slot, or a conversation below `minTokens`
 * or of unknown size). Queue depth is the caller's check.
 */
export function pinWaitTarget(am, { exclude, affinityKey, model, preferredAccountUuid, creditScope, bodyBytes = null }) {
  if (am.pinLarge.mode !== 'on' || preferredAccountUuid != null || isSmallBody(am, bodyBytes)) return null;
  const affOk = isObjectKey(affinityKey);
  if (!am._affinityApplies(affOk, model, creditScope, affinityKey)) return null;
  const home = am._affinity.get(affinityKey);
  if (!home) return null;
  const tokens = am._promptTokens.get(affinityKey);
  if (!(tokens >= am.pinLarge.minTokens)) return null;
  if (am._hasCapacity(home) || !homeCanServe(am, home, model, exclude, creditScope)) return null;
  return { home, tokens };
}

/**
 * Emit one finished pin wait. `home` is the home's number when the wait
 * began; `outcome` is 'home' | 'timeout' | 'unavailable' | 'aborted' | 'queue-full'.
 */
function emitPin(am, key, home, tokens, outcome, waitedMs) {
  try {
    am.onPin?.({ key, home, tokens, outcome, waitedMs });
  } catch { /* logging must never break an acquire */ }
}

/** A request that met the wait conditions but found the overflow queue full. */
export function notePinQueueFull(am, target, affinityKey) {
  emitPin(am, affinityKey, target.home.index, target.tokens, 'queue-full', 0);
}

/**
 * Close a waiter's pin phase once: emit its line, stop its pin timers and
 * turn it into an ordinary overflow waiter (still in the queue, same place).
 */
function closePin(am, waiter, outcome) {
  const pin = waiter.pin;
  clearTimeout(waiter.timer);
  clearInterval(pin.recheck);
  waiter.timer = null;
  waiter.pin = null;
  emitPin(am, waiter.affinityKey, pin.homeIndex, pin.tokens, outcome, Date.now() - pin.t0);
}

/**
 * Queue a request for its home only (mode 'on'). It is one entry of the
 * ordinary overflow queue (`_waiters`), marked with `pin`; `_drainWaiters`
 * hands it the home's freed slot (via 'pinned'). After `maxWaitMs`, or as soon
 * as the home can no longer serve it, it falls back to normal selection; a
 * client abort settles it null.
 */
export function enqueuePinWaiter(am, target, { exclude, timeoutMs, signal, affinityKey, model, creditScope, route }) {
  return new Promise(resolve => {
    const waiter = {
      route, exclude, creditScope, resolve, done: false, timer: null, signal, onAbort: null,
      affinityKey, model, preferredAccountUuid: null,
      // Overflow budget for after the pin phase (spec: the pin wait comes on top).
      timeoutMs,
      pin: { home: target.home, homeIndex: target.home.index, tokens: target.tokens, t0: Date.now(), recheck: null },
    };
    waiter.timer = setTimeout(() => fallBack(am, waiter, 'timeout'), am.pinLarge.maxWaitMs);
    waiter.pin.recheck = setInterval(() => {
      if (!waiter.done && waiter.pin && !homeCanServe(am, waiter.pin.home, model, exclude, creditScope)) {
        fallBack(am, waiter, 'unavailable');
      }
    }, PIN_RECHECK_MS);
    waiter.pin.recheck.unref?.();
    if (signal) {
      waiter.onAbort = () => {
        if (waiter.pin) closePin(am, waiter, 'aborted');
        am._settleWaiter(waiter, null);
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    am._waiters.push(waiter);
  });
}

/**
 * End the pin phase and try normal selection: an acquirable account settles
 * the waiter now; otherwise it stays queued as an ordinary waiter with its
 * full overflow budget, or settles null when it has none or nothing could
 * ever free for it. Returns true when the waiter is still queued.
 */
function fallBack(am, waiter, outcome) {
  if (waiter.done || !waiter.pin) return !waiter.done;
  closePin(am, waiter, outcome);
  // A custom onPin may settle the waiter synchronously (e.g. an abort).
  if (waiter.done) return false;
  const account = am._tryAcquire(waiter.exclude, waiter.affinityKey, waiter.model, null, waiter.creditScope);
  if (account) {
    if (!am._settleWaiter(waiter, account)) account.inflight--;
    return false;
  }
  if (waiter.timeoutMs > 0 && am.anyCapped(waiter.exclude, waiter.model, waiter.creditScope)) {
    waiter.timer = setTimeout(() => am._settleWaiter(waiter, null), waiter.timeoutMs);
    return true;
  }
  am._settleWaiter(waiter, null);
  return false;
}

/**
 * `_drainWaiters` step for a waiter still in its pin phase: take the home's
 * free slot (via 'pinned'), keep waiting while the home is merely capped, or
 * fall back at once when the home can no longer serve it. Returns true when
 * the waiter is still queued (the caller advances past it).
 */
export function drainPinWaiter(am, waiter) {
  const { home } = waiter.pin;
  if (!homeCanServe(am, home, waiter.model, waiter.exclude, waiter.creditScope)) {
    return fallBack(am, waiter, 'unavailable');
  }
  if (!am._hasCapacity(home)) return true;
  home.inflight++;
  closePin(am, waiter, 'home');
  // After the pin line: _settleWaiter reads _lastVia, and onPin must not overwrite it.
  am._setVia('pinned');
  if (!am._settleWaiter(waiter, home)) home.inflight--;
  return false;
}

/** Clear a settled waiter's pin timers (settled through the ordinary path). */
export function clearPinTimers(waiter) {
  if (waiter.pin) clearInterval(waiter.pin.recheck);
}
