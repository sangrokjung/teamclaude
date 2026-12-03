import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeNetworkError } from '../src/server.js';

test('bare fetch failed surfaces the undici cause code and message', () => {
  const cause = Object.assign(new Error('Connect Timeout Error (attempted address: api.anthropic.com:443, timeout: 10000ms)'), { code: 'UND_ERR_CONNECT_TIMEOUT' });
  const err = new TypeError('fetch failed', { cause });
  assert.equal(
    describeNetworkError(err),
    'fetch failed [cause: UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: api.anthropic.com:443, timeout: 10000ms)]',
  );
});

test('AggregateError with empty message lists per-family codes', () => {
  const agg = new AggregateError([
    Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('connect ENETUNREACH ::1:443'), { code: 'ENETUNREACH' }),
  ], '');
  agg.code = 'ETIMEDOUT';
  const err = new TypeError('fetch failed', { cause: agg });
  assert.equal(
    describeNetworkError(err),
    'fetch failed [cause: ETIMEDOUT <- ETIMEDOUT: connect ETIMEDOUT 1.2.3.4:443 <- ENETUNREACH: connect ENETUNREACH ::1:443]',
  );
});

test('plain errors and non-objects stay short and never throw', () => {
  assert.equal(describeNetworkError(new Error('boom')), 'boom');
  assert.equal(describeNetworkError(undefined), 'undefined');
  const loop = new Error('loop'); loop.cause = loop;
  assert.equal(describeNetworkError(loop), 'loop');
});
