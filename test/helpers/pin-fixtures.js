// Fixtures shared by the large-conversation pin tests
// (test/large-conversation-pin.test.js, test/large-conversation-pin-size.test.js).
import { randomUUID } from 'node:crypto';
import { AccountManager } from '../../src/account-manager.js';

export const HOUR = 3600_000;

export function makeAccounts(n) {
  return Array.from({ length: n }, (_, i) => ({
    name: `a${i}`, type: 'oauth', accessToken: `fixture-${randomUUID()}`, refreshToken: `fixture-${randomUUID()}`,
    expiresAt: Date.now() + HOUR,
  }));
}

export function measureAll(am) {
  const now = Date.now();
  am.accounts.forEach((_, i) => am.updateQuota(i, {
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-5h-reset': String(Math.floor((now + HOUR) / 1000)),
  }));
}

// cap 1 per account, re-evaluation off, shadow on; returns { am, records }.
export function fleet(n, pin = {}) {
  const am = new AccountManager(makeAccounts(n), 0.98, 0, 1);
  measureAll(am);
  am.pinLarge = { mode: 'shadow', minTokens: 100_000, maxWaitMs: 60_000, ...pin };
  const records = [];
  am.onPinShadow = r => records.push(r);
  return { am, records };
}

export function acquire(am, key, exclude = null) {
  return am.acquireAccountRouted(exclude, 1000, null, key, 'm', null, exclude);
}

export function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// cap 1 per account, mode on; returns { am, pins, shadows } (closed pin waits / shadow records).
export function fleetOn(n, pin = {}) {
  const am = new AccountManager(makeAccounts(n), 0.98, 0, 1);
  measureAll(am);
  am.pinLarge = { mode: 'on', minTokens: 100_000, maxWaitMs: 60_000, ...pin };
  const pins = [];
  const shadows = [];
  am.onPin = r => pins.push(r);
  am.onPinShadow = r => shadows.push(r);
  return { am, pins, shadows };
}

export const PENDING = Symbol('pending');
export function settledWithin(promise, ms = 20) {
  return Promise.race([promise, new Promise(r => setTimeout(() => r(PENDING), ms))]);
}

// Make account `idx` the key's home and fill its only slot.
export function capHome(am, key, idx = 0) {
  const home = am.accounts[idx];
  am._affinity.set(key, home);
  home.inflight = home.maxConcurrent;
  return home;
}

// Accounts 0 and 1 measured, 2 not yet (a quota window just rolled over).
export function fleetWarming(pin = {}) {
  const am = new AccountManager(makeAccounts(3), 0.98, 0, 1);
  const now = Date.now();
  for (const i of [0, 1]) am.updateQuota(i, {
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-5h-reset': String(Math.floor((now + HOUR) / 1000)),
  });
  am.pinLarge = { mode: 'on', minTokens: 100_000, maxWaitMs: 60_000, warmup: true, ...pin };
  const pins = [];
  am.onPin = r => pins.push(r);
  return { am, pins };
}
