import { randomBytes } from 'node:crypto';
const RECOVERY_OAUTH_PREFIX = 'teamclaude-local-recovery:';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function hasClaudeRecoveryMarker(authorization) {
  if (typeof authorization !== 'string') return false;
  return authorization.split(',').some(value =>
    /^bearer[ \t]+teamclaude-local-recovery:/i.test(value.trimStart()));
}

const RECOVERY_HANDLE_PATTERN = /^[A-Za-z0-9_-]{22}$/;

// v1 marker: `teamclaude-local-recovery:<base64url(uuid)>` pins requests to that
// account. v2 marker: `...:<base64url(uuid)>.<handle>` carries a per-launch
// 16-byte handle the proxy uses only to attribute failures for /rotate; it
// does not pin routing (docs/specs/2026-12-01-recovery-handle-attribution.md).
export function parseClaudeRecoveryMarker(authorization) {
  const bearerPrefix = `Bearer ${RECOVERY_OAUTH_PREFIX}`;
  if (typeof authorization !== 'string' || !authorization.startsWith(bearerPrefix)) {
    return null;
  }
  const body = authorization.slice(bearerPrefix.length);
  const dot = body.indexOf('.');
  const encoded = dot === -1 ? body : body.slice(0, dot);
  const handle = dot === -1 ? null : body.slice(dot + 1);
  if (handle !== null && !RECOVERY_HANDLE_PATTERN.test(handle)) return null;
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const accountUuid = Buffer.from(encoded, 'base64url').toString('utf8');
  if (!accountUuid
      || Buffer.from(accountUuid, 'utf8').toString('base64url') !== encoded) {
    return null;
  }
  return { accountUuid, handle };
}

export function parseClaudeRecoveryAccount(authorization) {
  return parseClaudeRecoveryMarker(authorization)?.accountUuid ?? null;
}

export function newClaudeRecoveryHandle() {
  return randomBytes(16).toString('base64url');
}

// Give a child its own handle: an own v2 marker in `env` gets a fresh handle
// (same account), anything else (v1, external OAuth, none) is returned as-is.
// A handle must never be shared by two Claude children, or one child's failure
// could be consumed by the other's recovery.
export function withFreshRecoveryHandle(env) {
  const token = env?.CLAUDE_CODE_OAUTH_TOKEN;
  const marker = typeof token === 'string' ? parseClaudeRecoveryMarker(`Bearer ${token}`) : null;
  if (!marker || marker.handle === null) return env;
  const encodedAccount = Buffer.from(marker.accountUuid, 'utf8').toString('base64url');
  return {
    ...env,
    CLAUDE_CODE_OAUTH_TOKEN: `${RECOVERY_OAUTH_PREFIX}${encodedAccount}.${newClaudeRecoveryHandle()}`,
  };
}

// The v1 form of an own v2 marker (same account, no handle) for a child that
// must talk to a proxy known NOT to accept v2. Anything else is returned as-is.
export function withV1RecoveryMarker(env) {
  const token = env?.CLAUDE_CODE_OAUTH_TOKEN;
  const marker = typeof token === 'string' ? parseClaudeRecoveryMarker(`Bearer ${token}`) : null;
  if (!marker || marker.handle === null) return env;
  const encodedAccount = Buffer.from(marker.accountUuid, 'utf8').toString('base64url');
  return { ...env, CLAUDE_CODE_OAUTH_TOKEN: `${RECOVERY_OAUTH_PREFIX}${encodedAccount}` };
}

// Undo withV1RecoveryMarker: an own v1 marker becomes v2 again for the same
// account with a fresh handle. Only for a marker the launcher itself lowered.
export function withV2RecoveryMarker(env) {
  const token = env?.CLAUDE_CODE_OAUTH_TOKEN;
  const marker = typeof token === 'string' ? parseClaudeRecoveryMarker(`Bearer ${token}`) : null;
  if (!marker || marker.handle !== null) return env;
  const encodedAccount = Buffer.from(marker.accountUuid, 'utf8').toString('base64url');
  return {
    ...env,
    CLAUDE_CODE_OAUTH_TOKEN: `${RECOVERY_OAUTH_PREFIX}${encodedAccount}.${newClaudeRecoveryHandle()}`,
  };
}

export function buildClaudeRecoveryEnv(baseEnv, accountUuid, handle = null) {
  let baseUrl;
  try {
    baseUrl = new URL(baseEnv?.ANTHROPIC_BASE_URL);
  } catch {
    throw new Error('Claude recovery requires a loopback TeamClaude URL');
  }

  const isLoopback = baseUrl.protocol === 'http:'
    && LOOPBACK_HOSTS.has(baseUrl.hostname)
    && !baseUrl.username
    && !baseUrl.password
    && baseUrl.pathname === '/'
    && !baseUrl.search
    && !baseUrl.hash;
  if (!isLoopback) {
    throw new Error('Claude recovery requires a loopback TeamClaude URL');
  }
  if (typeof accountUuid !== 'string' || accountUuid.length === 0) {
    throw new Error('Claude recovery requires a selected account');
  }
  if (handle !== null && !RECOVERY_HANDLE_PATTERN.test(handle)) {
    throw new Error('Claude recovery handle is malformed');
  }

  const recoveryEnv = { ...baseEnv };
  delete recoveryEnv.ANTHROPIC_API_KEY;
  delete recoveryEnv.ANTHROPIC_AUTH_TOKEN;
  const encodedAccount = Buffer.from(accountUuid, 'utf8').toString('base64url');
  recoveryEnv.CLAUDE_CODE_OAUTH_TOKEN = RECOVERY_OAUTH_PREFIX + encodedAccount
    + (handle === null ? '' : `.${handle}`);
  return recoveryEnv;
}
