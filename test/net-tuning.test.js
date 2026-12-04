import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { applyConnectAttemptTimeout, resolveConnectAttemptTimeoutMs, DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS } from '../src/net-tuning.js';

test('default raises Node\'s 250ms per-family attempt budget', () => {
  assert.equal(resolveConnectAttemptTimeoutMs({}), DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS);
  assert.ok(DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS > 250);
});

test('env override accepts sane integers and ignores junk', () => {
  const k = 'TEAMCLAUDE_CONNECT_ATTEMPT_TIMEOUT_MS';
  assert.equal(resolveConnectAttemptTimeoutMs({ [k]: '4000' }), 4000);
  for (const bad of ['abc', '5', '-1', '1.5', '999999']) {
    assert.equal(resolveConnectAttemptTimeoutMs({ [k]: bad }), DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS, bad);
  }
});

test('apply sets the process-wide net default', () => {
  const before = net.getDefaultAutoSelectFamilyAttemptTimeout();
  try {
    assert.equal(applyConnectAttemptTimeout({ TEAMCLAUDE_CONNECT_ATTEMPT_TIMEOUT_MS: '3000' }), 3000);
    assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), 3000);
  } finally {
    net.setDefaultAutoSelectFamilyAttemptTimeout(before);
  }
});
