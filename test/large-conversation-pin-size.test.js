import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import {
  PENDING, acquire, capHome, fleet, fleetOn, fleetWarming, listen, makeAccounts, measureAll, settledWithin,
} from './helpers/pin-fixtures.js';

// A switch left in the shell must not override the config-driven scenarios.
delete process.env.TEAMCLAUDE_PIN_LARGE;

// Size memory vs side requests (docs/specs/2026-12-25-large-conversation-pin-size-memory.md)
//
// Claude Code sends small side requests (no cache, 1k to 26k tokens) on the SAME
// affinity key as the conversation. Their usage must not shrink the remembered
// size, and they must not wait for the home themselves. The request body's byte
// length tells them apart: a body under minTokens × 1.5 bytes almost never
// carries a prompt of minTokens tokens (the spec names the exceptions).

const BIG_BODY = 450_000; // bytes; prompts of 100k tokens or more were estimated at about 200 kB or more
const SIDE_BODY = 5_000;

function acquireSized(am, key, bodyBytes) {
  return am.acquireAccountRouted(null, 1000, null, key, 'm', null, null, bodyBytes);
}

test('on: a big conversation still waits for its home after a side request on the same key', async () => {
  const { am, pins } = fleetOn(2);
  const key = {};
  am.notePromptTokens(key, 150_000, BIG_BODY);
  am.notePromptTokens(key, 2_000, SIDE_BODY); // the side request's response
  const home = capHome(am, key);
  const waiting = acquireSized(am, key, BIG_BODY);
  assert.equal(await settledWithin(waiting), PENDING, 'does not spill at once');
  am.releaseAccount(home);
  assert.equal((await waiting).via, 'pinned');
  assert.equal(pins.length, 1);
  assert.equal(pins[0].outcome, 'home');
  assert.equal(pins[0].tokens, 150_000, 'the Pin line carries the remembered size');
});

test('on: a side request spills while the big one waits; its usage neither shrinks the size nor moves the home', async () => {
  const { am, pins } = fleetOn(3);
  const key = {};
  am.notePromptTokens(key, 150_000, BIG_BODY);
  const home = capHome(am, key);
  const big = acquireSized(am, key, BIG_BODY);
  assert.equal(await settledWithin(big), PENDING);
  const side = await settledWithin(acquireSized(am, key, SIDE_BODY));
  assert.notEqual(side, PENDING, 'a side request does not wait for the home');
  assert.equal(side.via, 'spill');
  assert.equal(am._affinity.get(key), home, 'the spill leaves the home where it was');
  am.notePromptTokens(key, 1_400, SIDE_BODY);
  assert.equal(am._promptTokens.get(key), 150_000);
  assert.equal(await settledWithin(big), PENDING, 'the big request is still waiting');
  am.releaseAccount(home);
  assert.equal((await big).via, 'pinned');
  assert.deepEqual(pins.map(p => p.outcome), ['home']);
});

test('on: the small-body bound is minTokens × 1.5 bytes, and an unknown size is never small', async () => {
  const run = async (pin, bodyBytes) => {
    const { am } = fleetOn(2, pin);
    const key = {};
    am.notePromptTokens(key, 150_000);
    const home = capHome(am, key);
    const p = bodyBytes === 'omitted' ? acquire(am, key) : acquireSized(am, key, bodyBytes);
    const waited = (await settledWithin(p)) === PENDING;
    am.releaseAccount(home);
    await p;
    return waited;
  };
  assert.equal(await run({}, 149_999), false, 'one byte under the bound is small');
  assert.equal(await run({}, 150_000), true, 'the bound itself is not');
  assert.equal(await run({}, null), true);
  assert.equal(await run({}, undefined), true);
  assert.equal(await run({}, 'omitted'), true, 'a caller that passes no size keeps the old behaviour');
  // The bound moves with minTokens.
  assert.equal(await run({ minTokens: 10_000 }, 14_999), false);
  assert.equal(await run({ minTokens: 10_000 }, 15_000), true);
});

test('on: a small body is not a pin candidate, so a full queue reports nothing for it', async () => {
  const { am, pins } = fleetOn(2);
  am.maxQueueDepth = 0;
  const key = {};
  am.notePromptTokens(key, 150_000, BIG_BODY);
  capHome(am, key, 0);
  const got = await settledWithin(acquireSized(am, key, SIDE_BODY));
  assert.notEqual(got, PENDING);
  assert.equal(got.via, 'spill');
  assert.equal(pins.length, 0);
});

test('size memory: a small body can raise it but not lower it; a body at the bound, or of unknown size, overwrites', () => {
  const { am } = fleetOn(1);
  const key = {};
  const size = () => am._promptTokens.get(key);
  am.notePromptTokens(key, 5_000, 20_000);
  assert.equal(size(), 5_000, 'the first value is taken as it is');
  am.notePromptTokens(key, 9_000, 30_000);
  assert.equal(size(), 9_000, 'a small body raises it');
  am.notePromptTokens(key, 1_400, 5_000);
  assert.equal(size(), 9_000, 'and does not lower it, whether or not the size is under minTokens');
  am.notePromptTokens(key, 900_000, 2_700_000);
  assert.equal(size(), 900_000);
  am.notePromptTokens(key, 1_400, 5_000);
  assert.equal(size(), 900_000, 'a small body does not lower it');
  am.notePromptTokens(key, 140_000, 149_999);
  assert.equal(size(), 900_000, 'not even one byte under the bound');
  am.notePromptTokens(key, 60_000, 150_000);
  assert.equal(size(), 60_000, 'a body at the bound lowers it (a compacted conversation)');
  am.notePromptTokens(key, 80_000, 149_999);
  assert.equal(size(), 80_000);
  am.notePromptTokens(key, 700);
  assert.equal(size(), 700, 'without a body size it overwrites as before');
  am.notePromptTokens(key, 0, 2_700_000);
  am.notePromptTokens(key, Number.NaN, 2_700_000);
  assert.equal(size(), 700, 'non-positive and non-finite sizes are still ignored');
  const off = fleetOn(1, { mode: 'off' }).am;
  off.notePromptTokens(key, 150_000, BIG_BODY);
  assert.equal(off._promptTokens.get(key), undefined, 'mode off records nothing');
});

test('on+warmup: after a side request a big conversation keeps its free home, and a side request never waits', async () => {
  const { am, pins } = fleetWarming();
  const key = {};
  am.notePromptTokens(key, 150_000, BIG_BODY);
  am.notePromptTokens(key, 1_400, SIDE_BODY);
  am._affinity.set(key, am.accounts[1]);
  const got = await acquireSized(am, key, BIG_BODY);
  assert.equal(got.via, 'home');
  assert.equal(got.account, am.accounts[1]);
  // The home is now at its cap: a side request goes elsewhere at once.
  const side = await settledWithin(acquireSized(am, key, SIDE_BODY));
  assert.notEqual(side, PENDING);
  assert.notEqual(side.account, am.accounts[1]);
  assert.equal(am._affinity.get(key), am.accounts[1], 'and the home stays');
  assert.equal(pins.length, 0);
});

test('shadow: big follows the remembered size, so a side spill of a big conversation is recorded as big', async () => {
  const { am, records } = fleet(2);
  const key = {};
  am.notePromptTokens(key, 150_000, BIG_BODY);
  am.notePromptTokens(key, 1_400, SIDE_BODY);
  const first = await acquire(am, key);
  const spill = await acquireSized(am, key, SIDE_BODY);
  assert.equal(spill.via, 'spill');
  am.releaseAccount(first.account);
  assert.equal(records.length, 1);
  assert.equal(records[0].tokens, 150_000);
  assert.equal(records[0].big, true);
});

const sizedBody = (textBytes, extra = []) => JSON.stringify({
  model: 'm', stream: true,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(textBytes) }, ...extra] }],
});
const imageBlock = bytes => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(bytes) } });
const BIG = { body: sizedBody(600_000), tokens: 200_000 };
const SIDE = { body: sizedBody(5_000), tokens: 1_400 };
// The largest side request seen on a key that had been big (production, two days): 25.9k tokens.
// Its body bytes were not recorded; 110 kB is this fixture's assumption.
const SIDE_MAX = { body: sizedBody(110_000), tokens: 25_900 };

const routeLines = lines => lines.filter(l => l.includes('[TeamClaude] Route '));
const pinLines = lines => lines.filter(l => l.includes('[TeamClaude] Pin '));

/**
 * Proxy over 2 accounts (cap 1), mode on. The fake upstream answers each
 * request with the prompt size named by its `x-tokens` header (a 400 without
 * usage when `x-status` is set), so body bytes and usage tokens are chosen
 * independently. Runs `steps` one after another on one conversation, lets
 * another conversation fill the home's only slot, then sends `last` (and
 * `then`, once the home is free again). `waited` is read off the overflow
 * queue (a pin waiter appeared before the request was served), not off a
 * timer, so host load cannot flip it. `lines` are the log lines from `last` on.
 */
async function sizedScenario(steps, last, { agent = null, then = null } = {}) {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.headers['x-status']) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end([
        'event: message_start',
        `data: ${JSON.stringify({ type: 'message_start', message: { model: 'm', usage: { input_tokens: Number(req.headers['x-tokens']) } } })}`,
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '', '',
      ].join('\n'));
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
  const call = step => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: {
      'content-type': step.contentType ?? 'application/json',
      'x-claude-code-session-id': sessionId,
      'x-tokens': String(step.tokens),
      ...(step.status ? { 'x-status': String(step.status) } : {}),
      ...(agent ? { 'x-claude-code-agent-id': agent } : {}),
    },
    body: step.body,
  }).then(r => r.arrayBuffer());
  try {
    for (const step of steps) await call(step);
    const homeIndex = Number(/ acct=#(\d+) /.exec(routeLines(lines)[0])[1]);
    const home = am.accounts[homeIndex];
    home.inflight = home.maxConcurrent; // another conversation holds the home's only slot
    const mark = lines.length;
    let waited = null;
    const served = call(last).finally(() => { waited ??= false; });
    while (waited === null) {
      if (am._waiters.some(w => w.pin)) waited = true;
      else await new Promise(r => setTimeout(r, 2));
    }
    am.releaseAccount(home);
    await served;
    if (then) await call(then);
    return { waited, homeIndex, lines: lines.slice(mark) };
  } finally {
    console.log = orig;
    upstream.close();
    proxy.close();
  }
}

test('server on: big → side → big still waits for its home (via=pinned)', async () => {
  const { waited, homeIndex, lines } = await sizedScenario([BIG, SIDE], BIG);
  assert.equal(waited, true, lines.join('\n'));
  const pin = pinLines(lines);
  assert.equal(pin.length, 1, lines.join('\n'));
  assert.match(pin[0], new RegExp(` home=#${homeIndex} tok=200000 wait=\\d+ result=home$`));
  assert.match(routeLines(lines).at(-1), new RegExp(` acct=#${homeIndex} via=pinned held=\\d+$`));
});

test('server on: a run of side requests, or the largest one observed, does not hide the size', async () => {
  for (const steps of [[BIG, ...Array(12).fill(SIDE)], [BIG, SIDE_MAX]]) {
    const { waited, lines } = await sizedScenario(steps, BIG);
    assert.equal(waited, true, lines.join('\n'));
  }
});

test('server on: a side request right after a big one spills at once and leaves the home alone', async () => {
  for (const side of [SIDE, SIDE_MAX]) {
    const { waited, homeIndex, lines } = await sizedScenario([BIG], side, { then: BIG });
    assert.equal(waited, false, lines.join('\n'));
    assert.equal(pinLines(lines).length, 0, 'no Pin line for a request that never waited');
    const routes = routeLines(lines);
    assert.equal(routes.length, 2, lines.join('\n'));
    assert.match(routes[0], / via=spill /);
    assert.doesNotMatch(routes[0], new RegExp(` acct=#${homeIndex} `));
    assert.match(routes[1], new RegExp(` acct=#${homeIndex} via=home `), 'the next big request is back on the home');
  }
});

test('server on: the same holds on a subagent key', async () => {
  const { waited, lines } = await sizedScenario([BIG, SIDE], BIG, { agent: 'fixture-agent' });
  assert.equal(waited, true, lines.join('\n'));
  assert.match(pinLines(lines)[0], / g=[0-9a-f]{8} /, 'the subagent label, not main');
});

test('server on: a conversation shrunk below the bound stops waiting at once; above it, after one response', async () => {
  const below = { body: sizedBody(120_000), tokens: 40_000 };
  assert.equal((await sizedScenario([BIG], below)).waited, false);
  const above = { body: sizedBody(240_000), tokens: 80_000 };
  assert.equal((await sizedScenario([BIG], above)).waited, true, 'its first request waits once: the new size is not known yet');
  assert.equal((await sizedScenario([BIG, above], above)).waited, false, 'that response lowers the remembered size');
});

test('server on: a dense big conversation (2.06 bytes a token) waits', async () => {
  const dense = { body: sizedBody(210_000), tokens: 102_000 };
  assert.equal((await sizedScenario([dense], dense)).waited, true);
});

test('server on: the body is sized in bytes as sent, multi-byte text and image data included', async () => {
  // Korean text is 3 bytes a character in UTF-8: under the bound in characters, over it in bytes.
  const korean = { body: sizedBody(0, [{ type: 'text', text: '가'.repeat(60_000) }]), tokens: 110_000 };
  assert.ok(korean.body.length < 150_000 && Buffer.byteLength(korean.body) >= 150_000, 'fixture: small in characters, big in bytes');
  assert.equal((await sizedScenario([korean], korean)).waited, true, 'a count of characters would call it small');
  // Little text, and only the image data takes the body over the bound.
  const mostlyImage = { body: sizedBody(1_000, [imageBlock(200_000)]), tokens: 110_000 };
  assert.equal((await sizedScenario([mostlyImage], mostlyImage)).waited, true, 'leaving the image data out would call it small');
});

test('server on: image bytes neither make a small conversation big nor hide a big one behind a side request', async () => {
  const smallWithImage = { body: sizedBody(60_000, [imageBlock(3_000_000)]), tokens: 22_000 };
  assert.equal((await sizedScenario([smallWithImage], smallWithImage)).waited, false);
  const bigWithImage = { body: sizedBody(450_000, [imageBlock(3_000_000)]), tokens: 152_000 };
  assert.equal((await sizedScenario([bigWithImage, SIDE], bigWithImage)).waited, true);
});

test('server on: a request that ends in an error without usage changes nothing', async () => {
  const failed = { ...BIG, status: 400 };
  assert.equal((await sizedScenario([BIG, SIDE, failed], BIG)).waited, true);
  assert.equal((await sizedScenario([SIDE, failed], BIG)).waited, false, 'an error does not size the conversation either');
});

test('server on: an unparseable body has unknown size and takes the old path', async () => {
  // Not JSON, so the proxy cannot size it (it may be compressed): it is neither
  // a small body nor does it lose the wait that the remembered size asks for.
  const opaque = { body: 'x'.repeat(64), tokens: 200_000, contentType: 'application/octet-stream' };
  const { waited, lines } = await sizedScenario([opaque], opaque);
  assert.equal(waited, true, lines.join('\n'));
});

test('limit: the request that first crosses minTokens still spills (its size is not known in advance)', async () => {
  const before = { body: sizedBody(285_000), tokens: 95_000 };
  const crossing = { body: sizedBody(330_000), tokens: 110_000 };
  assert.equal((await sizedScenario([before], crossing)).waited, false);
});
