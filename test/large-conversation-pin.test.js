import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const HOUR = 3600_000;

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
