import net from 'node:net';

// Node's Happy Eyeballs (autoSelectFamily) gives each address family only
// 250ms by default. This hub has no IPv6 route (EHOSTUNREACH is instant), so
// when the event loop is busy or the SYN-ACK is late the single IPv4 attempt
// is abandoned at 250ms and the whole connect fails as
// `fetch failed [cause: ETIMEDOUT <- ETIMEDOUT ... <- EHOSTUNREACH ...]` —
// 9,632 such failures in 17h on 2026-12-03/04 while ping RTT was ~35ms.
// Raise the per-attempt budget; the overall undici connect timeout (10s)
// still bounds a genuinely dead network.
export const DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS = 2500;
const ENV = 'TEAMCLAUDE_CONNECT_ATTEMPT_TIMEOUT_MS';

export function resolveConnectAttemptTimeoutMs(env = process.env) {
  const raw = env[ENV];
  if (raw === undefined || raw === '') return DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS;
  const value = Number(raw);
  // Node rejects values < 10; keep the default for junk instead of crashing.
  if (!Number.isInteger(value) || value < 10 || value > 60_000) return DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS;
  return value;
}

export function applyConnectAttemptTimeout(env = process.env, netModule = net) {
  const ms = resolveConnectAttemptTimeoutMs(env);
  netModule.setDefaultAutoSelectFamilyAttemptTimeout(ms);
  return ms;
}
