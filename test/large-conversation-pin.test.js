import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const HOUR = 3600_000;
// 셸에 남은 스위치가 설정 기반 시나리오를 덮지 않게 한다(각 테스트가 필요하면 직접 설정·복원).
delete process.env.TEAMCLAUDE_PIN_LARGE;

function makeAccounts(n) {
  return Array.from({ length: n }, (_, i) => ({
    name: `a${i}`, type: 'oauth', accessToken: `fixture-${randomUUID()}`, refreshToken: `fixture-${randomUUID()}`,
    expiresAt: Date.now() + HOUR,
  }));
}

function measureAll(am) {
  const now = Date.now();
  am.accounts.forEach((_, i) => am.updateQuota(i, {
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-5h-reset': String(Math.floor((now + HOUR) / 1000)),
  }));
}

// cap 1 per account, re-evaluation off, shadow on; returns { am, records }.
function fleet(n, pin = {}) {
  const am = new AccountManager(makeAccounts(n), 0.98, 0, 1);
  measureAll(am);
  am.pinLarge = { mode: 'shadow', minTokens: 100_000, maxWaitMs: 60_000, ...pin };
  const records = [];
  am.onPinShadow = r => records.push(r);
  return { am, records };
}

function acquire(am, key, exclude = null) {
  return am.acquireAccountRouted(exclude, 1000, null, key, 'm', null, exclude);
}

test('a big conversation spilled off its capped home is timed until the home frees a slot', async () => {
  const { am, records } = fleet(2);
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  const spill = await acquire(am, key);
  assert.equal(spill.via, 'spill');
  assert.equal(records.length, 0, 'nothing is emitted before the home frees');
  am.releaseAccount(first.account);
  assert.equal(records.length, 1);
  const r = records[0];
  assert.equal(r.big, true);
  assert.equal(r.tokens, 150_000);
  assert.equal(r.home, first.account.index);
  assert.equal(r.account, spill.account.index);
  assert.ok(Number.isFinite(r.waitedMs) && r.waitedMs >= 0);
  am.releaseAccount(spill.account);
  assert.equal(records.length, 1, 'releasing the spill target closes nothing');
});

test('big records leave one per home release; small ones all close on the first release', async () => {
  const { am, records } = fleet(4);
  const home = {};
  am.notePromptTokens(home, 200_000);
  const owner = await acquire(am, home);
  // Three more conversations sharing the same home: two big, one small.
  const big1 = {}; const big2 = {}; const small = {};
  for (const k of [big1, big2, small]) {
    // Make each key's home the owner's account by routing it there first.
    am._affinity.set(k, owner.account);
  }
  am.notePromptTokens(big1, 120_000);
  am.notePromptTokens(big2, 130_000);
  am.notePromptTokens(small, 5_000);
  const s1 = await acquire(am, big1);
  const s2 = await acquire(am, big2);
  const s3 = await acquire(am, small);
  assert.deepEqual([s1.via, s2.via, s3.via], ['spill', 'spill', 'spill']);
  am.releaseAccount(owner.account);
  assert.deepEqual(records.map(r => [r.tokens, r.big]), [[120_000, true], [5_000, false]]);
  // Someone re-takes the home slot, then frees it: the second big one closes.
  const again = await acquire(am, home);
  assert.equal(again.via, 'home');
  am.releaseAccount(again.account);
  assert.deepEqual(records.map(r => r.tokens), [120_000, 5_000, 130_000]);
  for (const s of [s1, s2, s3]) am.releaseAccount(s.account);
});

test('an unreleased home closes the record as a timeout after twice the max wait', async () => {
  const { am, records } = fleet(2, { maxWaitMs: 15 });
  const key = {};
  am.notePromptTokens(key, 150_000);
  await acquire(am, key);
  await acquire(am, key);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(records.length, 1);
  assert.equal(records[0].waitedMs, null);
  assert.equal(records[0].outcome, 'timeout');
});

test('unknown size counts as small and is reported as -1', async () => {
  const { am, records } = fleet(2);
  const key = {};
  const first = await acquire(am, key);
  await acquire(am, key);
  am.releaseAccount(first.account);
  assert.equal(records[0].tokens, -1);
  assert.equal(records[0].big, false);
});

test('failover-excluded homes and non-spill routes are not recorded', async () => {
  const { am, records } = fleet(2);
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  am.releaseAccount(first.account);
  // The home has a free slot but is excluded for this request (failover).
  const failover = await acquire(am, key, new Set([first.account]));
  assert.equal(failover.via, 'spill');
  am.releaseAccount(failover.account);
  am.releaseAccount(first.account);
  assert.equal(records.length, 0);
});

test('a home that became unusable before its release closes as unavailable, not as a wait', async () => {
  const { am, records } = fleet(2);
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  await acquire(am, key);
  am.setEnabled(first.account, false);
  am.releaseAccount(first.account);
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'unavailable');
  assert.equal(records[0].waitedMs, null);
});

test('a home disabled before the observation window ends closes as unavailable even without a release', async () => {
  const { am, records } = fleet(2, { maxWaitMs: 15 });
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  await acquire(am, key);
  am.setEnabled(first.account, false);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'unavailable');
});

test('a home steered away or out of quota at release closes as unavailable', async () => {
  for (const spoil of [
    (am, a) => am.noteUpstreamFailure(a, null, 60_000),
    (am, a) => am.updateQuota(a.index, {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': String(Math.floor((Date.now() + HOUR) / 1000)),
    }),
  ]) {
    const { am, records } = fleet(2);
    am.usageLimitGrace = false;
    const key = {};
    am.notePromptTokens(key, 150_000);
    const first = await acquire(am, key);
    await acquire(am, key);
    const log = console.log;
    console.log = () => {};
    try { spoil(am, first.account); } finally { console.log = log; }
    am.releaseAccount(first.account);
    assert.equal(records.length, 1);
    assert.equal(records[0].outcome, 'unavailable');
  }
});

test('records dropped by the per-home bound close as evicted, not as timeouts', async () => {
  const { am, records } = fleet(2);
  const key = {};
  am.notePromptTokens(key, 150_000);
  await acquire(am, key);
  const home = am.accounts[0];
  for (let i = 0; i < 1001; i++) am._recordPinShadow(home, key, am.accounts[1], 'm');
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'evicted');
});

test('account numbers are the ones at spill time even after a removal re-indexes', async () => {
  const { am, records } = fleet(3);
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  const spill = await acquire(am, key);
  const homeIdx = first.account.index;
  const spillIdx = spill.account.index;
  am.removeAccount(homeIdx);
  am.releaseAccount(first.account);
  assert.equal(records.length, 1);
  assert.equal(records[0].home, homeIdx);
  assert.equal(records[0].account, spillIdx);
  assert.equal(records[0].outcome, 'unavailable', 'a removed home cannot be waited for');
});

test('mode off records nothing', async () => {
  const { am, records } = fleet(2, { mode: 'off' });
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  await acquire(am, key);
  am.releaseAccount(first.account);
  assert.equal(records.length, 0);
});

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('server: SSE usage sizes the conversation and the spill is logged without raw ids', async () => {
  const sse = [
    'event: message_start',
    `data: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 149_000 } } })}`,
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '', '',
  ].join('\n');
  let hold = null;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (hold && req.headers['x-hold'] === '1') { hold.push(res); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse);
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(makeAccounts(2), 0.98, 0, 1);
  measureAll(am);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: `fixture-${randomUUID()}` }, upstream: `http://127.0.0.1:${upstreamPort}`, activeWarmup: false,
  });
  const port = await listen(proxy);
  const sessionId = randomUUID();
  const lines = [];
  const orig = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  const call = (extra = {}) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-claude-code-session-id': sessionId, ...extra },
    body: '{"model":"m","stream":true}',
  }).then(r => r.arrayBuffer());
  try {
    await call(); // learns the 150,010-token size on the home
    hold = [];
    const held = call({ 'x-hold': '1' }); // occupies the home's only slot
    while (hold.length === 0) await new Promise(r => setTimeout(r, 5));
    await call(); // spills to the other account
    const res = hold[0];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse);
    await held;
  } finally {
    console.log = orig;
    upstream.close();
    proxy.close();
  }
  const shadow = lines.filter(l => l.includes('[TeamClaude] PinShadow '));
  assert.equal(shadow.length, 1, lines.join('\n'));
  assert.match(shadow[0], /s=[0-9a-f]{8} g=main home=#\d acct=#\d tok=150010 big=1 wait=\d+$/);
  assert.ok(!shadow[0].includes(sessionId));
});

test('server: a non-streamed response body also sizes the conversation', async () => {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'm', usage: { input_tokens: 7, cache_read_input_tokens: 120_000, output_tokens: 3 } }));
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(makeAccounts(1), 0.98, 0, 1);
  measureAll(am);
  const noted = [];
  const orig = am.notePromptTokens.bind(am);
  am.notePromptTokens = (key, tokens) => { noted.push([key, tokens]); orig(key, tokens); };
  const proxy = createProxyServer(am, {
    proxy: { apiKey: `fixture-${randomUUID()}` }, upstream: `http://127.0.0.1:${upstreamPort}`, activeWarmup: false,
  });
  const port = await listen(proxy);
  const log = console.log;
  console.log = () => {};
  try {
    await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-claude-code-session-id': randomUUID() },
      body: '{"model":"m"}',
    }).then(r => r.arrayBuffer());
  } finally {
    console.log = log;
    upstream.close();
    proxy.close();
  }
  assert.equal(noted.length, 1);
  assert.equal(noted[0][1], 120_007);
  assert.equal(typeof noted[0][0].sessionId, 'string', 'recorded against the session key');
});

test('server: TEAMCLAUDE_PIN_LARGE=off disables the shadow', () => {
  const am = new AccountManager(makeAccounts(1), 0.98, 0, 1);
  const prev = process.env.TEAMCLAUDE_PIN_LARGE;
  process.env.TEAMCLAUDE_PIN_LARGE = 'off';
  try {
    const proxy = createProxyServer(am, { proxy: { apiKey: 'x' }, activeWarmup: false });
    proxy.close();
  } finally {
    if (prev === undefined) delete process.env.TEAMCLAUDE_PIN_LARGE; else process.env.TEAMCLAUDE_PIN_LARGE = prev;
  }
  assert.equal(am.pinLarge.mode, 'off');
  const am2 = new AccountManager(makeAccounts(1), 0.98, 0, 1);
  createProxyServer(am2, { proxy: { apiKey: 'x' }, activeWarmup: false }).close();
  assert.equal(am2.pinLarge.mode, 'shadow', 'shadow is the default');
  const am3 = new AccountManager(makeAccounts(1), 0.98, 0, 1);
  createProxyServer(am3, { proxy: { apiKey: 'x' }, activeWarmup: false, routeLog: false }).close();
  assert.equal(am3.pinLarge.mode, 'off', 'no route log, no shadow');
});

// ---- Stage 2: mode "on" (docs/specs/2026-12-11-large-conversation-pin-on.md) ----

// cap 1 per account, mode on; returns { am, pins, shadows } (closed pin waits / shadow records).
function fleetOn(n, pin = {}) {
  const am = new AccountManager(makeAccounts(n), 0.98, 0, 1);
  measureAll(am);
  am.pinLarge = { mode: 'on', minTokens: 100_000, maxWaitMs: 60_000, ...pin };
  const pins = [];
  const shadows = [];
  am.onPin = r => pins.push(r);
  am.onPinShadow = r => shadows.push(r);
  return { am, pins, shadows };
}

const PENDING = Symbol('pending');
function settledWithin(promise, ms = 20) {
  return Promise.race([promise, new Promise(r => setTimeout(() => r(PENDING), ms))]);
}

// Make account `idx` the key's home and fill its only slot.
function capHome(am, key, idx = 0) {
  const home = am.accounts[idx];
  am._affinity.set(key, home);
  home.inflight = home.maxConcurrent;
  return home;
}

test('on: a big conversation waits for its capped home and takes it on release', async () => {
  const { am, pins, shadows } = fleetOn(2);
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  const waiting = acquire(am, key);
  assert.equal(await settledWithin(waiting), PENDING, 'does not spill while the home is capped');
  assert.equal(am.accounts[1].inflight, 0, 'the other account is untouched');
  am.releaseAccount(first.account);
  const got = await waiting;
  assert.equal(got.account, first.account);
  assert.equal(got.via, 'pinned');
  assert.equal(pins.length, 1);
  assert.equal(pins[0].outcome, 'home');
  assert.equal(pins[0].home, first.account.index);
  assert.equal(pins[0].tokens, 150_000);
  assert.ok(Number.isFinite(pins[0].waitedMs) && pins[0].waitedMs >= 0);
  assert.equal(shadows.length, 0, 'on mode makes no shadow records');
  assert.equal(am._waiters.length, 0);
});

test('on: after maxWaitMs without a release it falls back to normal selection', async () => {
  const { am, pins } = fleetOn(2, { maxWaitMs: 15 });
  const key = {};
  am.notePromptTokens(key, 150_000);
  const home = capHome(am, key, 0);
  const got = await acquire(am, key);
  assert.equal(got.account, am.accounts[1]);
  assert.equal(got.via, 'spill');
  assert.equal(pins.length, 1);
  assert.equal(pins[0].outcome, 'timeout');
  assert.ok(pins[0].waitedMs >= 10);
  assert.equal(home.inflight, 1);
});

test('on: a timeout with every account capped continues as a normal overflow wait', async () => {
  const { am, pins } = fleetOn(2, { maxWaitMs: 15 });
  const key = {};
  am.notePromptTokens(key, 150_000);
  capHome(am, key, 0);
  const other = am.accounts[1];
  other.inflight = other.maxConcurrent;
  const waiting = acquire(am, key);
  await new Promise(r => setTimeout(r, 40));
  assert.equal(pins.length, 1);
  assert.equal(pins[0].outcome, 'timeout');
  assert.equal(am._waiters.length, 1, 'still queued as a normal waiter');
  am.releaseAccount(other);
  const got = await waiting;
  assert.equal(got.account, other);
  // With no overflow budget the fallback ends at once.
  const key2 = {};
  am.notePromptTokens(key2, 150_000);
  capHome(am, key2, 0);
  const none = await am.acquireAccountRouted(null, 0, null, key2, 'm', null, null);
  assert.equal(none.account, null);
  assert.equal(pins[1].outcome, 'timeout');
});

test('on: no wait for small, unknown, homeless, avoided, excluded, preferred or byok requests', async () => {
  const cases = {
    small: (am, key) => { am.notePromptTokens(key, 5_000); capHome(am, key); return acquire(am, key); },
    unknown: (am, key) => { capHome(am, key); return acquire(am, key); },
    'no home': (am, key) => { am.notePromptTokens(key, 150_000); am.accounts[0].inflight = 1; return acquire(am, key); },
    avoided: (am, key) => {
      am.notePromptTokens(key, 150_000);
      const home = capHome(am, key);
      const log = console.log; console.log = () => {};
      try { am.noteUpstreamFailure(home, null, 60_000); } finally { console.log = log; }
      return acquire(am, key);
    },
    excluded: (am, key) => {
      am.notePromptTokens(key, 150_000);
      const home = capHome(am, key);
      return acquire(am, key, new Set([home]));
    },
    preferred: (am, key) => {
      am.notePromptTokens(key, 150_000);
      capHome(am, key);
      am.accounts[1].accountUuid = 'fixture-preferred';
      return am.acquireAccountRouted(null, 1000, null, key, 'm', 'fixture-preferred', null);
    },
    byok: (am, key) => {
      am.notePromptTokens(key, 150_000);
      capHome(am, key);
      return am.acquireAccountRouted(null, 1000, null, key, 'm', null, Object.assign(new Set(), { byok: true }));
    },
  };
  for (const [name, run] of Object.entries(cases)) {
    const { am, pins } = fleetOn(2);
    const key = {};
    const got = await settledWithin(run(am, key));
    assert.notEqual(got, PENDING, `${name}: must not wait`);
    assert.equal(got.account, am.accounts[1], name);
    assert.equal(pins.length, 0, name);
  }
});

test('on: warm-up keeps affinity, and so the pin, off', async () => {
  const am = new AccountManager(makeAccounts(3), 0.98, 0, 1);
  const now = Date.now();
  for (const i of [0, 1]) am.updateQuota(i, {
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-5h-reset': String(Math.floor((now + HOUR) / 1000)),
  });
  am.pinLarge = { mode: 'on', minTokens: 100_000, maxWaitMs: 60_000 };
  const pins = [];
  am.onPin = r => pins.push(r);
  const key = {};
  am.notePromptTokens(key, 150_000);
  capHome(am, key);
  const got = await settledWithin(acquire(am, key));
  assert.notEqual(got, PENDING, 'warm-up: must not wait');
  assert.notEqual(got.account, am.accounts[0]);
  assert.equal(pins.length, 0);
});

// Accounts 0 and 1 measured, 2 not yet (a quota window just rolled over).
function fleetWarming(pin = {}) {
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

test('on+warmup: a big conversation keeps its free home while another account is measured', async () => {
  const { am } = fleetWarming();
  const key = {};
  am.notePromptTokens(key, 150_000);
  am._affinity.set(key, am.accounts[1]);
  const got = await acquire(am, key);
  assert.equal(got.account, am.accounts[1]);
  assert.equal(got.via, 'home');
  assert.equal(am.accounts[2]._warmupTries || 0, 0, 'it does not spend a measuring turn');
});

test('on+warmup: a big conversation waits for its capped home during warm-up', async () => {
  const { am, pins } = fleetWarming();
  const key = {};
  am.notePromptTokens(key, 150_000);
  const home = capHome(am, key);
  const waiting = acquire(am, key);
  assert.equal(await settledWithin(waiting), PENDING);
  am.releaseAccount(home);
  const got = await waiting;
  assert.equal(got.account, home);
  assert.equal(got.via, 'pinned');
  assert.equal(pins[0].outcome, 'home');
});

test('on+warmup: small, unknown-size and new conversations still measure the new account', async () => {
  const cases = { small: 5_000, unknown: null };
  for (const [name, tokens] of Object.entries(cases)) {
    const { am } = fleetWarming();
    const key = {};
    if (tokens) am.notePromptTokens(key, tokens);
    am._affinity.set(key, am.accounts[1]);
    const got = await acquire(am, key);
    assert.equal(got.account, am.accounts[2], name);
    assert.equal(got.via, 'bypass', name);
  }
  const { am } = fleetWarming();
  assert.equal((await acquire(am, {})).account, am.accounts[2], 'new conversation');
});

test('on+warmup: a big conversation without a usable home goes through warm-up', async () => {
  const { am, pins } = fleetWarming();
  const key = {};
  am.notePromptTokens(key, 150_000);
  am._affinity.set(key, am.accounts[1]);
  am.setEnabled(am.accounts[1], false);
  const got = await settledWithin(acquire(am, key));
  assert.notEqual(got, PENDING);
  assert.equal(got.account, am.accounts[2]);
  assert.equal(got.via, 'rehome');
  assert.equal(pins.length, 0);
});

test('warmup switch off (default) or mode shadow leaves warm-up routing as before', async () => {
  for (const pin of [{ warmup: false }, { warmup: undefined }, { mode: 'shadow' }, { mode: 'off' }]) {
    const { am } = fleetWarming(pin);
    const key = {};
    am._promptTokens.set(key, 150_000);
    am._affinity.set(key, am.accounts[1]);
    const got = await acquire(am, key);
    assert.equal(got.account, am.accounts[2], JSON.stringify(pin));
    assert.equal(got.via, 'bypass', JSON.stringify(pin));
  }
});

test('resolveLargeConversationPin: warmup is on only for a literal true', async () => {
  const { resolveLargeConversationPin } = await import('../src/large-conversation-pin.js');
  assert.equal(resolveLargeConversationPin({ mode: 'on', warmup: true }).warmup, true);
  for (const v of [undefined, false, 'true', 1, null]) {
    assert.equal(resolveLargeConversationPin({ mode: 'on', warmup: v }).warmup, false, String(v));
  }
});

test('on: a home disabled, removed or out of quota mid-wait hands the request to normal selection', async () => {
  const spoilers = {
    disabled: am => am.setEnabled(am.accounts[0], false),
    removed: am => am.removeAccount(0),
    exhausted: am => am.updateQuota(0, {
      'anthropic-ratelimit-unified-5h-utilization': '1',
      'anthropic-ratelimit-unified-5h-reset': String(Math.floor((Date.now() + HOUR) / 1000)),
    }),
  };
  for (const [name, spoil] of Object.entries(spoilers)) {
    const { am, pins } = fleetOn(2);
    am.usageLimitGrace = false;
    const key = {};
    am.notePromptTokens(key, 150_000);
    const home = capHome(am, key, 0);
    const other = am.accounts[1];
    const waiting = acquire(am, key);
    assert.equal(await settledWithin(waiting), PENDING, name);
    spoil(am);
    const got = await settledWithin(waiting, 1500);
    assert.notEqual(got, PENDING, `${name}: converts without waiting for maxWaitMs`);
    assert.equal(got.account, other, name);
    assert.equal(pins.length, 1, name);
    assert.equal(pins[0].outcome, 'unavailable', name);
    assert.equal(pins[0].home, 0, `${name}: home number as of the wait start`);
    assert.equal(home.inflight, 1, name);
  }
});

test('on: a client abort mid-wait returns null without leaking a slot', async () => {
  const { am, pins } = fleetOn(2);
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  const ac = new AbortController();
  const waiting = am.acquireAccountRouted(null, 1000, ac.signal, key, 'm', null, null);
  assert.equal(await settledWithin(waiting), PENDING);
  ac.abort();
  const got = await waiting;
  assert.equal(got.account, null);
  assert.equal(pins.length, 1);
  assert.equal(pins[0].outcome, 'aborted');
  assert.equal(am._waiters.length, 0);
  am.releaseAccount(first.account);
  assert.deepEqual(am.accounts.map(a => a.inflight), [0, 0]);
});

test('on: a full overflow queue skips the wait and says so', async () => {
  const { am, pins } = fleetOn(2);
  am.maxQueueDepth = 0;
  const key = {};
  am.notePromptTokens(key, 150_000);
  capHome(am, key, 0);
  const got = await settledWithin(acquire(am, key));
  assert.notEqual(got, PENDING);
  assert.equal(got.account, am.accounts[1]);
  assert.equal(got.via, 'spill');
  assert.equal(pins.length, 1);
  assert.equal(pins[0].outcome, 'queue-full');
  assert.equal(pins[0].waitedMs, 0);
});

test('on: an earlier normal waiter keeps its FIFO claim on the home', async () => {
  const { am, pins } = fleetOn(1);
  const key = {};
  am.notePromptTokens(key, 150_000);
  const first = await acquire(am, key);
  const normal = acquire(am, {}); // a different conversation, queued first
  const pinned = acquire(am, key);
  am.releaseAccount(first.account);
  const n = await normal;
  assert.equal(n.account, first.account);
  assert.equal(await settledWithin(pinned), PENDING, 'the pin waiter is still waiting');
  am.releaseAccount(n.account);
  const p = await pinned;
  assert.equal(p.via, 'pinned');
  assert.equal(pins[0].outcome, 'home');
});

test('resolveLargeConversationPin accepts on and clamps maxWaitMs to 1 s .. 5 min', async () => {
  const { resolveLargeConversationPin } = await import('../src/large-conversation-pin.js');
  const { resolveLargeConversationPin: fromServer } = await import('../src/server.js');
  assert.equal(fromServer, resolveLargeConversationPin, 'server.js re-exports the module function');
  assert.equal(resolveLargeConversationPin({ mode: 'on' }).mode, 'on');
  assert.equal(resolveLargeConversationPin({}, 'on').mode, 'on');
  assert.equal(resolveLargeConversationPin({ mode: 'on' }, 'shadow').mode, 'shadow');
  assert.equal(resolveLargeConversationPin({ mode: 'on' }, undefined, false).mode, 'off');
  assert.equal(resolveLargeConversationPin({}).mode, 'shadow');
  assert.equal(resolveLargeConversationPin({ maxWaitMs: 10 }).maxWaitMs, 1_000);
  assert.equal(resolveLargeConversationPin({ maxWaitMs: 10_000_000 }).maxWaitMs, 300_000);
  assert.equal(resolveLargeConversationPin({ maxWaitMs: 30_000 }).maxWaitMs, 30_000);
  assert.equal(resolveLargeConversationPin({}).maxWaitMs, 60_000);
});

function sseWithPrompt(cacheRead) {
  return [
    'event: message_start',
    `data: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: cacheRead } } })}`,
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '', '',
  ].join('\n');
}

// Proxy over 2 accounts (cap 1), mode on: learn the size → hold the home → third call.
async function serverOnScenario(cacheRead) {
  const sse = sseWithPrompt(cacheRead);
  let hold = null;
  let seen = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen++;
      if (hold && req.headers['x-hold'] === '1') { hold.push(res); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse);
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(makeAccounts(2), 0.98, 0, 1);
  measureAll(am);
  const proxy = createProxyServer(am, {
    proxy: { apiKey: `fixture-${randomUUID()}` }, upstream: `http://127.0.0.1:${upstreamPort}`, activeWarmup: false,
    largeConversationPin: { mode: 'on' },
  });
  const port = await listen(proxy);
  const sessionId = randomUUID();
  const lines = [];
  const orig = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  const call = (extra = {}) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-claude-code-session-id': sessionId, ...extra },
    body: '{"model":"m","stream":true}',
  }).then(r => r.arrayBuffer());
  try {
    await call();
    hold = [];
    const held = call({ 'x-hold': '1' });
    while (hold.length === 0) await new Promise(r => setTimeout(r, 5));
    const third = call();
    const thirdWhileHeld = await settledWithin(third, 150);
    const upstreamSeenWhileHeld = seen;
    const res = hold[0];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse);
    await held;
    await third;
    return { lines, sessionId, thirdWhileHeld, upstreamSeenWhileHeld };
  } finally {
    console.log = orig;
    upstream.close();
    proxy.close();
  }
}

test('server on: a big conversation waits for its home and is routed via=pinned', async () => {
  const { lines, sessionId, thirdWhileHeld, upstreamSeenWhileHeld } = await serverOnScenario(149_000);
  assert.equal(thirdWhileHeld, PENDING, 'the third call waits while the home is held');
  assert.equal(upstreamSeenWhileHeld, 2, 'nothing went to the other account');
  const pin = lines.filter(l => l.includes('[TeamClaude] Pin '));
  assert.equal(pin.length, 1, lines.join('\n'));
  assert.match(pin[0], /^\[TeamClaude\] Pin s=[0-9a-f]{8} g=main home=#\d tok=150010 wait=\d+ result=home$/);
  const routes = lines.filter(l => l.includes('[TeamClaude] Route '));
  assert.match(routes.at(-1), /via=pinned held=\d+$/);
  assert.equal(lines.filter(l => l.includes('PinShadow')).length, 0);
  for (const l of [...pin, ...routes]) assert.ok(!l.includes(sessionId), 'no raw session id');
});

test('server on: a small conversation still spills at once', async () => {
  const { lines, thirdWhileHeld } = await serverOnScenario(5_000);
  assert.notEqual(thirdWhileHeld, PENDING, 'a small conversation does not wait');
  assert.equal(lines.filter(l => l.includes('[TeamClaude] Pin ')).length, 0);
  const routes = lines.filter(l => l.includes('[TeamClaude] Route '));
  assert.ok(routes.some(l => / via=spill /.test(l)), lines.join('\n'));
});

test('resolveLargeConversationPin: 설정 mode도 공백·대소문자를 정규화한다', async () => {
  const { resolveLargeConversationPin } = await import('../src/large-conversation-pin.js');
  assert.equal(resolveLargeConversationPin({ mode: ' ON ' }, undefined).mode, 'on');
  assert.equal(resolveLargeConversationPin({ mode: 'Off' }, undefined).mode, 'off');
  assert.equal(resolveLargeConversationPin({ mode: 'on' }, '  ').mode, 'on');
  assert.equal(resolveLargeConversationPin({ mode: 'weird' }, undefined).mode, 'shadow');
});
