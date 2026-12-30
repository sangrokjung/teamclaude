import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { buildClaudeRecoveryEnv } from '../src/claude-auth.js';

const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));

function malformedRecoveryHeaders() {
  const marker = 'teamclaude-local-recovery:';
  return [
    `Bearer ${marker}`,
    `Bearer ${marker}***`,
    `bearer ${marker}YQ==`,
    `Bearer   ${marker}bad`,
    `Bearer\t${marker}bad`,
    `Basic unrelated, Bearer ${marker}bad`,
  ];
}

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

async function unusedPort() {
  const holder = http.createServer();
  const port = await listen(holder);
  await close(holder);
  return port;
}

async function waitUntil(check, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  throw new Error(message);
}

async function status(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/teamclaude/status`);
    return response.ok ? response : null;
  } catch {
    return null;
  }
}

async function readState(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function externalIPv4() {
  return Object.values(networkInterfaces())
    .flat()
    .find(address => address
      && (address.family === 'IPv4' || address.family === 4)
      && !address.internal)?.address;
}

function request({ host = '127.0.0.1', port, path, method = 'GET', headers, body, agent }) {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ host, port, path, method, headers, agent }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString(),
      }));
      res.once('error', reject);
    });
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

async function stopChild(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await Promise.race([exited, delay(6500)]);
  if (child.exitCode == null && child.signalCode == null) {
    child.kill('SIGKILL');
    await once(child, 'exit');
  }
}

test('deployment drain requires proxy authentication and keeps lifecycle identity private', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-deployment-drain-auth-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [{ name: 'api-test', type: 'apikey', apiKey: 'test-api-key' }],
  }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  const child = spawn(process.execPath, [entry, 'server'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const publicStatus = await fetch(`http://127.0.0.1:${port}/teamclaude/status`);
    const publicBody = await publicStatus.json();
    assert.equal('lifecycleId' in publicBody, false);

    const internalStatus = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
      headers: {
        'x-api-key': 'tc-test',
        'x-teamcodex-status-identity': '1',
      },
    });
    const internalBody = await internalStatus.json();
    assert.equal(typeof internalBody.lifecycleId, 'string');

    const lifecycleOnly = await fetch(`http://127.0.0.1:${port}/teamclaude/deployment/drain`, {
      method: 'POST',
      headers: { 'x-teamcodex-lifecycle-id': internalBody.lifecycleId },
    });
    assert.equal(lifecycleOnly.status, 403);

    const authenticated = await fetch(`http://127.0.0.1:${port}/teamclaude/deployment/drain`, {
      method: 'POST',
      headers: {
        'x-api-key': 'tc-test',
        'x-teamcodex-lifecycle-id': internalBody.lifecycleId,
      },
    });
    assert.equal(authenticated.status, 200);
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('proxy worker crash keeps the listener reachable and replacement serves the next request', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-supervisor-'));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'config.server.json');
  const port = await unusedPort();
  let upstreamHits = 0;
  let upstreamBody = null;
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    upstreamHits += 1;
    upstreamBody = JSON.parse(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [{ type: 'text', text: 'continued' }] }));
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    accounts: [{ name: 'api-test', type: 'apikey', apiKey: 'test-api-key' }],
  }));

  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const initial = await waitUntil(
      () => readState(statePath),
      'server state was not written',
    );
    assert.equal(initial.pid, child.pid);
    assert.ok(
      Number.isInteger(initial.workerPid),
      'server state must expose a supervised worker PID so a worker crash is distinguishable from a full proxy stop',
    );

    process.kill(initial.workerPid, 'SIGKILL');
    const payload = { model: 'test-model', messages: [{ role: 'user', content: 'continue' }] };
    const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    assert.ok(response.status === 200 || response.status === 502,
      'a crash before dispatch may recover transparently; after dispatch it must fail without replay');
    const responseBody = await response.json();
    if (response.status === 200) {
      assert.equal(responseBody.content[0].text, 'continued');
    } else {
      assert.equal(responseBody.error.type, 'proxy_error');
    }
    const hitsBeforeFollowUp = upstreamHits;
    assert.ok(hitsBeforeFollowUp <= 1,
      'the supervisor must not deliver the original POST upstream more than once');
    await waitUntil(
      () => !isPidAlive(initial.workerPid),
      'crashed worker remained alive',
    );

    const recovered = await waitUntil(async () => {
      const next = await readState(statePath);
      return next?.workerPid !== initial.workerPid ? next : null;
    }, 'replacement worker was not recorded');
    assert.equal(recovered.pid, child.pid);
    assert.ok(isPidAlive(recovered.workerPid));

    if (response.status === 502) {
      const nextResponse = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(nextResponse.status, 200);
      assert.equal((await nextResponse.json()).content[0].text, 'continued');
      assert.equal(upstreamHits, hitsBeforeFollowUp + 1,
        'only the explicit follow-up may create another upstream request');
    } else {
      assert.equal(upstreamHits, 1);
    }
    assert.deepEqual(upstreamBody, payload);
    assert.equal(child.exitCode, null, 'the supervisor process must survive a worker crash');
  } finally {
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('cleanly exited proxy worker restarts without closing the public listener', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-supervisor-clean-exit-'));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'config.server.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [{ name: 'api-test', type: 'apikey', apiKey: 'test-api-key' }],
  }));

  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const initial = await waitUntil(() => readState(statePath), 'server state was not written');

    process.kill(initial.workerPid, 'SIGINT');
    await waitUntil(
      () => !isPidAlive(initial.workerPid),
      'cleanly exited worker remained alive',
    );

    const response = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200,
      'the supervisor listener must hold requests while a cleanly exited worker is replaced');

    const recovered = await waitUntil(async () => {
      const next = await readState(statePath);
      return next?.workerPid !== initial.workerPid ? next : null;
    }, 'replacement worker was not recorded');
    assert.equal(recovered.pid, child.pid);
    assert.ok(isPidAlive(recovered.workerPid));
    assert.equal(child.exitCode, null,
      'the supervisor process must survive a clean worker exit');
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('unresponsive proxy worker is replaced while the public listener stays available', { timeout: 15000 }, async t => {
  if (process.platform === 'win32') {
    t.skip('SIGSTOP is not available on Windows');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-supervisor-health-'));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'config.server.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    workerHealthIntervalMs: 50,
    workerHealthTimeoutMs: 100,
    workerHealthFailureThreshold: 2,
    accounts: [{ name: 'api-test', type: 'apikey', apiKey: 'test-api-key' }],
  }));

  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stoppedWorkerPid = null;

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const initial = await waitUntil(() => readState(statePath), 'server state was not written');
    stoppedWorkerPid = initial.workerPid;
    process.kill(stoppedWorkerPid, 'SIGSTOP');

    const response = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200,
      'the supervisor must recover a hung worker before Claude Code exhausts its retries');

    const recovered = await waitUntil(async () => {
      const next = await readState(statePath);
      return next?.workerPid !== stoppedWorkerPid ? next : null;
    }, 'unresponsive worker was not replaced');
    assert.ok(isPidAlive(recovered.workerPid));
    assert.equal(child.exitCode, null, 'the public listener must survive worker recovery');
  } finally {
    if (stoppedWorkerPid && isPidAlive(stoppedWorkerPid)) {
      try { process.kill(stoppedWorkerPid, 'SIGKILL'); } catch {}
    }
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor strips request headers nominated by Connection before worker forwarding', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-supervisor-hop-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  let receivedHeaders;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      receivedHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    accounts: [{ name: 'primary', type: 'apikey', apiKey: 'placeholder' }],
  }));

  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const response = await request({
      port,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        connection: 'x-hop-marker',
        'content-type': 'application/json',
        'x-hop-marker': 'must-not-forward',
      },
      body: '{}',
    });
    assert.equal(response.status, 200);
    assert.equal(receivedHeaders['x-hop-marker'], undefined);
  } finally {
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor preserves proxy API-key authentication for remote clients', { timeout: 15000 }, async t => {
  const host = externalIPv4();
  if (!host) {
    t.skip('no non-loopback IPv4 interface is available');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-supervisor-auth-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-remote-auth', bindHosts: ['127.0.0.1', host], allowLanBind: true },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [{ name: 'operator@example.test', type: 'apikey', apiKey: 'test-api-key' }],
  }));

  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    // The supervisor itself advertises v2 recovery markers on status.
    const local = await request({ host: '127.0.0.1', port, path: '/teamclaude/status' });
    assert.equal(local.status, 200);
    assert.equal(local.headers['x-teamclaude-recovery-handles'], '1');
    const unauthenticated = await request({
      host,
      port,
      path: '/teamclaude/status',
    });
    assert.equal(unauthenticated.status, 401);
    assert.equal(JSON.parse(unauthenticated.body).error.type, 'authentication_error');
    assert.equal(unauthenticated.headers['x-teamcodex-active-requests'], undefined);
    assert.equal(unauthenticated.headers['x-teamcodex-source-hash'], undefined);
    assert.equal(unauthenticated.headers['x-teamcodex-deployment-draining'], undefined);
    assert.equal(unauthenticated.headers['x-teamclaude-recovery-handles'], undefined);

    const slowUnauthenticated = await new Promise((resolve, reject) => {
      let resolved = false;
      const pending = http.request({
        host,
        port,
        path: '/v1/messages',
        method: 'POST',
        headers: { 'transfer-encoding': 'chunked' },
      }, response => {
        response.resume();
        response.once('end', () => {
          resolved = true;
          resolve({
            status: response.statusCode,
            connection: response.headers.connection,
          });
        });
      });
      pending.once('error', err => {
        if (!resolved) reject(err);
      });
      pending.write('1');
    });
    assert.deepEqual(slowUnauthenticated, { status: 401, connection: 'close' });

    const authenticated = await request({
      host,
      port,
      path: '/teamclaude/status',
      headers: { 'x-api-key': 'tc-remote-auth' },
    });
    assert.equal(authenticated.status, 200);
    const authenticatedBody = JSON.parse(authenticated.body);
    assert.equal(authenticatedBody.accounts.length, 1);
    assert.equal('currentAccount' in authenticatedBody, false);
    assert.equal('name' in authenticatedBody.accounts[0], false);
    assert.doesNotMatch(authenticated.body, /operator@example\.test/);

    const spoofedIdentity = await request({
      host,
      port,
      path: '/teamclaude/status',
      headers: {
        'x-api-key': 'tc-remote-auth',
        'x-teamcodex-status-identity': '1',
      },
    });
    const spoofedIdentityBody = JSON.parse(spoofedIdentity.body);
    assert.equal(spoofedIdentity.status, 200);
    assert.equal('lifecycleId' in spoofedIdentityBody, false);
    assert.equal('currentAccountUuid' in spoofedIdentityBody, false);
    assert.equal('accountUuid' in spoofedIdentityBody.accounts[0], false);
    assert.equal('currentAccount' in spoofedIdentityBody, false);
    assert.equal('name' in spoofedIdentityBody.accounts[0], false);
    assert.doesNotMatch(spoofedIdentity.body, /operator@example\.test/);

    const nominatedIdentity = await request({
      host,
      port,
      path: '/teamclaude/status',
      headers: {
        connection: 'x-teamcodex-status-identity',
        'x-api-key': 'tc-remote-auth',
        'x-teamcodex-status-identity': '1',
      },
    });
    const nominatedIdentityBody = JSON.parse(nominatedIdentity.body);
    assert.equal(nominatedIdentity.status, 200);
    assert.equal('lifecycleId' in nominatedIdentityBody, false);
    assert.equal('currentAccountUuid' in nominatedIdentityBody, false);
    assert.equal('accountUuid' in nominatedIdentityBody.accounts[0], false);
    assert.equal('currentAccount' in nominatedIdentityBody, false);
    assert.equal('name' in nominatedIdentityBody.accounts[0], false);
    assert.doesNotMatch(nominatedIdentity.body, /operator@example\.test/);
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor rejects remote account rotation even with a valid proxy API key', {
  timeout: 15000,
}, async t => {
  const host = externalIPv4();
  if (!host) {
    t.skip('no non-loopback IPv4 interface is available');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-supervisor-rotate-auth-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-remote-rotate', bindHosts: ['127.0.0.1', host], allowLanBind: true },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [
      { name: 'account-a', type: 'apikey', apiKey: 'fixture-a' },
      { name: 'account-b', type: 'apikey', apiKey: 'fixture-b' },
    ],
  }));

  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const before = await request({
      host: '127.0.0.1',
      port,
      path: '/teamclaude/status',
      headers: {
        'x-api-key': 'tc-remote-rotate',
        'x-teamcodex-status-identity': '1',
      },
    });
    const beforeAccount = JSON.parse(before.body).currentAccount;

    const blocked = await request({
      host,
      port,
      path: '/teamclaude/rotate',
      method: 'POST',
      headers: { 'x-api-key': 'tc-remote-rotate' },
    });
    const recoveryEnv = buildClaudeRecoveryEnv({
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    }, 'account-b');
    const blockedRecoveryRoute = await request({
      host,
      port,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'x-api-key': 'tc-remote-rotate',
        authorization: `Bearer ${recoveryEnv.CLAUDE_CODE_OAUTH_TOKEN}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
    });
    const proxyKey = JSON.parse(await readFile(configPath, 'utf8')).proxy.apiKey;
    const malformedRecoveryRoutes = await Promise.all(malformedRecoveryHeaders().map(authorization => request({
      host,
      port,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'x-api-key': proxyKey,
        authorization,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
    })));

    const after = await request({
      host: '127.0.0.1',
      port,
      path: '/teamclaude/status',
      headers: {
        'x-api-key': 'tc-remote-rotate',
        'x-teamcodex-status-identity': '1',
      },
    });
    assert.equal(blocked.status, 403);
    assert.equal(JSON.parse(blocked.body).error.type, 'permission_error');
    assert.equal(blockedRecoveryRoute.status, 403);
    assert.deepEqual(
      malformedRecoveryRoutes.map(result => result.status),
      [403, 403, 403, 403, 403, 403],
    );
    assert.equal(JSON.parse(after.body).currentAccount, beforeAccount);
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor rejects malformed loopback recovery markers before worker routing', {
  timeout: 15000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-supervisor-local-recovery-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-local-recovery' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [
      { name: 'account-a', type: 'apikey', apiKey: 'fixture-a' },
    ],
  }));

  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const malformedRecoveryRoutes = await Promise.all(malformedRecoveryHeaders().map(authorization => request({
      port,
      path: '/v1/messages',
      method: 'POST',
      headers: {
        authorization,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
    })));

    assert.deepEqual(
      malformedRecoveryRoutes.map(result => result.status),
      [403, 403, 403, 403, 403, 403],
    );
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor preserves worker session affinity for a public keep-alive connection', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-supervisor-affinity-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  const served = [];
  const reset = String(Math.floor((Date.now() + 60 * 60 * 1000) / 1000));
  const upstream = http.createServer((req, res) => {
    served.push(req.headers.authorization);
    res.writeHead(200, {
      'content-type': 'application/json',
      'anthropic-ratelimit-unified-5h-utilization': '0.1',
      'anthropic-ratelimit-unified-5h-reset': reset,
    });
    res.end('{"ok":true}');
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    reevalIntervalMs: 1,
    // Subscription (OAuth) accounts: API keys are never warm-up targets (every
    // probe on a key is paid), so cold-start warm-up is exercised on OAuth.
    accounts: [
      { name: 'sub-a', type: 'oauth', accessToken: 'account-a', expiresAt: Date.now() + 24 * 60 * 60 * 1000 },
      { name: 'sub-b', type: 'oauth', accessToken: 'account-b', expiresAt: Date.now() + 24 * 60 * 60 * 1000 },
    ],
  }));

  const child = spawn(process.execPath, [entry, 'server'], {
    env: {
      ...process.env,
      TEAMCLAUDE_PROVIDER: 'anthropic',
      TEAMCLAUDE_CONFIG: configPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const call = () => request({
    port,
    path: '/v1/messages',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    agent,
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    await call();
    await call();
    await call();
    await delay(5);
    await call();
    await call();

    assert.equal(new Set(served.slice(0, 2)).size, 2, 'cold-start warm-up must measure both accounts');
    assert.equal(served.length, 5);
    assert.ok(
      served.slice(2).every(key => key === served[2]),
      'all measured turns on one public keep-alive socket must retain one worker account',
    );
  } finally {
    agent.destroy();
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('teamclaude run starts a missing proxy before launching Claude Code', { timeout: 15000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-run-autostart-'));
  const configPath = join(dir, 'config.json');
  const fakeClaude = join(dir, 'claude');
  const port = await unusedPort();
  await writeFile(fakeClaude, `#!/usr/bin/env node
const response = await fetch(process.env.ANTHROPIC_BASE_URL + '/teamclaude/status');
const body = await response.json();
console.log(JSON.stringify({ ok: response.ok, accounts: body.accounts.length }));
`);
  await chmod(fakeClaude, 0o755);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [{ name: 'api-test', type: 'apikey', apiKey: 'test-api-key' }],
  }));

  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    TEAMCLAUDE_PROVIDER: 'anthropic',
    TEAMCLAUDE_CONFIG: configPath,
  };
  delete env.TEAMCLAUDE_SESSION_SUPERVISED;

  let runChild;
  try {
    runChild = spawn(process.execPath, [entry, 'run'], {
      env,
      signal: t.signal,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    runChild.stdout.setEncoding('utf8');
    runChild.stderr.setEncoding('utf8');
    let stdout = '';
    let stderr = '';
    runChild.stdout.on('data', chunk => { stdout += chunk; });
    runChild.stderr.on('data', chunk => { stderr += chunk; });
    const [exitCode, signal] = await once(runChild, 'close');
    assert.equal(signal, null, stderr);
    assert.equal(exitCode, 0, stderr);
    assert.deepEqual(JSON.parse(stdout.trim()), { ok: true, accounts: 1 });
    const statePath = join(dir, 'config.server.json');
    const state = await readState(statePath);
    assert.ok(state?.lifecycle?.supervisor);
    for (const invalidIdentity of [
      { ...state.lifecycle.supervisor, startedAt: 'invalid-start-time' },
      { ...state.lifecycle.supervisor, ppid: process.pid },
    ]) {
      await writeFile(statePath, JSON.stringify({
        ...state,
        lifecycle: { ...state.lifecycle, supervisor: invalidIdentity },
      }));
      const rejected = spawnSync(process.execPath, [entry, 'stop'], {
        encoding: 'utf8', env, timeout: 10000,
      });
      assert.equal(rejected.status, 1, rejected.stderr);
      assert.match(rejected.stderr, /lifecycle identity could not be verified/);
      assert.equal(isPidAlive(state.pid), true);
    }
    await writeFile(statePath, JSON.stringify(state));
    const stopped = spawnSync(process.execPath, [entry, 'stop'], {
      encoding: 'utf8', env, timeout: 10000,
    });
    assert.equal(stopped.status, 0, stopped.stderr);
    await waitUntil(() => !isPidAlive(state.pid), 'auto-started supervisor did not exit');
  } finally {
    if (runChild) await stopChild(runChild);
    spawnSync(process.execPath, [entry, 'stop'], {
      encoding: 'utf8',
      env,
      timeout: 10000,
    });
    await rm(dir, { recursive: true, force: true });
  }
});

test('stop refuses a cross-wired state when listener ownership cannot be verified', { timeout: 20000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-owner-required-'));
  const children = [];
  const configs = [];
  try {
    for (const name of ['first', 'second']) {
      const configPath = join(dir, `${name}.json`);
      const port = await unusedPort();
      await writeFile(configPath, JSON.stringify({
        proxy: { port, apiKey: 'tc-test' },
        upstream: 'http://127.0.0.1:9',
        activeWarmup: false,
        accounts: [{ name: 'api-test', type: 'apikey', apiKey: 'test-api-key' }],
      }));
      const env = { ...process.env, TEAMCLAUDE_PROVIDER: 'anthropic', TEAMCLAUDE_CONFIG: configPath };
      delete env.TEAMCLAUDE_SESSION_SUPERVISED;
      const child = spawn(process.execPath, [entry, 'server'], { env, stdio: 'ignore' });
      children.push(child);
      await waitUntil(() => status(port), `${name} proxy did not start`);
      const statePath = join(dir, `${name}.server.json`);
      const state = await waitUntil(() => readState(statePath), `${name} state was not written`);
      configs.push({ env, state, statePath, port });
    }
    const [first, second] = configs;
    await writeFile(second.statePath, JSON.stringify({
      ...second.state,
      pid: first.state.pid,
      lifecycle: { ...second.state.lifecycle, supervisor: first.state.lifecycle.supervisor },
    }));
    const bin = join(dir, 'bin');
    await mkdir(bin);
    for (const [exitCode, output] of [
      [1, ''], [0, ''], [1, String(first.state.pid)],
      [0, `${first.state.pid}invalid`], [0, `${first.state.pid}\n${second.state.pid}`],
    ]) {
      await writeFile(join(bin, 'lsof'), `#!/bin/sh\nprintf '%s\\n' '${output}'\nexit ${exitCode}\n`, { mode: 0o755 });
      const rejected = spawnSync(process.execPath, [entry, 'stop'], {
        env: { ...second.env, PATH: `${bin}:${process.env.PATH}` },
        encoding: 'utf8', timeout: 10000,
      });
      assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
      assert.match(rejected.stderr, /lifecycle identity could not be verified/);
      for (const { state, port } of configs) {
        assert.equal(isPidAlive(state.pid), true, 'neither supervisor may receive a signal');
        assert.ok(await status(port), 'both listeners must remain available');
      }
    }
    await writeFile(second.statePath, JSON.stringify(second.state));
    const stopped = spawnSync(process.execPath, [entry, 'stop'], {
      env: second.env, encoding: 'utf8', timeout: 10000,
    });
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(isPidAlive(first.state.pid), true);
    await waitUntil(() => !isPidAlive(second.state.pid), 'verified supervisor did not exit');
  } finally {
    for (const child of children) await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI remove reloads the live worker while preserving the public supervisor', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-live-remove-'));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'config.server.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [
      { name: 'keep', type: 'apikey', apiKey: 'key-a' },
      { name: 'remove-me', type: 'apikey', apiKey: 'key-b' },
    ],
  }));
  const localizedSource = join(dir, '한글');
  await symlink(dirname(entry), localizedSource, 'dir');
  const localizedEntry = join(localizedSource, 'index.js');
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const realLsof = spawnSync('which', ['lsof'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realLsof, 'lsof is required to verify the listener owner');
  await writeFile(join(bin, 'lsof'), `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const filesystemLookupDelayMs = args.includes('-b') ? 0 : 1700;
setTimeout(() => {
  const result = spawnSync(${JSON.stringify(realLsof)}, args, { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}, filesystemLookupDelayMs);
`, { mode: 0o755 });
  const locales = spawnSync('locale', ['-a'], { encoding: 'utf8' }).stdout;
  const utf8Locale = locales.split('\n').find(locale => /^ko_KR\.UTF-?8$/i.test(locale))
    || locales.split('\n').find(locale => /UTF-?8/i.test(locale));
  const env = {
    ...process.env,
    ...(utf8Locale ? { LC_ALL: utf8Locale } : {}),
    TEAMCLAUDE_CONFIG: configPath,
    PATH: `${bin}:${process.env.PATH}`,
  };
  const child = spawn(process.execPath, [localizedEntry, 'server'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const initial = await waitUntil(() => readState(statePath), 'server state was not written');

    const result = spawnSync(process.execPath, [entry, 'remove', 'remove-me'], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Applied to the running server without restarting/);

    // The CLI only reports success after the worker confirmed the reload, so
    // the change must already be live the moment the command returns.
    const response = await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
      headers: {
        'x-api-key': 'tc-test',
        'x-teamcodex-status-identity': '1',
      },
    });
    assert.ok(response.ok, 'proxy must still answer after the reload');
    const reloaded = { body: await response.json(), state: await readState(statePath) };
    assert.equal(reloaded.body.accounts.length, 1, 'removal must be live when the CLI returns');

    assert.equal(reloaded.state.pid, initial.pid, 'public supervisor PID must stay stable');
    assert.equal(reloaded.state.pid, child.pid);
    assert.equal(reloaded.state.workerPid, initial.workerPid,
      'account-only reload must preserve the worker and active connections');
    assert.deepEqual(reloaded.body.accounts.map(account => account.name), ['keep']);

    const removeLast = spawnSync(process.execPath, [entry, 'remove', 'keep'], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(removeLast.status, 0, removeLast.stderr);
    await waitUntil(async () => {
      const response = await status(port);
      if (!response) return false;
      return (await response.json()).accounts.length === 0;
    }, 'last account removal was not applied live');
    const unavailable = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(unavailable.status, 429, 'zero-account proxy must fail promptly, not hang');
    assert.equal((await readState(statePath)).workerPid, initial.workerPid);
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI confirms its live reload when the server named the same config through a symlinked path', { timeout: 15000 }, async () => {
  // Production: the daemon's HOME is a symlink to the real home, so the server
  // records the config as <link>/.config/teamclaude.json while a CLI launched
  // from the real home resolves <real>/.config/teamclaude.json. Same file —
  // the CLI must still find and reload the running worker.
  const real = await mkdtemp(join(tmpdir(), 'teamclaude-live-symlink-'));
  const link = `${real}-link`;
  await symlink(real, link, 'dir');
  const port = await unusedPort();
  await writeFile(join(real, 'config.json'), JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [{ name: 'keep', type: 'apikey', apiKey: 'key-a' }],
  }));
  const serverEnv = { ...process.env, TEAMCLAUDE_CONFIG: join(link, 'config.json') };
  const cliEnv = { ...process.env, TEAMCLAUDE_CONFIG: join(real, 'config.json') };
  const child = spawn(process.execPath, [entry, 'server'], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await waitUntil(() => status(port), 'proxy did not start');
    await waitUntil(() => readState(join(real, 'config.server.json')), 'server state was not written');
    const result = await runCli(['priority', 'keep', '1'], cliEnv);
    assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Applied to the running server/);
    const accounts = (await (await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
      headers: { 'x-api-key': 'tc-test', 'x-teamcodex-status-identity': '1' },
    })).json()).accounts;
    assert.equal(accounts[0].priority, 1, 'the change must be live when the CLI returns');
  } finally {
    await stopChild(child);
    await rm(link, { force: true });
    await rm(real, { recursive: true, force: true });
  }
});

function runCli(argv, env, input) {
  return new Promise(resolve => {
    const cli = spawn(process.execPath, [entry, ...argv], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    cli.stdout.on('data', chunk => { stdout += chunk; });
    cli.stderr.on('data', chunk => { stderr += chunk; });
    cli.stdin.end(input ?? '');
    cli.once('exit', code => resolve({ code, stdout, stderr }));
  });
}

test('every account CLI command confirms its live reload, and concurrent conflicting changes end live as on disk', { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-live-commands-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [{ name: 'keep', type: 'apikey', apiKey: 'key-a' }],
  }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  const child = spawn(process.execPath, [entry, 'server'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  // Account names are only visible on the authenticated identity view.
  const live = async () => (await (await fetch(`http://127.0.0.1:${port}/teamclaude/status`, {
    headers: { 'x-api-key': 'tc-test', 'x-teamcodex-status-identity': '1' },
  })).json()).accounts;
  const confirmed = (result, label) => {
    assert.equal(result.code, 0, `${label}: ${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Applied to the running server/, label);
  };

  try {
    await waitUntil(() => status(port), 'proxy did not start');

    confirmed(await runCli(['login', '--api', '--name', 'added'], env, 'key-b\n'), 'login --api');
    assert.deepEqual((await live()).map(a => a.name).sort(), ['added', 'keep'], 'login is live on return');

    confirmed(await runCli(['priority', 'added', '1'], env), 'priority');
    assert.equal((await live()).find(a => a.name === 'added').priority, 1, 'priority is live on return');

    confirmed(await runCli(['disable', 'added'], env), 'disable');
    assert.equal((await live()).find(a => a.name === 'added').enabled, false, 'disable is live on return');

    confirmed(await runCli(['enable', 'added'], env), 'enable');
    assert.equal((await live()).find(a => a.name === 'added').enabled, true, 'enable is live on return');

    // Two CLIs flip the same account at once. Config writes are serialized, so
    // the later save wins on disk; each confirmation means the server re-read
    // the config at or after that CLI's save, so the live state must equal disk.
    const [off, on] = await Promise.all([
      runCli(['disable', 'keep'], env),
      runCli(['enable', 'keep'], env),
    ]);
    confirmed(off, 'concurrent disable');
    confirmed(on, 'concurrent enable');
    const disk = JSON.parse(await readFile(configPath, 'utf8')).accounts.find(a => a.name === 'keep');
    assert.equal((await live()).find(a => a.name === 'keep').enabled, disk.enabled !== false,
      'live state matches the last saved config after concurrent confirmed reloads');
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI account change against a worker that never confirms exits non-zero and says it is not applied', { timeout: 20000, skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-live-unconfirmed-'));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'config.server.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [{ name: 'acct', type: 'apikey', apiKey: 'key-a' }],
  }));
  const serverEnv = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  const child = spawn(process.execPath, [entry, 'server'], { env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let workerPid = null;

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    ({ workerPid } = await waitUntil(() => readState(statePath), 'server state was not written'));
    // The CLI reads the worker's process identity with ps right before it
    // sends the reload signal. This ps shim stops the verified worker at that
    // moment, so the signal lands on a live worker that never answers: the
    // CLI must time out instead of reporting success.
    const bin = join(dir, 'bin');
    await mkdir(bin);
    const realPs = spawnSync('which', ['ps'], { encoding: 'utf8' }).stdout.trim();
    assert.ok(realPs, 'ps is required to verify the worker identity');
    await writeFile(join(bin, 'ps'), `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes(${JSON.stringify(String(workerPid))})) process.kill(${workerPid}, 'SIGSTOP');
const result = spawnSync(${JSON.stringify(realPs)}, args, { stdio: 'inherit' });
process.exit(result.status ?? 1);
`, { mode: 0o755 });
    const cliEnv = { ...serverEnv, PATH: `${bin}:${process.env.PATH}`, TEAMCLAUDE_RELOAD_TIMEOUT_MS: '400' };

    const { code, stdout, stderr } = await runCli(['disable', 'acct'], cliEnv);

    assert.notEqual(code, 0, `CLI must fail when the reload is unconfirmed\n${stdout}\n${stderr}`);
    assert.doesNotMatch(stdout, /Applied to the running server/);
    assert.match(stderr, /saved/i);
    assert.match(stderr, /NOT confirmed as applied to the running server/);
    // A timeout cannot tell "still reloading" from "never will": point at the
    // log instead of recommending a restart that would cut in-flight requests.
    assert.match(stderr, /may still be in progress/);
    assert.doesNotMatch(stderr, /schedule a restart|teamcodex restart/i);
    const persisted = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(persisted.accounts[0].enabled, false, 'the change is still saved to disk');
    assert.ok(isPidAlive(workerPid), 'an unconfirmed reload must not stop the worker');
  } finally {
    if (workerPid) {
      try { process.kill(workerPid, 'SIGCONT'); } catch { /* already gone */ }
    }
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('api, api-credit and subscription exit non-zero when the live reload is unconfirmed', { timeout: 20000 }, async () => {
  // These commands end with an explicit process exit in the CLI dispatcher.
  // A hard-coded exit(0) there would swallow the exitCode 1 that an
  // unconfirmed reload sets, so the caller would read failure as success.
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-live-unconfirmed-exit-'));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'config.server.json');
  const fakeSupervisor = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ accounts: [], switchThreshold: 0.98 }));
  });
  const port = await listen(fakeSupervisor);
  const oldWorker = spawn(process.execPath, ['-e',
    "process.on('SIGHUP', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
  await delay(200);
  await writeFile(configPath, JSON.stringify({
    proxy: { port },
    accounts: [{ name: 'acct', type: 'apikey', apiKey: 'key-a' }],
  }));
  await writeFile(statePath, JSON.stringify({ pid: process.pid, workerPid: oldWorker.pid, port }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_RELOAD_TIMEOUT_MS: '400' };

  try {
    const cases = [
      { label: 'api --name', argv: ['api', '--name', 'added'], input: 'key-b\n' },
      { label: 'api-credit', argv: ['api-credit', 'acct', '80'] },
      { label: 'subscription', argv: ['subscription', 'acct', 'disabled'] },
    ];
    for (const { label, argv, input } of cases) {
      const result = await runCli(argv, env, input);
      assert.equal(result.code, 1, `${label} must fail when the reload is unconfirmed\n${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stdout, /Applied to the running server/, label);
      assert.match(result.stderr, /NOT confirmed as applied to the running server/, label);
    }
    const persisted = JSON.parse(await readFile(configPath, 'utf8')).accounts;
    assert.deepEqual(persisted.map(a => a.name), ['acct', 'added'], 'api still saved the new account');
    assert.equal(persisted[0].creditUsd, 80, 'api-credit still saved the credit');
    assert.equal(persisted[0].subscriptionDisabled, true, 'subscription still saved the flag');
  } finally {
    oldWorker.kill('SIGKILL');
    await close(fakeSupervisor);
    await rm(dir, { recursive: true, force: true });
  }
});

test('SIGHUP replaces a same-name account when its UUID changes', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-live-identity-'));
  const configPath = join(dir, 'config.json');
  const statePath = join(dir, 'config.server.json');
  const port = await unusedPort();
  const reset = String(Math.floor((Date.now() + 3600_000) / 1000));
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json',
      'anthropic-ratelimit-unified-5h-utilization': '0.73',
      'anthropic-ratelimit-unified-5h-reset': reset,
    });
    res.end(JSON.stringify({ ok: true }));
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    accounts: [{
      name: 'same-name',
      type: 'oauth',
      accountUuid: 'old-uuid',
      accessToken: 'old-placeholder',
      refreshToken: 'old-placeholder',
      expiresAt: Date.now() + 3600_000,
    }],
  }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  const child = spawn(process.execPath, [entry, 'server'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });

  try {
    try {
      await waitUntil(() => status(port), 'proxy did not start');
    } catch (err) {
      throw new Error(`${err.message}: ${errors}`);
    }
    const initial = await waitUntil(() => readState(statePath), 'server state was not written');
    const measured = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
    });
    assert.equal(measured.status, 200);
    const before = await status(port).then(response => response.json());
    assert.equal(before.accounts[0].quota.unified5h, 0.73);

    const disk = JSON.parse(await readFile(configPath, 'utf8'));
    disk.accounts[0] = {
      ...disk.accounts[0],
      accountUuid: 'new-uuid',
      accessToken: 'new-placeholder',
      refreshToken: 'new-placeholder',
    };
    await writeFile(configPath, JSON.stringify(disk));
    process.kill(initial.workerPid, 'SIGHUP');
    try {
      await waitUntil(
        () => output.includes('Applied account config without restarting the worker'),
        'worker did not finish the account reload',
        8000,
      );
    } catch (err) {
      throw new Error(`${err.message}\nstdout: ${output}\nstderr: ${errors}`);
    }

    const after = await status(port).then(response => response.json());
    assert.equal(after.accounts.length, 1);
    assert.equal(after.accounts[0].status, 'active');
    assert.equal(after.accounts[0].quota.unified5h, null,
      'a replacement identity must start with fresh quota instead of inheriting the old account state');
    assert.equal((await readState(statePath)).workerPid, initial.workerPid,
      'identity replacement should not restart the worker');
  } finally {
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor buffer budget limits the double-buffered public request count', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-public-budget-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  const maxRequestBytes = 1024;
  const maxBufferedRequestBytes = 2048;
  const heldBody = Buffer.alloc(maxRequestBytes, 'x');
  const overflowBody = Buffer.from('x');
  assert.equal(heldBody.length, maxRequestBytes);
  assert.equal(heldBody.length * 2, maxBufferedRequestBytes);
  assert.equal(overflowBody.length, 1);
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits += 1;
    if (upstreamHits === 1) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    maxConcurrentPerAccount: 8,
    overflowQueueMaxDepth: 8,
    maxRequestBytes,
    maxBufferedRequestBytes,
    accounts: [{
      name: 'budget-account',
      type: 'oauth',
      accountUuid: 'budget-uuid',
      accessToken: 'budget-placeholder',
      refreshToken: 'budget-placeholder',
      expiresAt: Date.now() + 3600_000,
    }],
  }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  const child = spawn(process.execPath, [entry, 'server'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const firstAbort = new AbortController();
  let first = null;

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    first = fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: heldBody,
      signal: firstAbort.signal,
    }).catch(() => null);
    await waitUntil(() => upstreamHits === 1, 'first request did not reach upstream');

    const second = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: overflowBody,
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(second.status, 429);
    assert.equal(upstreamHits, 1, 'supervisor must reject before a second buffered worker request');
  } finally {
    firstAbort.abort();
    if (first) await first;
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor admits five small held POSTs by actual request byte budget', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-public-actual-budget-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  const heldResponses = [];
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits += 1;
    if (upstreamHits <= 4) {
      heldResponses.push(res);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    maxConcurrentPerAccount: 8,
    overflowQueueMaxDepth: 0,
    maxRequestBytes: 1024,
    maxBufferedRequestBytes: 8192,
    accounts: [{
      name: 'actual-budget-account',
      type: 'oauth',
      accountUuid: 'actual-budget-uuid',
      accessToken: 'x',
      refreshToken: 'x',
      expiresAt: Date.now() + 3600_000,
    }],
  }));
  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childStderr = '';
  child.stderr.on('data', chunk => { childStderr += chunk; });
  const heldRequests = [];

  try {
    await waitUntil(() => status(port), 'proxy did not start').catch(err => {
      err.message += `: ${childStderr.trim()}`;
      throw err;
    });
    for (let i = 0; i < 4; i += 1) {
      heldRequests.push(fetch(`http://127.0.0.1:${port}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'test-model', messages: [], request: i }),
      }));
    }
    await waitUntil(() => upstreamHits === 4, 'four held requests did not reach upstream');

    const fifth = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [], request: 4 }),
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(
      fifth.status,
      200,
      'five small bodies fit the byte budget and must not hit the static four-request cap',
    );
    assert.equal(upstreamHits, 5);
  } finally {
    for (const response of heldResponses) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    }
    await Promise.allSettled(heldRequests);
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor releases admission after a partial request body deadline', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-public-body-timeout-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    maxConcurrentPerAccount: 1,
    overflowQueueMaxDepth: 0,
    maxRequestBytes: 1024,
    maxBufferedRequestBytes: 2048,
    requestBodyTimeoutMs: 100,
    accounts: [{
      name: 'body-timeout-account',
      type: 'apikey',
      apiKey: 'body-timeout-placeholder',
    }],
  }));
  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let partialRequest = null;

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const timeoutResponse = new Promise((resolve, reject) => {
      partialRequest = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/v1/messages',
        method: 'POST',
        headers: { 'content-length': '10' },
      }, response => {
        response.resume();
        response.once('end', () => resolve({
          status: response.statusCode,
          connection: response.headers.connection,
        }));
      });
      partialRequest.once('error', reject);
      partialRequest.write('1');
    });
    await delay(25);

    const blocked = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(blocked.status, 429);

    const timedOut = await Promise.race([
      timeoutResponse,
      delay(1000).then(() => null),
    ]);
    assert.deepEqual(timedOut, { status: 408, connection: 'close' });

    const recovered = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(recovered.status, 200);
    assert.equal(upstreamHits, 1);
  } finally {
    partialRequest?.destroy();
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor rejects when the budget cannot fit one double-buffered request', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-public-budget-minimum-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  const maxRequestBytes = 1024;
  const maxBufferedRequestBytes = 2047;
  const body = Buffer.alloc(maxRequestBytes, 'x');
  assert.equal(body.length, maxRequestBytes);
  assert.equal(body.length * 2, 2048);
  let upstreamHits = 0;
  const upstream = http.createServer((_req, res) => {
    upstreamHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    maxRequestBytes,
    maxBufferedRequestBytes,
    accounts: [{
      name: 'budget-account',
      type: 'oauth',
      accountUuid: 'budget-uuid',
      accessToken: 'budget-placeholder',
      refreshToken: 'budget-placeholder',
      expiresAt: Date.now() + 3600_000,
    }],
  }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  const child = spawn(process.execPath, [entry, 'server'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const response = await request({
      port,
      path: '/teamclaude/status',
      method: 'GET',
      headers: { 'transfer-encoding': 'chunked' },
      body,
    });
    assert.equal(response.status, 429);
    assert.equal(upstreamHits, 0, 'an under-sized supervisor budget must reject before the worker');
  } finally {
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor rejects an oversized body before the request ends', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-public-body-limit-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    maxRequestBytes: 4,
    maxBufferedRequestBytes: 8,
    accounts: [{
      name: 'body-limit-account',
      type: 'oauth',
      accountUuid: 'body-limit-uuid',
      accessToken: 'body-limit-placeholder',
      refreshToken: 'body-limit-placeholder',
      expiresAt: Date.now() + 3600_000,
    }],
  }));
  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let request = null;

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const responseStatus = new Promise((resolve, reject) => {
      request = http.request({
        hostname: '127.0.0.1',
        port,
        path: '/v1/messages',
        method: 'POST',
        headers: { 'transfer-encoding': 'chunked' },
      }, response => {
        response.resume();
        response.once('end', () => resolve(response.statusCode));
      });
      request.once('error', reject);
      request.write('12345');
    });
    const statusCode = await Promise.race([
      responseStatus,
      delay(1000).then(() => 'timeout'),
    ]);
    assert.equal(statusCode, 413, 'the supervisor must not wait for request end after the size cap');
  } finally {
    request?.destroy();
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('live account removal lowers the supervisor admission cap', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-live-capacity-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  let upstreamHits = 0;
  const upstream = http.createServer(() => {
    upstreamHits += 1;
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    maxConcurrentPerAccount: 1,
    overflowQueueMaxDepth: 0,
    accounts: [
      { name: 'keep', type: 'apikey', apiKey: 'key-a' },
      { name: 'remove-me', type: 'apikey', apiKey: 'key-b' },
    ],
  }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  const child = spawn(process.execPath, [entry, 'server'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const firstAbort = new AbortController();
  let firstRequest = null;

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const removed = spawnSync(process.execPath, [entry, 'remove', 'remove-me'], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(removed.status, 0, removed.stderr);
    await waitUntil(async () => {
      const response = await status(port);
      return response && (await response.json()).accounts.length === 1;
    }, 'live worker did not apply the removed account', 8000);

    firstRequest = fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
      signal: firstAbort.signal,
    }).catch(() => null);
    await waitUntil(() => upstreamHits === 1, 'first request did not reach upstream');

    const rejected = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', messages: [] }),
      signal: AbortSignal.timeout(2000),
    });
    const body = await rejected.json();
    assert.equal(rejected.status, 429);
    assert.equal(body.error?.message, 'Proxy supervisor queue is full');
    assert.equal(body.error?.type, 'rate_limit_error');
    assert.equal(rejected.headers.get('retry-after'), '5');
    assert.equal(upstreamHits, 1, 'the rejected request must not reach the worker or upstream');
  } finally {
    firstAbort.abort();
    await firstRequest;
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

// Claude Code gives up after three consecutive `overloaded_error` answers when
// it authenticates with ANTHROPIC_AUTH_TOKEN, about two seconds at retry-after 1.
// A full buffer budget usually clears within several seconds, so the supervisor
// answers like the worker does for the same condition.
test('a full supervisor buffer budget is refused as a retryable rate limit and recovers', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-buffer-full-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  let upstreamHits = 0;
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const upstream = http.createServer(async (req, res) => {
    req.resume();
    upstreamHits += 1;
    if (upstreamHits === 1) await firstGate;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const upstreamPort = await listen(upstream);
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: `http://127.0.0.1:${upstreamPort}`,
    activeWarmup: false,
    maxBufferedRequestBytes: 8192,
    accounts: [{ name: 'only', type: 'apikey', apiKey: 'key-a' }],
  }));
  const child = spawn(process.execPath, [entry, 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Each body reserves twice its size: one fits the budget, two do not.
  const send = () => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'test-model', messages: [{ role: 'user', content: 'x'.repeat(3000) }] }),
    signal: AbortSignal.timeout(8000),
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const first = send();
    await waitUntil(() => upstreamHits === 1, 'first request did not reach upstream');

    const rejected = await send();
    const body = await rejected.json();
    assert.equal(rejected.status, 429);
    assert.equal(body.error?.message, 'Proxy supervisor queue is full');
    assert.equal(body.error?.type, 'rate_limit_error');
    assert.equal(rejected.headers.get('retry-after'), '5');
    assert.equal(upstreamHits, 1, 'the rejected request must not reach the worker or upstream');

    releaseFirst();
    assert.equal((await first).status, 200);
    const retried = await send();
    assert.equal(retried.status, 200, 'the same request must pass once the budget is released');
  } finally {
    releaseFirst();
    await stopChild(child);
    await close(upstream);
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI api uses the live proxy for relative paths instead of refreshing an expired token itself', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-live-api-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    accounts: [{
      name: 'expired',
      type: 'oauth',
      accessToken: 'expired-access',
      refreshToken: 'must-not-be-used-by-cli',
      expiresAt: Date.now() - 60_000,
    }],
  }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath };
  const child = spawn(process.execPath, [entry, 'server'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitUntil(() => status(port), 'proxy did not start');
    const result = spawnSync(process.execPath, [entry, 'api', '/teamclaude/status'], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const body = JSON.parse(result.stdout);
    assert.equal(body.accounts.length, 1);
    assert.equal(body.accounts[0].name, 'expired');
    assert.equal(body.currentAccount, 'expired');
    assert.equal('accountUuid' in body.accounts[0], true);
    assert.equal('currentAccountUuid' in body, true);
    assert.equal(typeof body.lifecycleId, 'string');

    const listed = spawnSync(process.execPath, [entry, 'accounts'], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /token refresh managed by running proxy/);
    const persisted = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(persisted.accounts[0].refreshToken, 'must-not-be-used-by-cli',
      'accounts/api CLI must not rotate the running worker credential');
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});

test('accounts does not attach a stale profile identity after a concurrent re-import', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-profile-cas-'));
  const configPath = join(dir, 'config.json');
  const preloadPath = join(dir, 'mock-profile.mjs');
  const startedPath = join(dir, 'profile-started');
  const releasePath = join(dir, 'profile-release');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    accounts: [{
      name: 'same-name',
      type: 'oauth',
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAt: Date.now() + 3_600_000,
    }],
  }));
  await writeFile(preloadPath, `
import { existsSync, writeFileSync } from 'node:fs';
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (String(input).includes('/api/oauth/profile')) {
    writeFileSync(${JSON.stringify(startedPath)}, '1');
    while (!existsSync(${JSON.stringify(releasePath)})) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return new Response(JSON.stringify({
      account: { uuid: 'old-uuid', email: 'old@example.invalid' },
      organization: { name: 'old-org' },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input, init);
};
`);
  const env = {
    ...process.env,
    TEAMCLAUDE_CONFIG: configPath,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${preloadPath}`.trim(),
  };
  const listing = spawn(process.execPath, [entry, 'accounts'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let listingStderr = '';
  listing.stderr.on('data', chunk => { listingStderr += chunk; });
  const listingExit = once(listing, 'exit');

  try {
    await waitUntil(async () => {
      try { await readFile(startedPath); return true; } catch { return false; }
    }, 'profile request did not start');

    const moduleUrl = new URL('../src/config.js', import.meta.url).href;
    const writer = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import { atomicConfigUpdate } from ${JSON.stringify(moduleUrl)};
      await atomicConfigUpdate(config => {
        const account = config.accounts.find(item => item.name === 'same-name');
        account.accessToken = 'new-access';
        account.refreshToken = 'new-refresh';
        account.accountUuid = 'new-uuid';
      });
    `], {
      encoding: 'utf8',
      env: { ...process.env, TEAMCLAUDE_CONFIG: configPath },
      timeout: 10_000,
    });
    assert.equal(writer.status, 0, writer.stderr);
    await writeFile(releasePath, '1');
    const [listingCode] = await listingExit;
    assert.equal(listingCode, 0, listingStderr);

    const final = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(final.accounts[0].accessToken, 'new-access');
    assert.equal(final.accounts[0].accountUuid, 'new-uuid',
      'old profile UUID must not be attached to the replacement credential');
  } finally {
    if (listing.exitCode == null) listing.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  }
});

test('supervisor fences the operator reset-credit route to loopback (codex mode)', { timeout: 20000 }, async t => {
  const host = externalIPv4();
  if (!host) {
    t.skip('no non-loopback IPv4 interface is available');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'teamcodex-supervisor-reset-credit-'));
  const configPath = join(dir, 'config.json');
  const port = await unusedPort();
  await writeFile(configPath, JSON.stringify({
    provider: 'codex',
    proxy: { port, apiKey: 'tc-remote-reset', bindHosts: ['127.0.0.1', host], allowLanBind: true },
    upstream: 'http://127.0.0.1:9',
    activeWarmup: false,
    codexUsageRefresh: false,
    accounts: [{
      name: 'codex-0', provider: 'codex', type: 'oauth', accountUuid: 'ws-0', accountId: 'ws-0',
      accessToken: 'tok-0', refreshToken: 'r-0', expiresAt: Date.now() + 3_600_000,
    }],
  }));

  const child = spawn(process.execPath, [entry, 'codex', 'server'], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_PROVIDER: 'codex' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });

  try {
    await waitUntil(() => status(port), 'proxy did not start').catch(error => {
      error.message += ` (pid ${child.pid}, exit ${child.exitCode}, signal ${child.signalCode})\n${output}`;
      throw error;
    });
    const remote = await request({
      host,
      port,
      path: '/teamclaude/codex/reset-credit?account=codex-0',
      method: 'POST',
      headers: { 'x-api-key': 'tc-remote-reset', 'content-length': '0' },
    });
    assert.equal(remote.status, 403, remote.body);
    assert.equal(JSON.parse(remote.body).error.type, 'permission_error');

    // Loopback with the key reaches the worker; the dead upstream makes the
    // redemption fail, which is a 409 (not a permission error).
    const local = await request({
      port,
      path: '/teamclaude/codex/reset-credit?account=codex-0',
      method: 'POST',
      headers: { 'x-api-key': 'tc-remote-reset', 'content-length': '0' },
    });
    assert.equal(local.status, 409, local.body);
    assert.equal(JSON.parse(local.body).reset, false);
  } finally {
    await stopChild(child);
    await rm(dir, { recursive: true, force: true });
  }
});
