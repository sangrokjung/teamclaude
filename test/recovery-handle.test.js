// v2 recovery markers: per-launch handle, no routing pin, rotation attributed
// to the account that actually failed (docs/specs/2026-12-01-recovery-handle-attribution.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import {
  buildClaudeRecoveryEnv,
  newClaudeRecoveryHandle,
  parseClaudeRecoveryAccount,
  parseClaudeRecoveryMarker,
} from '../src/claude-auth.js';
import { RecoveryLedger } from '../src/recovery-ledger.js';
import { createProxyServer } from '../src/server.js';

const MODEL = 'claude-sonnet-4-6';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function close(server) {
  if (!server.listening) return;
  server.closeAllConnections?.();
  server.close();
  await once(server, 'close');
}

function v2Token(accountUuid, handle = newClaudeRecoveryHandle()) {
  return buildClaudeRecoveryEnv(
    { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
    accountUuid,
    handle,
  ).CLAUDE_CODE_OAUTH_TOKEN;
}

function makeManager(names) {
  const reset = String(Math.floor((Date.now() + 60 * 60 * 1000) / 1000));
  const manager = new AccountManager(names.map((name, priority) => ({
    name: `account-${name}`,
    accountUuid: `uuid-${name}`,
    type: 'oauth',
    accessToken: `fixture-${name}`,
    expiresAt: Date.now() + 60 * 60 * 1000,
    priority,
  })), 0.98, 0, 1);
  names.forEach((_, index) => manager.updateQuota(index, {
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-5h-reset': reset,
  }));
  manager.currentIndex = 0;
  return { manager, reset };
}

// Upstream fixture: `behavior[fixture-x]` chooses the reply for that account.
async function startUpstream(t, behavior = {}) {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    seen.push(auth);
    const reply = behavior[auth?.replace(/^Bearer /, '')] ?? 'ok';
    if (reply === 'exhausted') {
      res.writeHead(429, {
        'content-type': 'application/json',
        'anthropic-ratelimit-unified-status': 'rejected',
        'anthropic-ratelimit-unified-5h-utilization': '1.0',
        'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600),
        'retry-after': '60',
      });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  const port = await listen(upstream);
  t.after(() => close(upstream));
  return { port, seen };
}

async function startProxy(t, manager, upstreamPort, extra = {}) {
  const proxy = createProxyServer(manager, {
    provider: 'anthropic',
    proxy: { apiKey: 'fixture-proxy-key' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    continuityMode: false,
    overflowQueueTimeoutMs: 0,
    ...extra,
  });
  const port = await listen(proxy);
  t.after(() => close(proxy));
  return port;
}

function sendMessage(port, token) {
  return fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
  });
}

async function rotate(port, token) {
  const response = await fetch(`http://127.0.0.1:${port}/teamclaude/rotate`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'x-api-key': 'fixture-proxy-key' },
  });
  return { status: response.status, body: await response.json() };
}

test('v2 markers parse, v1 stays handle-free, malformed handles are rejected', () => {
  const handle = newClaudeRecoveryHandle();
  assert.match(handle, /^[A-Za-z0-9_-]{22}$/);
  const token = v2Token('uuid-a', handle);
  assert.deepEqual(parseClaudeRecoveryMarker(`Bearer ${token}`), { accountUuid: 'uuid-a', handle });
  assert.equal(parseClaudeRecoveryAccount(`Bearer ${token}`), 'uuid-a');
  const v1 = buildClaudeRecoveryEnv({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' }, 'uuid-a')
    .CLAUDE_CODE_OAUTH_TOKEN;
  assert.deepEqual(parseClaudeRecoveryMarker(`Bearer ${v1}`), { accountUuid: 'uuid-a', handle: null });
  for (const bad of [`${v1}.`, `${v1}.short`, `${v1}.${handle}x`, `${v1}.${handle.slice(1)}!`, `${v1}.${handle}.${handle}`]) {
    assert.equal(parseClaudeRecoveryMarker(`Bearer ${bad}`), null, bad);
  }
  assert.throws(() => buildClaudeRecoveryEnv(
    { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' }, 'uuid-a', 'not-a-handle',
  ), /malformed/);
});

test('recovery ledger: only a failure status on a known account is rotatable', () => {
  let now = 1_000;
  const ledger = new RecoveryLedger({ maxEntries: 2, ttlMs: 100, now: () => now });
  ledger.record('h1', 'uuid-b', 429);
  assert.equal(ledger.failedAccountUuid('h1'), 'uuid-b');
  for (const status of [401, 402, 403]) {
    ledger.record('h1', 'uuid-b', status);
    assert.equal(ledger.failedAccountUuid('h1'), 'uuid-b');
  }
  ledger.record('h1', 'uuid-c', 200);
  assert.equal(ledger.failedAccountUuid('h1'), null, 'a later success clears attribution');
  ledger.record('h1', 'uuid-c', 0);
  assert.equal(ledger.failedAccountUuid('h1'), null, 'a transport error is not attributable');
  ledger.record('h1', 'uuid-b', 429);
  now += 101;
  assert.equal(ledger.failedAccountUuid('h1'), null, 'expired');
  ledger.record('h1', 'uuid-a', 429);
  ledger.record('h2', 'uuid-a', 429);
  ledger.record('h3', 'uuid-a', 429);
  assert.equal(ledger.size, 2);
  assert.equal(ledger.failedAccountUuid('h1'), null, 'oldest evicted at the cap');
  assert.equal(ledger.failedAccountUuid('h3'), 'uuid-a');
  ledger.forget('h3');
  assert.equal(ledger.failedAccountUuid('h3'), null);
});

test('status advertises v2 support only to the identity caller', async t => {
  const { manager } = makeManager(['a']);
  const upstream = await startUpstream(t);
  const port = await startProxy(t, manager, upstream.port);
  const withIdentity = await (await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
    headers: { 'x-api-key': 'fixture-proxy-key', 'x-teamcodex-status-identity': '1' },
  })).json();
  assert.equal(withIdentity.recoveryHandles, 1);
  const plain = await (await fetch(`http://127.0.0.1:${port}/teamclaude/status`)).json();
  assert.equal('recoveryHandles' in plain, false);
});

test('a v2 marker whose account is capped is served by the free account at once', async t => {
  const { manager } = makeManager(['a', 'b']);
  const held = await manager.acquireAccount(null, 0, null, null, MODEL);
  assert.equal(held.accountUuid, 'uuid-a');
  t.after(() => manager.releaseAccount(held));
  const upstream = await startUpstream(t);
  const port = await startProxy(t, manager, upstream.port);

  const started = Date.now();
  const response = await sendMessage(port, v2Token('uuid-a'));
  assert.equal(response.status, 200);
  assert.ok(Date.now() - started < 2_000);
  assert.deepEqual(upstream.seen, ['Bearer fixture-b']);
});

test('a queued v2 request takes whichever account frees first', async t => {
  const { manager } = makeManager(['a', 'b']);
  const heldA = await manager.acquireAccount(null, 0, null, null, MODEL);
  const heldB = await manager.acquireAccount(null, 0, null, null, MODEL);
  assert.deepEqual([heldA.accountUuid, heldB.accountUuid], ['uuid-a', 'uuid-b']);
  t.after(() => manager.releaseAccount(heldA));
  const upstream = await startUpstream(t);
  const port = await startProxy(t, manager, upstream.port, { overflowQueueTimeoutMs: 5_000 });

  const pending = sendMessage(port, v2Token('uuid-a'));
  // Let the request reach the overflow queue, then free only B.
  for (let i = 0; i < 100 && manager._waiters.length === 0; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(manager._waiters.length, 1);
  manager.releaseAccount(heldB);
  const response = await pending;
  assert.equal(response.status, 200);
  assert.deepEqual(upstream.seen, ['Bearer fixture-b']);
});

test('rotate abandons the account that actually failed, not the marker account', async t => {
  const { manager } = makeManager(['a', 'b', 'c']);
  // A busy, B answers with an exhaustion 429, C is idle but lower priority.
  const held = await manager.acquireAccount(null, 0, null, null, MODEL);
  assert.equal(held.accountUuid, 'uuid-a');
  const upstream = await startUpstream(t, { 'fixture-b': 'exhausted', 'fixture-c': 'exhausted' });
  const port = await startProxy(t, manager, upstream.port);
  const handle = newClaudeRecoveryHandle();
  const token = v2Token('uuid-a', handle);

  const response = await sendMessage(port, token);
  assert.equal(response.status, 429);
  const lastTried = upstream.seen.at(-1).replace('Bearer fixture-', 'uuid-');
  manager.releaseAccount(held);

  const first = await rotate(port, token);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.rotated, true);
  assert.equal(first.body.handle, handle);
  assert.equal(first.body.previousAccountUuid, lastTried);
  assert.notEqual(first.body.previousAccountUuid, 'uuid-a');
  assert.notEqual(first.body.currentAccountUuid, lastTried);

  const again = await rotate(port, token);
  assert.equal(again.status, 409, 'one failure rotates at most once');
  assert.equal(again.body.error.type, 'attribution_unknown');
});

test('rotate refuses without an attributable failure and leaves the account alone', async t => {
  const { manager } = makeManager(['a', 'b']);
  const upstream = await startUpstream(t);
  const port = await startProxy(t, manager, upstream.port);
  const token = v2Token('uuid-a');

  const none = await rotate(port, token);
  assert.equal(none.status, 409);
  assert.equal(none.body.error.type, 'attribution_unknown');
  assert.equal(manager.currentIndex, 0);

  assert.equal((await sendMessage(port, token)).status, 200);
  const afterSuccess = await rotate(port, token);
  assert.equal(afterSuccess.status, 409);
  assert.equal(afterSuccess.body.error.type, 'attribution_unknown');
  assert.equal(manager.currentIndex, 0);
});

test('a v1 marker keeps rotating away from its own account', async t => {
  const { manager } = makeManager(['a', 'b']);
  const upstream = await startUpstream(t);
  const port = await startProxy(t, manager, upstream.port);
  const v1 = buildClaudeRecoveryEnv({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' }, 'uuid-a')
    .CLAUDE_CODE_OAUTH_TOKEN;
  const result = await rotate(port, v1);
  assert.equal(result.status, 200);
  assert.equal(result.body.previousAccountUuid, 'uuid-a');
  assert.equal(result.body.currentAccountUuid, 'uuid-b');
  assert.equal('handle' in result.body, false);
});

test('a malformed v2 marker is rejected before routing', async t => {
  const { manager } = makeManager(['a']);
  const upstream = await startUpstream(t);
  const port = await startProxy(t, manager, upstream.port);
  const response = await sendMessage(port, `${v2Token('uuid-a')}x`);
  assert.equal(response.status, 403);
  assert.deepEqual(upstream.seen, []);
});
