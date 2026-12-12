// switchThreshold 1.0 (Codex 계정을 100%까지 쓰는 운영 설정)의 경계를 고정한다.
// 99%대 계정은 계속 선택되고, 100% 또는 한도 도달 429면 즉시 다음 계정으로 넘어가야 한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const FULL = 1.0;

function codexAccount(name, priority) {
  return {
    name,
    provider: 'codex',
    type: 'oauth',
    accessToken: `access-${name}`,
    accountId: `workspace-${name}`,
    expiresAt: Date.now() + 3_600_000,
    priority,
  };
}

function usageHeaders(percent) {
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  return {
    'x-codex-primary-used-percent': String(percent),
    'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-at': reset,
  };
}

function measuredManager(firstPercent) {
  const manager = new AccountManager([codexAccount('a', 0), codexAccount('b', 1)], FULL);
  manager.updateQuota(0, usageHeaders(firstPercent));
  manager.updateQuota(1, usageHeaders(10));
  return manager;
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  return new Promise(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

test('threshold 1.0 keeps routing to a Codex account at 99.x% usage', () => {
  for (const percent of [99, 99.9]) {
    const manager = measuredManager(percent);
    assert.equal(manager.isExhausted(0), false, `${percent}% must not count as exhausted`);
    assert.equal(manager.getActiveAccount()?.name, 'a', `${percent}% account must stay selected`);
  }
});

test('threshold 1.0 skips a Codex account that reports 100% usage', () => {
  const manager = measuredManager(100);
  assert.equal(manager.isExhausted(0), true);
  assert.equal(manager.getActiveAccount()?.name, 'b');
});

test('threshold 1.0 treats a reached-type header as exhaustion even below 100%', () => {
  const manager = measuredManager(99);
  manager.updateQuota(0, { ...usageHeaders(99), 'x-codex-rate-limit-reached-type': 'rate_limit_reached' });
  assert.equal(manager.isExhausted(0), true);
  manager.updateQuota(0, usageHeaders(99));
  assert.equal(manager.isExhausted(0), false, 'a 99% response without the header is not exhaustion');
});

test('threshold 1.0 reports the configured value in status', () => {
  assert.equal(measuredManager(50).getStatus().switchThreshold, FULL);
});

test('threshold 1.0 fails a 99% Codex account over immediately on a limit-reached 429', async () => {
  const routed = [];
  const upstream = http.createServer((req, res) => {
    routed.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer access-a') {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '60',
        // 99%로 보고해 한도 도달 헤더만이 소진 판정의 근거가 되게 한다.
        ...usageHeaders(99),
        'x-codex-rate-limit-reached-type': 'rate_limit_reached',
      });
      res.end(JSON.stringify({ error: { message: 'usage limit reached' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', ...usageHeaders(11) });
    res.end(JSON.stringify({ id: 'response-b', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const upstreamPort = await listen(upstream);
  const manager = measuredManager(99);
  const proxy = createProxyServer(manager, {
    provider: 'codex',
    switchThreshold: FULL,
    proxy: { apiKey: 'local-proxy-key' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    codexUsageRefresh: false,
  });
  const proxyPort = await listen(proxy);

  try {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/codex/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6', input: [] }),
    });
    const body = await response.json();

    assert.equal(response.status, 200);
    assert.equal(body.id, 'response-b');
    assert.deepEqual(routed, ['Bearer access-a', 'Bearer access-b']);
    assert.equal(manager.accounts[0].quota.unified5h, 0.99);
    assert.equal(manager.isExhausted(0), true);
    assert.ok(manager.accounts[0].rateLimitedUntil > Date.now(), 'exhausted account must be throttled');
  } finally {
    await Promise.all([closeServer(proxy), closeServer(upstream)]);
  }
});
