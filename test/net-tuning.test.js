import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { applyConnectAttemptTimeout, resolveConnectAttemptTimeoutMs, DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS } from '../src/net-tuning.js';

const K = 'TEAMCLAUDE_CONNECT_ATTEMPT_TIMEOUT_MS';
const hasSetter = typeof net.setDefaultAutoSelectFamilyAttemptTimeout === 'function';

test('default is exactly 2500ms', () => {
  assert.equal(DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS, 2500);
  assert.equal(resolveConnectAttemptTimeoutMs({}), 2500);
});

test('env override accepts sane integers and ignores junk', () => {
  assert.equal(resolveConnectAttemptTimeoutMs({ [K]: '4000' }), 4000);
  for (const bad of ['abc', '5', '-1', '1.5', '999999']) {
    assert.equal(resolveConnectAttemptTimeoutMs({ [K]: bad }), 2500, bad);
  }
});

test('runtime without the setter keeps starting (returns null, warns once)', () => {
  const warnings = [];
  assert.equal(applyConnectAttemptTimeout({}, {}, { warn: m => warnings.push(m) }), null);
  assert.equal(warnings.length, 1);
});

test('serverCommand applies the tuning before anything else', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /async function serverCommand\(\) \{\n  if \(isDaemonOutput\(\)\) installTimestampedConsole\(\);\n  applyConnectAttemptTimeout\(\);/);
});

// Reproduces the 2026-12-03/04 hub failure shape: IPv4 first, an IPv6 address
// that fails instantly, and an event loop busy for longer than the attempt
// budget right after connect(). With Node's 250ms the IPv4 attempt is
// abandoned → AggregateError ETIMEDOUT; with 2500ms it connects.
function connectWhileBusy(attemptTimeoutMs, busyMs) {
  return new Promise((resolve) => {
    const server = net.createServer(sock => sock.end()).listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const lookup = (_host, _opts, cb) => cb(null, [
        { address: '127.0.0.1', family: 4 },
        { address: '100::1', family: 6 },
      ]);
      const sock = net.connect({ host: 'hub.test', port, lookup, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: attemptTimeoutMs });
      const done = (result) => { sock.destroy(); server.close(); resolve(result); };
      sock.once('connect', () => done('connected'));
      sock.once('error', err => done(err.code || err.name));
      const until = Date.now() + busyMs;
      while (Date.now() < until) { /* simulate a busy hub event loop */ }
    });
  });
}

test('busy event loop: 250ms budget fails like production, 2500ms connects', { skip: !hasSetter }, async () => {
  assert.equal(await connectWhileBusy(250, 600), 'ETIMEDOUT');
  assert.equal(await connectWhileBusy(2500, 600), 'connected');
});
