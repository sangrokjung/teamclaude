import http from 'node:http';
import https from 'node:https';
import { mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  brotliDecompressSync,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  gunzipSync,
  inflateSync,
} from 'node:zlib';
import { isTokenExpiringSoon, normalizeExpiresAt } from './oauth.js';
import { modelQuotaLabel } from './account-manager.js';
import { createHostTracker } from './system-metrics.js';
import { SseFramer, sseErrorEvent, isEventStream } from './sse.js';
import {
  CLAUDE_CODE_SYSTEM_MARKER,
  normalizeByokConfig,
  matchByokSurface,
  hasUnsafeSegments,
  applyByokRequest,
  answerByokPreflight,
  admitByok,
} from './byok.js';
import { normalizeContinuityMaxWaitMs } from './config.js';
import {
  applyCodexResetCreditOutcome,
  codexResetCreditEligibility,
  codexResetCreditOutcomeKind,
  consumeCodexResetCredit,
  describeCodexResetCreditCandidates,
  normalizeCodexResetCreditsConfig,
  rankCodexResetCreditCandidates,
  withinCodexResetCreditGrace,
} from './codex-reset-credits.js';
import { DEFAULT_CODEX_CREDIT_REFUSAL_MS, codexCreditRefusalEvidence } from './codex-credits.js';
import {
  CODEX_INVOCATION_HEADER,
  CODEX_RECOVERY_SESSION_HEADER,
  codexRecoveryIdentity,
  isCodexResponsesPath,
} from './codex-recovery.js';
import {
  hasClaudeRecoveryMarker,
  parseClaudeRecoveryMarker,
} from './claude-auth.js';
import { RecoveryLedger, rotateForHandle } from './recovery-ledger.js';
import { classifyCreditRefusal, isApiKeyAccount, isMessageBasedCreditReason } from './api-credit.js';
import { isRemoteAuthorized } from './proxy-auth.js';
import { resolveLargeConversationPin } from './large-conversation-pin.js';

// Kept importable from here (stage 1 callers/tests import it from server.js).
export { resolveLargeConversationPin };


const HOP_BY_HOP_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'proxy-connection',
  'proxy-authorization', 'proxy-authenticate',
]);
const CODEX_ERROR_INSPECTION_MAX_BYTES = 16 * 1024;

function connectionHeaderNames(value) {
  return new Set(
    String(value || '').split(',').map(name => name.trim().toLowerCase()).filter(Boolean),
  );
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNABORTED', 'EPIPE',
  'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'EHOSTDOWN',
  'ENOTFOUND', 'EAI_AGAIN', 'EADDRNOTAVAIL',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);
const TRANSIENT_NETWORK_MESSAGES = [
  'fetch failed',
  'terminated',
  'socket hang up',
  'Client network socket disconnected',
];

export function isTransientNetworkError(err) {
  if (!(err instanceof Error)) return false;
  const message = err.message || '';
  if (TRANSIENT_NETWORK_MESSAGES.some(text => message.includes(text))) return true;
  if (TRANSIENT_NETWORK_CODES.has(err.code) || TRANSIENT_NETWORK_CODES.has(err.cause?.code)) {
    return true;
  }
  const nested = Array.isArray(err.errors) ? err.errors : [];
  return nested.length > 0 && nested.every(inner => TRANSIENT_NETWORK_CODES.has(inner?.code));
}

// One-line diagnosis of an upstream failure for the hub log. Undici reports
// most dispatch failures as a bare "fetch failed" and hides the real reason
// (connect timeout, reset, DNS) in `cause`; AggregateError keeps per-address
// codes in `errors[]`. Without these the 2026-12-01/03 bursts were
// undiagnosable. Codes and short messages only — never headers or bodies.
export function describeNetworkError(err) {
  if (!err || typeof err !== 'object') return String(err);
  const parts = [];
  const seen = new Set();
  const visit = (e, depth) => {
    if (!e || typeof e !== 'object' || seen.has(e) || depth > 3) return;
    seen.add(e);
    const code = e.code ? String(e.code) : '';
    const msg = String(e.message || '').replace(/\s+/g, ' ').slice(0, 160);
    const text = [code, msg].filter(Boolean).join(': ');
    if (text) parts.push(text);
    if (Array.isArray(e.errors)) for (const inner of e.errors.slice(0, 4)) visit(inner, depth + 1);
    visit(e.cause, depth + 1);
  };
  visit(err, 0);
  const [head, ...rest] = parts;
  if (!head) return String(err);
  return rest.length ? `${head} [cause: ${rest.join(' <- ')}]` : head;
}

function requestUpstreamRaw(url, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === 'https:' ? https : http;
    const request = transport.request(parsed, { method, headers, signal }, response => {
      const responseHeaders = new Headers();
      for (let index = 0; index < response.rawHeaders.length; index += 2) {
        responseHeaders.append(response.rawHeaders[index], response.rawHeaders[index + 1]);
      }
      resolve({
        status: response.statusCode || 502,
        headers: responseHeaders,
        body: Readable.toWeb(response),
      });
    });
    request.once('error', reject);
    request.end(body);
  });
}

// Request-scoped credit-gate scope (a Set of accounts this request may not
// use) that also records whether the request's single reset-credit pass is
// already charged. AccountManager reads accounts through `has()` and the
// `byok` flag (the /byok lane spends API-key credit before subscription
// quota); `resetCreditsSpent` is consumed by the server-installed
// creditDeferral.
class CreditScope extends Set {
  constructor(items, { resetCreditsSpent = false, byok = false } = {}) {
    super(items || []);
    this.resetCreditsSpent = resetCreditsSpent;
    this.byok = byok;
  }
}

// Credit-refusal evidence lives in the 429 body, which the codex path keeps
// as raw (possibly gzip/br) bytes for the client. Inspect a bounded, decoded
// COPY under the auxiliary memory budget; an undecodable or oversized body is
// simply no evidence (never a hold, never a throw). A failed reservation is
// logged: the long credit hold is then skipped and the account only takes the
// short throttle, which an operator must be able to see under load.
function creditRefusalInBody(ctx, body, contentEncoding, accountName = '') {
  if (!ctx.reserveAuxiliaryResponseBytes(CODEX_ERROR_INSPECTION_MAX_BYTES)) {
    console.log(`[TeamCodex] 429 on credit-backed "${accountName}": credit refusal check skipped — auxiliary response budget full, no credit hold applied`);
    return false;
  }
  try {
    const decoded = decodeBodyForInspection(body, contentEncoding, CODEX_ERROR_INSPECTION_MAX_BYTES);
    return decoded != null && codexCreditRefusalEvidence({ bodyText: decoded.toString('utf8') });
  } finally {
    ctx.releaseAuxiliaryResponseBytes(CODEX_ERROR_INSPECTION_MAX_BYTES);
  }
}

function decodeBodyForInspection(body, contentEncoding, maxBytes) {
  if (body.length > maxBytes) return null;
  const encodings = String(contentEncoding || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(value => value && value !== 'identity');
  let decoded = body;
  try {
    for (const encoding of encodings.reverse()) {
      const options = { maxOutputLength: maxBytes };
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        decoded = gunzipSync(decoded, options);
      } else if (encoding === 'deflate') {
        decoded = inflateSync(decoded, options);
      } else if (encoding === 'br') {
        decoded = brotliDecompressSync(decoded, options);
      } else {
        return null;
      }
      if (decoded.length > maxBytes) return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

// Codex-mode capacity replay (qjc fork, "B1"). The Codex backend answers a
// capacity rejection with a COMPLETE HTTP 503 (or 529) whose body is a small
// JSON error object. A complete JSON error means the request was refused
// before inference started, so replaying it cannot duplicate inference, tool
// side effects, or billing. Only that exact shape is replayable — see the
// RETRYABLE_STATUS handler in forwardRequest. Anything else (HTML from a CDN,
// a truncated body, an SSE stream, a body over the inspection bound) stays on
// the legacy no-replay passthrough.
const CODEX_CAPACITY_REPLAY_STATUS = new Set([503, 529]);

// The admission predicate for that replay. Exported so the client-side
// guards (`headersSent` / `writableEnded` / `destroyed`) can be pinned by a
// unit test with a fake `res` — through the HTTP black box the proxy never
// sends headers before the 5xx handler runs, so `headersSent` cannot be
// exercised end-to-end. Pure: reads flags only, no side effects.
export function codexCapacityReplayEligible({ replaySafe, provider, method, url, status, res }) {
  return !replaySafe && provider === 'codex' && method === 'POST'
    && isCodexResponsesPath(url) && CODEX_CAPACITY_REPLAY_STATUS.has(status)
    && res != null && !res.headersSent && !res.writableEnded && !res.destroyed;
}

function isCodexCapacityRejectionBody(decoded) {
  let parsed;
  try {
    parsed = JSON.parse(decoded.toString('utf8'));
  } catch {
    return false;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    && (Object.hasOwn(parsed, 'error') || Object.hasOwn(parsed, 'detail'));
}

// Reads a codex 503/529 body under the auxiliary inspection budget and reports
// WHY it is not a replayable capacity rejection (`null` = replayable). It
// ALWAYS consumes or cancels the upstream body — the caller must not cancel it
// again (the reader lock would make that throw). A read error (truncated/
// aborted body) is not a complete rejection and is therefore not replayable.
async function readCodexCapacityRejection(upstreamRes, ctx) {
  if (!ctx.reserveAuxiliaryResponseBytes(CODEX_ERROR_INSPECTION_MAX_BYTES)) {
    try { await upstreamRes.body?.cancel(); } catch { /* already errored/closed */ }
    // Not the body's fault: the shared response budget is momentarily full.
    return 'aux-budget';
  }
  try {
    const raw = await readBodyBounded(upstreamRes.body, CODEX_ERROR_INSPECTION_MAX_BYTES);
    if (raw === null) return 'oversize-body';
    const decoded = decodeBodyForInspection(
      raw,
      upstreamRes.headers.get('content-encoding'),
      CODEX_ERROR_INSPECTION_MAX_BYTES,
    );
    if (decoded == null) return 'non-json-body';
    return isCodexCapacityRejectionBody(decoded) ? null : 'non-json-body';
  } catch {
    return 'read-error';
  } finally {
    ctx.releaseAuxiliaryResponseBytes(CODEX_ERROR_INSPECTION_MAX_BYTES);
  }
}

// Codex-mode pre-output stream replay (qjc fork, "B2"). Under load the Codex
// backend also rejects capacity INSIDE an HTTP 200 SSE stream: it acknowledges
// the request (`response.created` / `response.in_progress`) and then ends with
// a `response.failed` (error code `server_is_overloaded` / `slow_down`) or an
// `error` event before producing a single output item — or the stream simply
// dies. codex-rs maps that to "Selected model is at capacity" and never
// retries. Nothing output-bearing was produced, so the request can be replayed
// on another account without duplicating inference or tool side effects.
//
// The relay therefore STAGES whole SSE frames while every frame so far is
// non-output (bounded by CODEX_PRESTREAM_STAGE_MAX_BYTES); the first
// output-bearing frame sends the client headers, flushes the staged frames and
// hands the stream to the ordinary live passthrough unchanged. A pre-output
// failure is replayed through the same failover/backoff loop B1 uses; when
// the budget or hold cap is spent, or the failure is not a capacity one, the
// client receives EXACTLY what legacy delivered (200 + staged frames + the
// failure frame, via the same streamResponse path — so the terminal-event
// hook, usage parsing and request logging all run as before).
// Staging byte bound. A real session's FIRST frame is NOT small: `response.created`
// echoes the request's `instructions` and the whole `tools` array back, so a session
// with ~14 MCP servers and a large skill set emits a `response.created` of several
// hundred KiB. At the original 64 KiB bound `SseFramer` abandoned framing on that
// very first frame, the stager judged ZERO frames, and every such turn fell through
// to the legacy passthrough — measured live 2026-09-17 right after deploy c4ad3c37 as
// `[TeamCodex] prestream live on "<acct>": none after 0 frames, 3ms` on the exact
// turns that died in 3-8s, while a small-tools probe of the same model staged
// normally and was replayed to success. That bound, not the classifier, was the
// last piece of "only real sessions fail fast".
// Default 1 MiB, override with env CODEX_PRESTREAM_STAGE_MAX_BYTES, clamped to
// [64 KiB, 16 MiB]. The reservation is taken from the shared response budget
// (DEFAULT_MAX_BUFFERED_RESPONSE_BYTES, 256 MiB), so the cost is
// (concurrently staging streams × this bound).
const CODEX_PRESTREAM_STAGE_DEFAULT_BYTES = 1024 * 1024;
const CODEX_PRESTREAM_STAGE_MIN_BYTES = 64 * 1024;
const CODEX_PRESTREAM_STAGE_CEILING_BYTES = 16 * 1024 * 1024;
function codexPrestreamStageMaxBytes() {
  return Math.min(CODEX_PRESTREAM_STAGE_CEILING_BYTES, Math.max(
    CODEX_PRESTREAM_STAGE_MIN_BYTES,
    envInt('CODEX_PRESTREAM_STAGE_MAX_BYTES', CODEX_PRESTREAM_STAGE_DEFAULT_BYTES),
  ));
}
// Frames that only acknowledge the request — the backend has produced nothing.
const CODEX_PRE_OUTPUT_EVENTS = new Set([
  'response.created', 'response.queued', 'response.in_progress',
]);
// Envelope/reasoning frames: the backend has opened an item or is emitting a
// reasoning summary, but NOTHING user-visible has streamed yet. A capacity
// `response.failed` frequently lands one frame after `response.output_item.added`
// (measured 2026-09-17: 3-8s turns failing with out_tokens=0), so staging has to
// survive this phase or B2 only ever catches the rarest stream shape. Closed
// allowlist — an unknown event name, an unparseable `data:` payload, or a missing
// `item.type`/`part.type` is OUTPUT (fail safe to live, never to ack).
const CODEX_REASONING_PART_TYPES = new Set(['summary_text', 'reasoning_text']);
const CODEX_REASONING_EVENT_PREFIX = 'response.reasoning';
// Pre-output failure codes that mean capacity, not a rejection of THIS request.
// An absent code counts as capacity too (the backend's generic "An error
// occurred while processing your request" carries none).
const CODEX_PRESTREAM_REPLAYABLE_CODES = new Set(['server_is_overloaded', 'slow_down']);
const CODEX_PRESTREAM_FAILURE_EVENTS = new Set(['response.failed', 'error']);
// Total staging time cap, measured from the start of ONE staging attempt (env
// CODEX_PRESTREAM_STAGE_MAX_MS; default = the TEAMCODEX_OVERLOAD_HOLD_MS value,
// floor 1000). The idle timeout alone cannot bound a backend that keeps
// trickling small acknowledgements under it; past this cap the staged bytes
// are flushed and the stream goes live — no replay, upstream kept.
const CODEX_PRESTREAM_STAGE_MIN_MS = 1000;
const CODEX_PRESTREAM_CAP_MESSAGE = 'Codex pre-output staging cap reached';
// Tighter cap for the reasoning phase (env CODEX_PRESTREAM_REASONING_MAX_MS,
// floor 1000): measured from the FIRST staged envelope/reasoning frame.
// Reasoning can run minutes while a capacity failure lands in seconds, and
// holding reasoning back delays the visible "thinking" text, so the reasoning
// phase gets its own short budget; on expiry the staged bytes flush and the
// stream goes live (no replay, upstream kept) exactly like the total cap.
const CODEX_PRESTREAM_REASONING_DEFAULT_MS = 20_000;
const CODEX_PRESTREAM_REASONING_CAP_MESSAGE = 'Codex pre-output reasoning cap reached';
// Per-account, per-reason throttle for the B2 diagnostics (gate skips and
// "went live") so a busy pool cannot flood the log. Keyed by AccountManager so
// each proxy instance (and each test server) has its own window.
const CODEX_PRESTREAM_DIAG_THROTTLE_MS = 60_000;
const codexPrestreamDiagSeen = new WeakMap();
function codexPrestreamDiagAllowed(accountManager, account, reason) {
  if (!accountManager) return true;
  let seen = codexPrestreamDiagSeen.get(accountManager);
  if (!seen) { seen = new Map(); codexPrestreamDiagSeen.set(accountManager, seen); }
  const key = `${account?.name ?? '?'} ${reason}`;
  const now = Date.now();
  const last = seen.get(key);
  if (last != null && now - last < CODEX_PRESTREAM_DIAG_THROTTLE_MS) return false;
  seen.set(key, now);
  return true;
}
// Encodings the stager can classify through a side decoder (the raw bytes are
// what gets staged and forwarded; decoding is for classification only). A
// missing/identity header is 'identity'; anything else or multiple encodings
// returns null and keeps the legacy path. The production Codex backend streams
// gzip, so identity-only staging never fired (2026-09-17 deployment).
const CODEX_PRESTREAM_ENCODINGS = new Set(['identity', 'gzip', 'x-gzip', 'deflate', 'br']);
export function codexPrestreamEncodingOf(contentEncoding) {
  const encodings = String(contentEncoding || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);
  if (encodings.length === 0) return 'identity';
  if (encodings.length !== 1) return null;
  return CODEX_PRESTREAM_ENCODINGS.has(encodings[0]) ? encodings[0] : null;
}

// Classify ONE whole SSE frame (the text between blank-line boundaries) for
// the pre-output stager. Exported for unit tests. Returns
//   { kind: 'ack' | 'output' | 'failure', event, code, phase }
// `ack` = comment/ping, a pre-output acknowledgement, or an envelope/reasoning
// frame that carries no user-visible content (keep staging); `output` =
// anything else (go live); `failure` = `response.failed` / `error`.
// `phase` is 'pre' for the acknowledgement phase and 'reasoning' for the
// envelope/reasoning phase (which the tighter reasoning cap is measured from).
export function classifyCodexSseFrame(block) {
  const eventLines = [...block.matchAll(/^event:[ \t]?(.*)$/gm)];
  const dataLines = [...block.matchAll(/^data:[ \t]?(.*)$/gm)].map(m => m[1]);
  let event = eventLines.length ? eventLines[eventLines.length - 1][1].trim() : null;
  let parsed = null;
  if (dataLines.length) {
    const data = dataLines.join('\n').trim();
    if (data.startsWith('{')) {
      try { parsed = JSON.parse(data); } catch { parsed = null; }
    }
    if (event == null && typeof parsed?.type === 'string') event = parsed.type;
  }
  if (event == null && !dataLines.length) return { kind: 'ack', event: null, code: null, phase: 'pre' };
  if (event == null) return { kind: 'output', event: null, code: null, phase: null };
  if (CODEX_PRE_OUTPUT_EVENTS.has(event)) return { kind: 'ack', event, code: null, phase: 'pre' };
  if (CODEX_PRESTREAM_FAILURE_EVENTS.has(event)) {
    const code = parsed?.response?.error?.code ?? parsed?.error?.code ?? parsed?.code ?? null;
    return { kind: 'failure', event, code: typeof code === 'string' ? code : null, phase: null };
  }
  // Envelope/reasoning phase — still nothing user-visible on the wire.
  if (event.startsWith(CODEX_REASONING_EVENT_PREFIX)) {
    return { kind: 'ack', event, code: null, phase: 'reasoning' };
  }
  if (event === 'response.output_item.added') {
    return parsed?.item?.type === 'reasoning'
      ? { kind: 'ack', event, code: null, phase: 'reasoning' }
      : { kind: 'output', event, code: null, phase: null };
  }
  if (event === 'response.content_part.added') {
    const partType = parsed?.part?.type;
    return typeof partType === 'string' && CODEX_REASONING_PART_TYPES.has(partType)
      ? { kind: 'ack', event, code: null, phase: 'reasoning' }
      : { kind: 'output', event, code: null, phase: null };
  }
  return { kind: 'output', event, code: null, phase: null };
}

// A duck-typed web stream that first yields `head` (the staged bytes) and then
// either delegates to the real reader (`tail === 'delegate'`), ends
// (`tail === 'done'`), or rethrows the stored upstream error — so the legacy
// streamResponse path replays a staged attempt byte-for-byte, including how
// it ended. Only the reader methods streamResponse uses are provided.
function resumeStagedStream(reader, head, tail, pendingRead = null) {
  let headPending = head.length > 0;
  const wrapped = {
    async read() {
      if (headPending) {
        headPending = false;
        return { done: false, value: head };
      }
      if (tail === 'delegate') {
        // A read still in flight when staging stopped (time cap) belongs to
        // this stream now — consuming it here keeps its bytes.
        if (pendingRead) {
          const next = pendingRead;
          pendingRead = null;
          return next;
        }
        return reader.read();
      }
      if (tail === 'done') return { done: true, value: undefined };
      throw tail;
    },
    cancel(reason) { return reader.cancel(reason); },
    releaseLock() { reader.releaseLock(); },
  };
  return { getReader: () => wrapped };
}

// Stage whole SSE frames until the first output-bearing frame, a pre-output
// failure, an abnormal end, or the total staging cap. `encoding` is the single
// content-encoding (codexPrestreamEncodingOf): an encoded stream is staged as
// its RAW bytes (byte fidelity for the client, content-encoding forwarded as
// is) and decoded on the side purely to classify frames. The backend may not
// sync-flush per frame, so a raw chunk that decodes to no whole frame simply
// keeps staging (the time and byte caps bound it); frames that only settle at
// EOF are judged then. Anything the decoder cannot settle (decoder error,
// oversized frame) goes live without a replay. Returns
//   { verdict: 'live', capped, resume }               — go live, nothing failed
//   { verdict: 'failed', failure, cancel, resume }    — pre-output failure
// where failure = { kind: 'terminal'|'eof'|'error'|'timeout', event, code,
// replayable }. `resume()` rebuilds the legacy passthrough (staged bytes +
// the original ending); `cancel()` drops the upstream body for a replay.
async function stageCodexPreOutput(webStream, {
  idleTimeoutMs, maxBytes, maxMs, encoding = 'identity',
  reasoningMaxMs = CODEX_PRESTREAM_REASONING_DEFAULT_MS,
}) {
  const reader = webStream.getReader();
  const encoded = encoding !== 'identity';
  const rawFramer = encoded ? null : new SseFramer({ maxBufferedBytes: maxBytes });
  const staged = [];
  let stagedBytes = 0;
  let framesStaged = 0;
  // Set when the first envelope/reasoning frame is staged — the tighter
  // reasoning budget is measured from there, not from the start of staging.
  let reasoningStartedAt = null;
  const startedAt = Date.now();
  // The read that was in flight when the time cap fired: still owned by the
  // reader, so the resumed live stream consumes it first (no byte loss).
  let inflightRead = null;

  // Side decoder for an encoded stream: raw chunks in, decoded whole frames
  // out (collected in decodedFrames). Never forwarded — classification only.
  let decoder = null;
  let decodeFramer = null;
  let decodeFailed = false;
  let flagDecodeFailed = () => {};
  const decodeFailedP = new Promise(resolve => {
    flagDecodeFailed = () => { decodeFailed = true; resolve(); };
  });
  const decodedFrames = [];
  if (encoded) {
    decoder = encoding === 'deflate' ? createInflate()
      : encoding === 'br' ? createBrotliDecompress()
        : createGunzip();
    decodeFramer = new SseFramer({ maxBufferedBytes: maxBytes });
    decoder.on('error', flagDecodeFailed);
    decoder.on('data', chunk => {
      if (decodeFailed) return;
      const out = decodeFramer.push(chunk);
      if (decodeFramer.passthrough) { flagDecodeFailed(); return; }
      if (out?.length) decodedFrames.push(out);
    });
  }
  // Write one raw chunk and wait until the decoder has processed it (zlib
  // emits its output before the write callback; the extra tick covers a
  // deferred 'data' emission), so frames it produced can be judged now.
  const feedDecoder = chunk => Promise.race([
    decodeFailedP,
    new Promise(resolve => {
      if (decodeFailed || decoder.destroyed || decoder.writableEnded) return resolve();
      decoder.write(chunk, () => resolve());
    }),
  ]).then(() => new Promise(resolve => setImmediate(resolve)));
  const finishDecoder = () => new Promise(resolve => {
    if (decodeFailed || decoder.destroyed || decoder.writableEnded) return resolve();
    decoder.once('end', resolve);
    decoder.once('error', resolve);
    decoder.once('close', resolve);
    decoder.end();
  });
  const takeDecodedText = () => decodedFrames.splice(0).map(frame => frame.toString('utf8')).join('');
  const cleanup = () => { decoder?.destroy(); decodeFramer?.dispose(); };

  const head = () => (encoded ? Buffer.concat(staged) : Buffer.concat([...staged, rawFramer.pending]));
  // `reason` is WHY staging ended — logged verbatim so the next investigation
  // does not have to re-derive it from a null event (2026-09-17: `none after 0
  // frames` had exactly one possible cause and it still cost a live bisect):
  //   'output'           an output-bearing frame (`event` names it)
  //   'frame-overflow'   ONE frame exceeded maxBytes; SseFramer gave up framing
  //   'staging-overflow' cumulative staged bytes exceeded maxBytes
  //   'decode-failed'    the side decoder could not settle the frames
  //   'cap' / 'reasoning-cap'  the total / reasoning time budget expired
  const live = (reason, event = null) => {
    cleanup();
    return {
      verdict: 'live',
      reason,
      capped: reason === 'cap',
      reasoningCapped: reason === 'reasoning-cap',
      event,
      frames: framesStaged,
      elapsedMs: Date.now() - startedAt,
      resume: () => resumeStagedStream(reader, head(), 'delegate', inflightRead),
    };
  };
  const failed = (failure, tail) => {
    cleanup();
    return {
      verdict: 'failed',
      failure,
      cancel: () => reader.cancel().catch(() => {}),
      resume: () => resumeStagedStream(reader, head(), tail),
    };
  };
  // Walk whole frames in order so the verdict is independent of how upstream
  // chunked them: an overflow reached BEFORE a failure frame still goes live.
  // Returns a verdict, or null to keep staging. `countBytes` is the identity
  // path (staged bytes ARE the frames); an encoded path counts raw bytes.
  const judge = (text, countBytes) => {
    for (const block of text.split(/\r?\n\r?\n/)) {
      if (countBytes) stagedBytes += Buffer.byteLength(block) + 2;
      if (!block) continue;
      const frame = classifyCodexSseFrame(block);
      framesStaged += 1;
      if (frame.kind === 'output') return live('output', frame.event);
      if (frame.kind === 'failure') {
        const replayable = frame.code == null || CODEX_PRESTREAM_REPLAYABLE_CODES.has(frame.code);
        return failed({ kind: 'terminal', event: frame.event, code: frame.code, replayable }, 'delegate');
      }
      if (frame.phase === 'reasoning' && reasoningStartedAt == null) reasoningStartedAt = Date.now();
      if (stagedBytes > maxBytes) return live('staging-overflow'); // flush and go live
    }
    return null;
  };

  while (true) {
    const totalRemainingMs = maxMs - (Date.now() - startedAt);
    // Once reasoning has started, whichever budget expires first ends staging.
    const reasoningRemainingMs = reasoningStartedAt == null
      ? Infinity
      : reasoningMaxMs - (Date.now() - reasoningStartedAt);
    const reasoningIsSooner = reasoningRemainingMs < totalRemainingMs;
    const remainingMs = reasoningIsSooner ? reasoningRemainingMs : totalRemainingMs;
    if (remainingMs <= 0) return live(reasoningIsSooner ? 'reasoning-cap' : 'cap');
    const capIsSooner = remainingMs <= idleTimeoutMs;
    const capMessage = reasoningIsSooner
      ? CODEX_PRESTREAM_REASONING_CAP_MESSAGE : CODEX_PRESTREAM_CAP_MESSAGE;
    let step;
    try {
      inflightRead = inflightRead ?? reader.read();
      step = await raceTimeout(
        inflightRead,
        Math.max(1, Math.min(idleTimeoutMs, remainingMs)),
        capIsSooner ? capMessage : `Upstream SSE idle timeout after ${idleTimeoutMs}ms`,
      );
      inflightRead = null;
    } catch (err) {
      if (err?.code === 'ETIMEDOUT' && err?.message === CODEX_PRESTREAM_REASONING_CAP_MESSAGE) {
        return live('reasoning-cap'); // flush, go live, never replay
      }
      if (err?.code === 'ETIMEDOUT' && err?.message === CODEX_PRESTREAM_CAP_MESSAGE) {
        return live('cap'); // flush what was staged, keep upstream, never replay
      }
      const timedOut = err?.code === 'ETIMEDOUT' && /^Upstream SSE idle timeout/.test(err?.message || '');
      return failed({ kind: timedOut ? 'timeout' : 'error', event: null, code: null, replayable: true }, err);
    }
    if (step.done) {
      if (encoded) {
        // Frames may only decode at EOF (no sync flush upstream): settle them.
        await finishDecoder();
        if (decodeFailed) return live('decode-failed'); // cannot judge: legacy bytes
        const verdict = judge(takeDecodedText(), false);
        if (verdict) return verdict;
      }
      return failed({ kind: 'eof', event: null, code: null, replayable: true }, 'done');
    }
    if (encoded) {
      const chunk = Buffer.from(step.value); // own copy: staged raw bytes outlive the reader's buffer
      staged.push(chunk);
      stagedBytes += chunk.length;
      await feedDecoder(chunk);
      if (decodeFailed) return live('decode-failed'); // decoder error / oversized frame
      const verdict = judge(takeDecodedText(), false);
      if (verdict) return verdict;
      if (stagedBytes > maxBytes) return live('staging-overflow'); // raw staging overflow
      continue; // no whole frame settled yet: keep staging (caps bound it)
    }
    const out = rawFramer.push(step.value);
    if (!out || out.length === 0) continue; // partial frame still buffering
    staged.push(out);
    if (rawFramer.passthrough) return live('frame-overflow'); // framing abandoned
    const verdict = judge(out.toString('utf8'), true);
    if (verdict) return verdict;
  }
}

function createEncodedSseObserver(contentEncoding, reserveBytes, releaseBytes) {
  const encodings = String(contentEncoding || '')
    .split(',')
    .map(value => value.trim().toLowerCase())
    .filter(value => value && value !== 'identity');
  if (encodings.length !== 1) return null;

  let decoder;
  if (encodings[0] === 'gzip' || encodings[0] === 'x-gzip') decoder = createGunzip();
  else if (encodings[0] === 'deflate') decoder = createInflate();
  else if (encodings[0] === 'br') decoder = createBrotliDecompress();
  else return null;

  const framer = new SseFramer({ reserveBytes, releaseBytes });
  let failed = false;
  let settled = false;
  let resolveFinished;
  const finished = new Promise(resolve => { resolveFinished = resolve; });
  const settle = didFail => {
    failed ||= didFail;
    if (settled) return;
    settled = true;
    resolveFinished();
  };

  decoder.on('data', chunk => {
    if (failed) return;
    const frames = framer.push(chunk);
    if (framer.limitExceeded) {
      failed = true;
      decoder.destroy();
      return;
    }
    if (frames?.length) framer.releaseForwarded(frames.length);
  });
  decoder.once('end', () => settle(false));
  decoder.once('error', () => settle(true));
  decoder.once('close', () => settle(!decoder.readableEnded));

  return {
    async push(chunk) {
      if (failed || decoder.destroyed || decoder.writableEnded) return;
      if (decoder.write(chunk)) return;
      await Promise.race([
        new Promise(resolve => decoder.once('drain', resolve)),
        finished,
      ]);
    },
    async finish() {
      if (!failed && !decoder.destroyed && !decoder.writableEnded) decoder.end();
      await finished;
    },
    get sawResponseCompleted() {
      return !failed && framer.sawResponseCompleted;
    },
    // Which terminal event ended the decoded stream (see SseFramer.terminalEvent),
    // so an encoded codex stream that ends with an upstream `error` /
    // `response.failed` is recognised exactly like an identity-encoded one.
    get terminalEvent() {
      return failed ? null : framer.terminalEvent;
    },
    dispose() {
      decoder.destroy();
      framer.dispose();
    },
  };
}

function isCodexInferenceRequest(req) {
  if (req.method !== 'POST') return false;
  const path = req.url.split('?')[0];
  return /^\/(?:codex\/)?responses(?:\/compact)?$/.test(path);
}

function isCompletedCodexResponse(body) {
  if (!body?.length) return false;
  try {
    const response = JSON.parse(body.toString('utf8'));
    return typeof response?.id === 'string' && response.id.length > 0
      && response.object === 'response'
      && response.status === 'completed';
  } catch {
    return false;
  }
}

// Legacy ceiling for model-tier polling when continuityMaxWaitMs is 0. Deadline
// mode uses the request's overall continuity deadline instead.
const MODEL_EXHAUST_WAIT_PASSES = 10;
const TRANSACTION_MEMORY_BYTES = 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const EMPTY_BYTES = Buffer.alloc(0);
const SSE_EVENT_BOUNDARY = Buffer.from('\n\n');

/**
 * Append `bytes` to the pending raw SSE buffer and split off every complete
 * event on the byte-level "\n\n" boundary. Returns the complete events (raw
 * bytes, boundary stripped) and the remaining incomplete tail — always a copy
 * for the tail so the concatenated chunk can be garbage-collected. Splitting
 * on bytes keeps this exact for any UTF-8 payload: the boundary is ASCII, so it
 * can never fall inside a multi-byte character (a text-level split cannot say
 * the same once a chunk ends mid-character).
 */
function splitSseEvents(pending, bytes) {
  const joined = pending.length === 0
    ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Buffer.concat([pending, bytes]);
  const events = [];
  let start = 0;
  for (
    let idx = joined.indexOf(SSE_EVENT_BOUNDARY, start);
    idx !== -1;
    idx = joined.indexOf(SSE_EVENT_BOUNDARY, start)
  ) {
    events.push(joined.subarray(start, idx));
    start = idx + SSE_EVENT_BOUNDARY.length;
  }
  const rest = start === joined.length ? EMPTY_BYTES : Buffer.from(joined.subarray(start));
  return { events, rest };
}

const SESSION_ID_HEADER = 'x-claude-code-session-id';
const AGENT_ID_HEADER = 'x-claude-code-agent-id';
const SESSION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_SESSION_AFFINITY_MAX_KEYS = 10_000;

// Placeholder key between request start and body parsing (see affinityKeyFor).
// Always replaced before any account is acquired.
const DEFERRED_SESSION_KEY = Object.freeze({ deferred: true });

function isInferencePath(req) {
  return req.method === 'POST' && (req.url || '').split('?')[0] === '/v1/messages';
}

/** Short, non-reversible label for an id in the route log (never the id itself). */
function routeLabel(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 8);
}

/**
 * Stable affinity key objects per Claude Code session id. The account manager
 * keys affinity in a WeakMap, so each id maps to one object; the Map keeps the
 * most recently used ids and drops the oldest past `maxKeys`.
 */
export function createSessionAffinityKeys(maxKeys = DEFAULT_SESSION_AFFINITY_MAX_KEYS) {
  const keys = new Map();
  return {
    get size() { return keys.size; },
    keyFor(sessionId) {
      const key = keys.get(sessionId) ?? { sessionId };
      keys.delete(sessionId);
      keys.set(sessionId, key);
      if (keys.size > maxKeys) keys.delete(keys.keys().next().value);
      return key;
    },
  };
}

const DEFAULT_UPSTREAM_RESPONSE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_STREAM_TOTAL_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_BUFFERED_REQUEST_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_BUFFERED_RESPONSE_BYTES = 256 * 1024 * 1024;
const REQUEST_LOG_BODY_BYTES = 16 * 1024;
// How many DISTINCT accounts must answer 401 to one request before the proxy
// stops blaming the credentials and blames the request. One account rejecting a
// request is account-scoped evidence; two independent accounts rejecting the
// SAME request is evidence about the only variable they share. See
// docs/specs/2026-09-05-auth-401-cascade-guard.md (2026-09-05 incident: one
// request parked most of a pool whose tokens were later proven still valid).
const AUTH_401_CASCADE_THRESHOLD = 2;
// Monotonic stamp identifying WHICH request performed a given 401 park, so a
// cascade rollback only reverts a park it still owns. Process-wide and never
// persisted; it only has to be unique among live parks.
let authParkSeq = 0;

export function createProxyServer(accountManager, config, hooks = {}) {
  const provider = config.provider === 'codex' ? 'codex' : 'anthropic';
  const upstream = config.upstream || (provider === 'codex'
    ? 'https://chatgpt.com/backend-api/codex'
    : 'https://api.anthropic.com');
  const hostTracker = createHostTracker(); // host CPU/RAM for /teamclaude/status
  // Per-launch failure attribution for v2 recovery markers (see recovery-ledger.js).
  const recoveryLedger = new RecoveryLedger();
  const proxyApiKey = config.proxy?.apiKey;
  const logDir = config.logDir || null;
  // How long a request may wait for a per-account concurrency slot to free when
  // every available account is at its cap, before giving up with a 429. 0 = never
  // queue (fail fast). Default 15s.
  const queueTimeoutMs = Number.isFinite(config.overflowQueueTimeoutMs)
    ? Math.max(0, config.overflowQueueTimeoutMs)
    : 15000;
  // Cap the buffered request body. The proxy must buffer the whole body to replay
  // it across accounts on a 429/5xx, so an unbounded body is an unbounded buffer.
  const maxBodyBytes = Number.isFinite(config.maxRequestBytes) && config.maxRequestBytes > 0
    ? config.maxRequestBytes
    : 32 * 1024 * 1024;
  const requestBodyTimeoutMs = Number.isFinite(config.requestBodyTimeoutMs)
      && config.requestBodyTimeoutMs > 0
    ? Math.max(1, Math.floor(config.requestBodyTimeoutMs))
    : 30_000;
  const maxBufferedRequestBytes = Number.isFinite(config.maxBufferedRequestBytes)
      && config.maxBufferedRequestBytes > 0
    ? config.maxBufferedRequestBytes
    : DEFAULT_MAX_BUFFERED_REQUEST_BYTES;
  const supervisedWorker = Boolean(process.env.TEAMCLAUDE_SUPERVISOR_PID);
  // Connection affinity: keep one client connection's sequential requests on the
  // same account for prompt-cache locality (HTTP/1.1 keep-alive reuses the socket
  // for a session's sequential turns). Soft — overflow still spreads. Set
  // `sessionAffinity: false` to route purely by use-or-lose every request instead.
  const sessionAffinity = config.sessionAffinity !== false;
  // Claude Code sends its session id on every request, so a session keeps its
  // account even after the keep-alive socket closes between turns.
  const sessionAffinityKeys = createSessionAffinityKeys();
  // The key is session id + subagent id: a session's main conversation and
  // each of its subagents are separate prompts with separate caches, so they
  // need separate homes (sharing one home made a few parallel subagents fill
  // the main conversation's account and push it to a cold one).
  // Only inference (`POST /v1/messages`) uses the session key: side calls
  // such as count_tokens build no prompt cache. In Anthropic mode the key is
  // session + subagent + the body's top-level model, because the prompt cache
  // is per conversation AND per model (the advisor-tool model used for quota
  // routing is not the cache model). Codex keeps its session key unchanged.
  // `defer`: at request start the body's model is not parsed yet, so an
  // Anthropic inference request gets DEFERRED_SESSION_KEY and its real key is
  // made once, after parsing (a single LRU insert per request).
  const affinityKeyFor = (req, cacheModel = '', defer = false) => {
    if (!sessionAffinity) return null;
    const sessionId = req.headers[SESSION_ID_HEADER];
    if (!(typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId))) return req.socket;
    if (provider !== 'anthropic') return sessionAffinityKeys.keyFor(sessionId);
    if (!isInferencePath(req)) return req.socket;
    if (defer) return DEFERRED_SESSION_KEY;
    const agentId = req.headers[AGENT_ID_HEADER];
    const agent = typeof agentId === 'string' && SESSION_ID_PATTERN.test(agentId) ? agentId : '';
    const model = typeof cacheModel === 'string' && SESSION_ID_PATTERN.test(cacheModel) ? cacheModel : '';
    return sessionAffinityKeys.keyFor(`${sessionId}\u0000${agent}\u0000${model}`);
  };
  const routeLog = config.routeLog !== false;
  // Large-conversation pin: 'shadow' (default) records only, 'on' makes a big
  // conversation wait for its capped home.
  // TEAMCLAUDE_PIN_LARGE=off|shadow|on overrides config `largeConversationPin`.
  if (provider === 'anthropic') {
    accountManager.pinLarge = resolveLargeConversationPin(config.largeConversationPin, process.env.TEAMCLAUDE_PIN_LARGE, routeLog);
    accountManager.onPinShadow = accountManager.pinLarge.mode === 'shadow' ? logPinShadow : null;
    accountManager.onPin = accountManager.pinLarge.mode === 'on' ? logPin : null;
  }
  // After an upstream failure is passed through unreplayed, steer the client's
  // own retry to a different account for this long (0 disables). See
  // AccountManager.noteUpstreamFailure.
  const upstreamFailureAvoidMs = Number.isFinite(config.upstreamFailureAvoidMs)
    ? Math.max(0, config.upstreamFailureAvoidMs)
    : DEFAULT_UPSTREAM_FAILURE_AVOID_MS;
  // Continuity mode keeps Claude Code requests inside the proxy while capacity
  // or upstream rate limits recover, instead of surfacing a terminal-stopping
  // 429. Unit tests can leave it off; the CLI server enables it by default.
  const continuityMode = config.continuityMode === true;
  const continuityMaxWaitMs = normalizeContinuityMaxWaitMs(config.continuityMaxWaitMs);
  const continuityMaxSleepMs = Number.isFinite(config.continuityMaxSleepMs)
    ? Math.max(10, config.continuityMaxSleepMs)
    : 30_000;
  const continuityJitterMs = Number.isFinite(config.continuityJitterMs)
    ? Math.max(0, config.continuityJitterMs)
    : 500;
  const rateLimitFailovers = Number.isFinite(config.rateLimitFailovers)
    ? Math.max(0, Math.floor(config.rateLimitFailovers))
    : 1;
  // Mid-stream recovery: relay SSE one whole event at a time and convert an
  // abnormal upstream end (network death / silent truncation without a terminal
  // event) into a well-formed retryable `overloaded_error` SSE event instead of
  // killing the client socket. Claude Code auto-retries that; it does NOT retry
  // a raw mid-stream connection loss ("Connection closed mid-response").
  // Anthropic-only: the Codex backend's in-stream error contract differs, so
  // codex mode keeps the legacy passthrough. `streamRecovery: false` opts out.
  const streamRecovery = provider === 'anthropic' && config.streamRecovery !== false;
  // Session reserve: the last slice of the fleet's 5-hour quota, kept for work
  // already in progress (see AccountManager.sessionReserveUntil). Anthropic
  // only; 0 (or an invalid value) disables it.
  const sessionReserve = provider === 'anthropic'
    ? (config.sessionReserve === undefined ? 0.05
      : Number.isFinite(config.sessionReserve) && config.sessionReserve > 0 && config.sessionReserve < 1
        ? config.sessionReserve : 0)
    : 0;
  let sessionReserveLogged = false;
  const maxResponseBytes = Number.isFinite(config.maxResponseBytes) && config.maxResponseBytes > 0
    ? Math.floor(config.maxResponseBytes)
    : DEFAULT_MAX_RESPONSE_BYTES;
  const maxBufferedResponseBytes = Number.isFinite(config.maxBufferedResponseBytes)
      && config.maxBufferedResponseBytes > 0
    ? Math.floor(config.maxBufferedResponseBytes)
    : DEFAULT_MAX_BUFFERED_RESPONSE_BYTES;
  const upstreamResponseTimeoutMs = Number.isFinite(config.upstreamResponseTimeoutMs)
      && config.upstreamResponseTimeoutMs > 0
    ? Math.floor(config.upstreamResponseTimeoutMs)
    : DEFAULT_UPSTREAM_RESPONSE_TIMEOUT_MS;
  const streamIdleTimeoutMs = Number.isFinite(config.streamIdleTimeoutMs)
      && config.streamIdleTimeoutMs > 0
    ? Math.floor(config.streamIdleTimeoutMs)
    : DEFAULT_STREAM_IDLE_TIMEOUT_MS;
  const streamTotalTimeoutMs = Number.isFinite(config.streamTotalTimeoutMs)
      && config.streamTotalTimeoutMs > 0
    ? Math.floor(config.streamTotalTimeoutMs)
    : provider === 'anthropic' ? DEFAULT_STREAM_TOTAL_TIMEOUT_MS : null;
  // BYOK compatibility surface (see src/byok.js). Disabled unless the config
  // both enables it and carries its own key — it must not inherit the localhost
  // auth bypass, since any local process can reach the port.
  const byokConfig = normalizeByokConfig(config.byok);
  if (byokConfig.error) {
    console.error(`[TeamClaude] BYOK surface disabled: ${byokConfig.error}`);
  }
  const byokStats = { inflight: 0, admitted: 0, rejected: 0, injected: 0 };

  let globalCooldownUntil = 0;

  const continuity = {
    enabled: continuityMode,
    rateLimitFailovers,
    maxWaitMs: continuityMaxWaitMs,
    maxSleepMs: continuityMaxSleepMs,
    deferMs(milliseconds) {
      const delay = Math.min(Math.max(10, milliseconds), continuityMaxSleepMs);
      globalCooldownUntil = Math.max(globalCooldownUntil, Date.now() + delay);
    },
    async waitGlobal(signal, requestContext = null) {
      const cooldownRemaining = globalCooldownUntil - Date.now();
      if (cooldownRemaining <= 0) return true;
      const deadlineAt = requestContext == null ? null : startContinuityDeadline(requestContext);
      const deadlineRemaining = deadlineAt == null ? Infinity : deadlineAt - Date.now();
      if (deadlineRemaining <= 0) return false;
      const remaining = Math.min(cooldownRemaining, deadlineRemaining);
      if (remaining > 0) await sleepOrAbort(remaining, signal);
      if (remaining > 0 && !signal?.aborted && continuityJitterMs > 0) {
        const jitterRemaining = deadlineAt == null ? Infinity : deadlineAt - Date.now();
        if (jitterRemaining > 0) {
          await sleepOrAbort(
            Math.min(Math.floor(Math.random() * continuityJitterMs), jitterRemaining),
            signal,
          );
        }
      }
      return !signal?.aborted && (deadlineAt == null || Date.now() < deadlineAt);
    },
    async waitFor(seconds, signal, deadlineAt = null) {
      return this.waitForMs(seconds * 1000, signal, deadlineAt);
    },
    async waitForMs(milliseconds, signal, deadlineAt = null) {
      const deadlineRemaining = deadlineAt == null ? Infinity : deadlineAt - Date.now();
      if (deadlineRemaining <= 0) return false;
      const delay = Math.min(
        Math.max(10, milliseconds),
        continuityMaxSleepMs,
        deadlineRemaining,
      );
      await sleepOrAbort(delay, signal);
      return !signal?.aborted && (deadlineAt == null || Date.now() < deadlineAt);
    },
  };
  let requestCounter = 0;
  let inFlightProxied = 0; // proxied (non-status/oauth) requests currently being handled
  let bufferedRequestBytes = 0;
  let bufferedResponseBytes = 0;

  if (logDir) {
    mkdir(logDir, { recursive: true }).catch(() => {});
  }

  // ── Active warm-up ─────────────────────────────────────────────────────────
  // Quota is only learned from real upstream rate-limit headers (Anthropic has no
  // "get my quota" endpoint), so a freshly (re)started proxy shows the whole fleet
  // as "—" until client traffic happens to flow through every account. Active
  // warm-up fixes that: it stages a request template from the first genuine
  // /v1/messages and COMMITS it only after upstream accepts that request (2xx) —
  // so a model/header combo upstream would reject can't seed a template that makes
  // every probe fail. The committed template (exact model + anthropic-version +
  // anthropic-beta + Claude-Code system) is replayed as a minimal probe
  // (max_tokens: 1) against each still-unmeasured account to populate its quota.
  // It fans out once the instant the template commits (right after the first
  // post-restart request) AND periodically (config.warmupIntervalMs, default 5m;
  // 0 = startup-only). Each probe is best-effort and side-effect-light: it never
  // refreshes tokens or mutates account status, reserves a real cap slot so it
  // can't push an account over maxConcurrent, and only learns from a 2xx (or an
  // account-level quota 429). `config.activeWarmup: false` disables it all.
  const activeWarmup = provider === 'anthropic' && config.activeWarmup !== false;
  const codexUsageRefresh = provider === 'codex' && config.codexUsageRefresh !== false;
  const warmupIntervalMs = Number.isFinite(config.warmupIntervalMs)
    ? Math.max(0, config.warmupIntervalMs)
    : 5 * 60 * 1000;
  // A structured organization-access 403 is authoritative for that moment,
  // but external billing/policy changes can restore the account later. Keep it
  // out of client rotation while periodically rechecking with the known-good
  // minimal probe shape. 0 disables only the automatic recheck; TUI R remains
  // an explicit recovery path.
  const subscriptionRecheckIntervalMs = Number.isFinite(config.subscriptionRecheckIntervalMs)
    ? Math.max(0, config.subscriptionRecheckIntervalMs)
    : 15 * 60 * 1000;
  // Active fast lane (codex): max age of an account's authoritative usage data
  // before a completed request on it triggers a background wham/usage re-fetch.
  // 0 disables the fast lane (periodic + startup refresh stay on).
  const codexUsageActiveMs = Number.isFinite(config.codexUsageActiveMs)
    ? Math.max(0, config.codexUsageActiveMs)
    : 60_000;
  // Reset credits (codex): automatic redemption policy. `enabled` gates only
  // the automatic triggers; the local operator endpoint always works in codex
  // mode. See src/codex-reset-credits.js + docs/specs/2026-09-05-codex-reset-credits.md.
  const resetCredits = normalizeCodexResetCreditsConfig(config, provider);
  // Credits (codex): once an account's included quota is spent it stays
  // routable on its credit balance, ranked after every account with included
  // quota left (AccountManager._creditRoutable). Default on in codex mode;
  // `codexUseCredits: false` restores "exhausted = unavailable".
  accountManager.codexUseCredits = provider === 'codex' && config.codexUseCredits !== false;
  // Per-model price overrides for the API-key spend ledger (src/api-pricing.js).
  accountManager.setApiPricing?.(config.apiPricing);
  const codexCreditRefusalMs = Number.isFinite(config.codexCreditRefusalMs) && config.codexCreditRefusalMs > 0
    ? config.codexCreditRefusalMs
    : DEFAULT_CODEX_CREDIT_REFUSAL_MS;
  // Free reset credits come before paid credits: while an automatic
  // redemption is possible, credit accounts stay out of selection so the
  // request reaches the reset-credit dead end below first. The candidate
  // check never calls back into _isAvailable (no recursion).
  accountManager.creditDeferral = accountManager.codexUseCredits && resetCredits.enabled
    // `scope` = accounts this request may not use; their reset credits cannot
    // serve it, so they must not defer it either.
    // A request whose reset-credit pass is already charged cannot redeem
    // again, so nothing is left to defer to.
    ? (model, scope = null) => scope?.resetCreditsSpent !== true
      && rankCodexResetCreditCandidates(
        accountManager.accounts.filter(a => !(scope && scope.has(a))),
        resetCreditEligibilityOptions(model)).length > 0
    : null;
  // Auto-quarantine (codex): consecutive terminal (401/403) auth failures on
  // the wham/usage poll before the proxy escalates to a forced token refresh
  // plus a confirm re-poll. In-memory streak; the poll cadence is the pacing.
  const codexAuthFailureThreshold = Number.isFinite(config.codexAuthFailureThreshold)
    && config.codexAuthFailureThreshold >= 1
    ? Math.floor(config.codexAuthFailureThreshold)
    : 3;
  const WARMUP_PROBE_TIMEOUT_MS = 15_000;
  let probeTemplate = null;   // committed { model, version, beta, system } — only after a 2xx
  let staleRecheckTemplate = null;
  let warmupInFlight = false; // guard against overlapping fan-outs
  let codexRefreshPromise = null;
  let warmupClosed = false;   // set on server close: stop scheduling, abort in-flight probes
  const warmupAbort = new AbortController();

  // Stage a candidate template from a genuine /v1/messages request WITHOUT
  // committing — we only trust the shape once upstream has accepted it (see
  // commitProbeTemplate). Path-exact so /v1/messages/count_tokens isn't taken for
  // inference. Returns the candidate (or null). Called AFTER the response (the
  // caller decides whether a commit/upgrade is even possible), so the body
  // parse is only ever paid for the one or two requests that actually commit.
  function stageProbeTemplate(req, body) {
    if (!activeWarmup) return null;
    if (req.method !== 'POST' || req.url.split('?')[0] !== '/v1/messages') return null;
    let json;
    try { json = JSON.parse(body.toString()); } catch { return null; }
    if (!json || typeof json.model !== 'string') return null;
    return {
      model: json.model,
      version: req.headers['anthropic-version'] || '2023-06-01',
      beta: req.headers['anthropic-beta'] || null,
      system: json.system ?? null,
    };
  }

  // Commit a staged template once its request succeeded (2xx), then fan out so
  // the rest of the fleet is measured within seconds of the first post-restart
  // request. The MODEL matters beyond acceptance: model-scoped weekly windows
  // (7d_oi — the "Fable" weekly limit) only appear on responses to requests for
  // that model tier, so probes replaying e.g. a haiku-shaped template can never
  // refresh the Fbl numbers. Therefore exactly one one-way UPGRADE is allowed:
  // a shape whose own response carried a 7d_* window (elicitsModelWeekly)
  // replaces a committed shape that didn't. No model names are hardcoded — the
  // template converges to whatever tier actually reports the extra window.
  function commitProbeTemplate(candidate, status, elicitsModelWeekly = false) {
    if (!activeWarmup || warmupClosed) return;
    if (!(status >= 200 && status < 300)) return; // only trust an accepted shape
    // A template RESTORED from the last run's snapshot is provisional: it let
    // probes work before any traffic, but upstream accepted it in a previous
    // process — the model may have been retired since. The first freshly
    // accepted shape therefore always replaces it (fresh evidence wins; the
    // Fable-window upgrade then re-applies organically among fresh commits).
    if (probeTemplate && !probeTemplate._restored
        && (probeTemplate._elicitsModelWeekly || !elicitsModelWeekly)) return;
    probeTemplate = { ...candidate, _elicitsModelWeekly: elicitsModelWeekly };
    if (modelQuotaLabel(candidate.model)) {
      staleRecheckTemplate = probeTemplate;
    }
    setImmediate(() => {
      warmupUnmeasured();
      recheckSubscriptionDisabled();
      recheckStaleNearQuota();
    });
    // Note: the already-measured accounts still missing their Fable window are
    // healed by the periodic top-up pass (topUpModelWeekly) and by an on-demand
    // R — NOT here. Kicking a top-up off this commit would race a concurrent R's
    // refreshQuotaAll (both set `_warming`), skewing its M/N count for no real
    // gain, since the periodic pass fills the same windows within one interval.
  }

  function buildProbeBody(t) {
    const b = { model: t.model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };
    if (t.system != null) b.system = t.system; // mirror the real request (OAuth requires the system prompt)
    return JSON.stringify(b);
  }

  // A probe fetch is bounded by BOTH a timeout and server-close, so a scheduled or
  // in-flight probe can't keep sending a credentialed request after teardown.
  // Returns { signal, cleanup }: the caller MUST call cleanup() when the probe
  // settles (success OR failure) so a fast probe doesn't leave its 15s timer and
  // its warmupAbort listener dangling until the timeout fires.
  function probeSignal() {
    const ac = new AbortController();
    if (warmupAbort.signal.aborted) { ac.abort(); return { signal: ac.signal, cleanup() {} }; }
    const onClose = () => ac.abort();
    warmupAbort.signal.addEventListener('abort', onClose, { once: true });
    const t = setTimeout(() => ac.abort(), WARMUP_PROBE_TIMEOUT_MS);
    t.unref?.();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(t);
      warmupAbort.signal.removeEventListener('abort', onClose);
    };
    return { signal: ac.signal, cleanup };
  }

  function codexUsageEndpoint() {
    const url = new URL(upstream);
    url.pathname = `${url.pathname.replace(/\/codex\/?$/, '').replace(/\/$/, '')}/wham/usage`;
    url.search = '';
    url.hash = '';
    return url.toString();
  }

  async function refreshCodexAccount(account) {
    if (warmupClosed || !account.credential) return false;
    const outcome = await fetchCodexUsageOnce(account);
    await watchCodexAuthOutcome(account, outcome);
    const ok = outcome.applied;
    // Failure visibility without 60s-cadence spam: log once per failure STREAK
    // (first failure after a success), and once on recovery. A teardown abort
    // (warmupClosed) or a removed account is not a data-staleness signal.
    if (ok) {
      if (account._usageRefreshFailed) {
        account._usageRefreshFailed = false;
        console.log(`[TeamClaude] Codex usage refresh recovered for "${account.name}"`);
      }
    } else if (!warmupClosed
        && accountManager.accounts[account.index] === account
        && !account._usageRefreshFailed) {
      account._usageRefreshFailed = true;
      console.error(`[TeamClaude] Codex usage refresh failed for "${account.name}" — usage data stays stale until a refresh succeeds`);
    }
    return ok;
  }

  async function fetchCodexUsageOnce(account) {
    const probe = probeSignal();
    try {
      const headers = {
        accept: 'application/json',
        authorization: `Bearer ${account.credential}`,
      };
      if (account.accountId) headers['chatgpt-account-id'] = account.accountId;
      const polledAt = Date.now();
      const res = await fetch(codexUsageEndpoint(), { headers, signal: probe.signal });
      if (!res.ok) {
        await res.body?.cancel();
        // 401/403 are credential verdicts from the backend — the only terminal
        // auth evidence a poll can carry. 5xx/429/anything else is transient
        // noise and (as before) never mutates account state.
        return {
          applied: false,
          authOk: false,
          terminalAuth: res.status === 401 || res.status === 403,
        };
      }
      // A 2xx from the backend proves connectivity on its own, so a
      // transport-only park lifts before the body is parsed: an empty or
      // malformed payload must not keep the account excluded.
      if (accountManager.accounts[account.index] === account) {
        accountManager.clearSendFailure(account, { evidenceSince: polledAt });
      }
      const payload = await res.json();
      if (accountManager.accounts[account.index] !== account) {
        return { applied: false, authOk: false, terminalAuth: false };
      }
      const applied = accountManager.updateCodexUsage(account, payload);
      if (applied) {
        accountManager.markAccountSuccess(account);
        await accountManager.waitForAccountFlag(account).catch(err => {
          console.error(`[TeamClaude] Failed to persist subscription recovery for "${account.name}": ${err.message}`);
        });
      }
      return { applied, authOk: true, terminalAuth: false };
    } catch {
      // Network error / timeout / unparseable 2xx body: non-terminal.
      return { applied: false, authOk: false, terminalAuth: false };
    } finally {
      probe.cleanup();
    }
  }

  // Auto subscription-termination detection: usage polls double as credential
  // health checks. Only a streak of terminal (401/403) poll failures — never a
  // single one, and never 5xx/network noise — escalates, and even then the
  // account is parked only after a forced refresh + confirm re-poll agrees.
  // Accounts parked here are tagged `_errorFromUsagePoll`, which scopes the
  // automatic poll-success recovery in markAccountSuccess to THIS quarantine
  // (request-path 401 parks keep their stricter healing rules). Streaks are
  // in-memory only; a restart starts clean. Any positive auth evidence resets
  // the streak: a valid poll here, and a completed inference / applied poll via
  // markAccountSuccess — so an account that is actively serving traffic cannot
  // be quarantined by usage-endpoint-only 401/403s.
  async function watchCodexAuthOutcome(account, outcome) {
    if (warmupClosed || accountManager.accounts[account.index] !== account) return;
    if (outcome.authOk) {
      account._usageAuthStreak = 0;
      return;
    }
    if (!outcome.terminalAuth) return; // transient noise: streak neither grows nor resets
    if (account.status === 'error') return; // already parked — polls continue only for recovery
    const streak = (account._usageAuthStreak ?? 0) + 1;
    account._usageAuthStreak = streak;
    if (streak < codexAuthFailureThreshold) return;
    // Escalating consumes the streak: whatever the verdict below, the next
    // escalation needs a fresh streak (the poll interval is the pacing).
    account._usageAuthStreak = 0;
    await confirmCodexAuthFailure(account);
  }

  async function confirmCodexAuthFailure(account) {
    // Step 1: one forced token refresh. A terminal refresh failure (401 /
    // invalid_grant) parks the account inside ensureTokenFresh — including the
    // r7 delegation to subscription-ended when a declared cancellation is due.
    await accountManager.ensureTokenFresh(account, true)
      .catch(() => { /* terminal failures are handled inside ensureTokenFresh */ });
    if (warmupClosed || accountManager.accounts[account.index] !== account) return;
    if (account.status === 'error') {
      // Attribute the park precisely: during the awaited refresh the
      // request-path 401 handler may have parked this account itself
      // ('auth-revoked', `_errorFromRefresh` false). Only a refresh-caused
      // park (`_errorFromRefresh` true — set by ensureTokenFresh's terminal
      // failure, including the r7 subscription-ended delegation's
      // refresh-failed entry) belongs to THIS escalation; claiming a
      // request-path park would make it poll-healable, breaking the pinned
      // "request-path parks keep their stricter healing" contract.
      if (account._errorFromRefresh === true) account._errorFromUsagePoll = true;
      return;
    }
    // Step 2: re-poll once with the (possibly refreshed) credential. Terminal
    // again = a live token the backend still rejects → quarantine. A healthy
    // or inconclusive confirm leaves the account alone.
    const confirm = await fetchCodexUsageOnce(account);
    if (warmupClosed || accountManager.accounts[account.index] !== account) return;
    if (confirm.authOk || !confirm.terminalAuth) return;
    // Parked by another path while the re-poll was in flight: that park keeps
    // its own healing rules — never re-mark or re-tag it here.
    if (account.status === 'error') return;
    // Circuit breaker: poll-only evidence must never park the LAST available
    // account. If the whole fleet is truly dead, real request traffic (or a
    // terminal token refresh) still parks the final account on request-path
    // evidence; a usage-endpoint-only outage must not empty an idle pool.
    // The streak stays consumed — the next threshold re-judges availability.
    if (!accountManager.hasOtherAvailableAccount(account)) {
      console.error(`[TeamClaude] Codex account "${account.name}" failed the usage-poll auth confirmation, but it is the last available account — quarantine deferred (re-judged on the next failure streak)`);
      return;
    }
    accountManager.markAuthenticationError(account, 'auth-revoked');
    // Tag synchronously with the park (no await in between): a concurrent
    // request-path park can never be mistaken for this one.
    if (account.status === 'error') account._errorFromUsagePoll = true;
    console.error(`[TeamClaude] Codex account "${account.name}" quarantined: usage polls and a fresh token both rejected (auto-recovers on a valid usage poll)`);
    await accountManager.waitForAccountFlag(account).catch(err => {
      console.error(`[TeamClaude] Failed to persist subscription metadata for "${account.name}": ${err.message}`);
    });
  }

  async function refreshCodexQuotaAll() {
    if (!codexUsageRefresh || warmupClosed) return -1;
    if (codexRefreshPromise) return codexRefreshPromise;
    codexRefreshPromise = (async () => {
      while (!warmupClosed) {
        const targets = accountManager.accounts.filter(a => a.provider === 'codex' && a.credential);
        const outcomes = await Promise.all(targets.map(refreshCodexAccount));
        const current = accountManager.accounts.filter(a => a.provider === 'codex' && a.credential);
        if (targets.length === current.length && targets.every((account, i) => account === current[i])) {
          return {
            targets: targets.length,
            measured: outcomes.filter(Boolean).length,
          };
        }
      }
      return -1;
    })();
    try {
      return await codexRefreshPromise;
    } finally {
      codexRefreshPromise = null;
    }
  }

  // Active fast lane: called from the request-completion path (the finally that
  // releases the concurrency slot — runs for SSE and non-SSE alike) with the
  // account that served the request. When that account's authoritative usage
  // stamp (quota.codexUsageAt — set only by the wham/usage apply, never by
  // per-response headers) is older than codexUsageActiveMs, kick a background
  // refreshCodexAccount. Fire-and-forget: it must never block, delay, or fail
  // the response path, and _usageRefreshing keeps it single-flight per account
  // (a failed attempt doesn't stamp freshness, so the next completed request
  // simply retries).
  function maybeRefreshCodexUsage(account) {
    if (!codexUsageRefresh || warmupClosed || codexUsageActiveMs <= 0) return;
    if (!account || account.provider !== 'codex' || account._usageRefreshing) return;
    if (accountManager.accounts[account.index] !== account) return;
    if (Date.now() - (account.quota?.codexUsageAt ?? 0) < codexUsageActiveMs) return;
    account._usageRefreshing = true;
    Promise.resolve()
      .then(() => refreshCodexAccount(account))
      .catch(() => { /* refreshCodexAccount is already best-effort */ })
      .finally(() => { account._usageRefreshing = false; });
  }

  // Codex reset credits. One redemption attempt per account at a time; the
  // outcome is folded into the account at once (a "reset" makes it routable
  // again immediately) and an authoritative wham/usage refresh follows shortly
  // after so the meter reflects the backend's view. Best-effort throughout —
  // a failure here never breaks the request path, it just falls through to the
  // existing exhaustion handling.
  const RESET_CREDIT_REFRESH_DELAY_MS = 1500;
  const RESET_CREDIT_NO_CANDIDATE_LOG_MS = 60_000;
  let resetCreditNoCandidateLoggedAt = 0;
  const NO_RESET = Object.freeze({ reset: false, kind: 'no-spend', outcome: null });

  function resetCreditEligibilityOptions(model = null) {
    return {
      reserve: resetCredits.reserve,
      cooldownMs: resetCredits.cooldownMs,
      isExhausted: candidate => accountManager.isExhausted(candidate),
      // A reset on an account quarantined for the requested model restores
      // quota nobody can use for this request.
      canServe: candidate => !accountManager._isModelUnsupported(candidate, model),
    };
  }

  function scheduleResetCreditUsageRefresh(account) {
    if (!codexUsageRefresh || warmupClosed) return;
    const timer = setTimeout(() => {
      if (warmupClosed || accountManager.accounts[account.index] !== account) return;
      refreshCodexAccount(account).catch(() => { /* best-effort */ });
    }, RESET_CREDIT_REFRESH_DELAY_MS);
    timer.unref?.();
  }

  // One redemption attempt on one account. Returns { reset, kind, outcome }:
  // `reset` = routable again; `kind` classifies the attempt for the fleet walk
  // (see codexResetCreditOutcomeKind). `enforceEligibility` applies the
  // automatic-policy guards (credits known/reserve/cooldown/exhausted/can
  // serve); the operator endpoint passes false. Single-flight per account.
  async function redeemCodexResetCredit(account, reason, { enforceEligibility = true, model = null } = {}) {
    if (provider !== 'codex' || !account || account.provider !== 'codex') return NO_RESET;
    if (enforceEligibility) {
      const verdict = codexResetCreditEligibility(account, resetCreditEligibilityOptions(model));
      if (!verdict.eligible) return NO_RESET;
    }
    if (account._resetCreditPromise) return account._resetCreditPromise;
    account._resetCreditPromise = (async () => {
      try {
        // ensureTokenFresh never throws — a failed refresh only logs and may
        // park the account — so judge the result, not an exception.
        await accountManager.ensureTokenFresh(account);
        if (accountManager.accounts[account.index] !== account) return NO_RESET;
        if (!account.credential || account.status === 'error' || account.authRevoked === true
            || isTokenExpiringSoon(account.expiresAt)) {
          const outcome = { ok: false, code: 'token_refresh_failed', windowsReset: null, status: null, error: null };
          applyCodexResetCreditOutcome(account, outcome);
          console.error(`[TeamCodex] Reset credit on "${account.name}" (${reason}) skipped — credential unusable (status ${account.status})`);
          return { reset: false, kind: 'no-spend', outcome };
        }
        // Durable intent BEFORE the POST: stamp the cooldown as "pending" and
        // ask the host to persist the quota snapshot now. If the process dies
        // after the backend consumed the credit but before the outcome lands,
        // a restart still sees the cooldown (and the poll reconciles the
        // count) instead of redeeming this account a second time.
        account.quota.codexResetCreditLastAt = Date.now();
        account.quota.codexResetCreditLastOutcome = 'pending';
        hooks.onResetCreditLedger?.(account);
        const outcome = await consumeCodexResetCredit({
          account,
          upstream,
          timeoutMs: resetCredits.timeoutMs,
        });
        const reset = applyCodexResetCreditOutcome(account, outcome);
        const kind = codexResetCreditOutcomeKind(outcome);
        // …and persist the real outcome right away (the periodic snapshot is
        // 60 s apart and the exit handler does not run on SIGKILL).
        hooks.onResetCreditLedger?.(account);
        if (reset) {
          console.log(`[TeamCodex] Reset credit redeemed on "${account.name}" (${reason}): windows_reset=${outcome.windowsReset ?? '?'}, credits left=${account.quota.codexResetCredits ?? '?'}`);
        } else if (kind === 'spent-no-reset') {
          console.error(`[TeamCodex] Reset credit SPENT on "${account.name}" (${reason}) but the backend reset no windows (windows_reset=0); credits left=${account.quota.codexResetCredits ?? '?'}`);
        } else if (kind === 'indeterminate') {
          console.error(`[TeamCodex] Reset credit on "${account.name}" (${reason}) indeterminate: ${outcome.code}${outcome.error ? ` — ${outcome.error}` : ''}; refreshing usage, not trying other accounts this pass`);
        } else {
          console.log(`[TeamCodex] Reset credit NOT applied on "${account.name}" (${reason}): ${outcome.code}${outcome.error ? ` — ${outcome.error}` : ''}`);
        }
        // Re-read the authoritative meter after ANY attempt: a reset must be
        // confirmed, and an indeterminate/unexpected answer may have changed
        // the backend state without telling us.
        scheduleResetCreditUsageRefresh(account);
        return { reset, kind, outcome };
      } finally {
        account._resetCreditPromise = null;
      }
    })();
    return account._resetCreditPromise;
  }

  // Fleet-level automatic redemption: walk the eligible exhausted accounts
  // (most credits first). Stops at the first reset, and ALSO after any
  // attempt that may have spent a credit (spent-no-reset / indeterminate) —
  // moving on to the next account after those is the double-spend path.
  // Returns true when at least one account is routable again.
  // Returns { redeemed, chargePass }: `chargePass` is true when at least one
  // attempt may have spent a credit (reset / spent-no-reset / indeterminate),
  // so the caller charges the request's single pass only for spend-capable
  // work — a walk with no eligible candidate leaves the pass unspent.
  async function redeemCodexResetCreditForFleet(accounts, reason, model = null, resolved = null) {
    const nothing = { redeemed: false, chargePass: false };
    if (!resetCredits.enabled || warmupClosed) return nothing;
    // "Has the dead end been resolved by someone else?" — judged with the
    // CALLER's request scope (credential-type exclusions etc.), never with a
    // pool-wide view that could see an account this request cannot use.
    const deadEndResolved = typeof resolved === 'function'
      ? resolved
      : () => accountManager.anyUsable(null, model) || accountManager.anyCapped(null, model);
    const options = resetCreditEligibilityOptions(model);
    const candidates = rankCodexResetCreditCandidates(accounts, options);
    if (candidates.length === 0) {
      const now = Date.now();
      if (now - resetCreditNoCandidateLoggedAt >= RESET_CREDIT_NO_CANDIDATE_LOG_MS) {
        resetCreditNoCandidateLoggedAt = now;
        console.log(`[TeamCodex] Reset credit: no eligible account at the quota dead end (${describeCodexResetCreditCandidates(accounts, options).join(', ') || 'no codex accounts'})`);
      }
      return nothing;
    }
    // A walk that never reached the backend (every candidate re-judged as
    // ineligible) leaves the pass unspent; one that made ANY real attempt —
    // even a definite no-spend answer — charges it, so a request cannot
    // re-POST consume on every wait-loop iteration (cooldown 0 has no other
    // brake). The local NO_RESET sentinel is the "no attempt" marker.
    let attempted = false;
    for (const candidate of candidates) {
      // Re-judge right before acting: another request or the operator
      // endpoint may have redeemed (or exhausted the credits of) this
      // candidate while an earlier candidate's consume was in flight.
      const result = await redeemCodexResetCredit(candidate, reason, { enforceEligibility: true, model });
      if (result !== NO_RESET) attempted = true;
      if (result.reset) return { redeemed: true, chargePass: true };
      if (result.kind !== 'no-spend') return { redeemed: false, chargePass: true };
      // The dead end may have been resolved by someone else (operator reset,
      // another request's pass, a window rollover) while this attempt was in
      // flight: yield to the routable account instead of spending on the next.
      if (deadEndResolved()) return { redeemed: true, chargePass: attempted };
    }
    return { redeemed: false, chargePass: attempted };
  }

  // Handed to forwardRequest through ctx: null when automatic redemption is
  // off, so the request path stays byte-identical to the pre-feature behavior.
  const resetCreditController = resetCredits.enabled
    ? {
        policy: resetCredits.policy,
        fleet: redeemCodexResetCreditForFleet,
        // Returns the full { reset, kind } so the 429 branch can charge the
        // request's single pass for ANY outcome that may have spent a credit.
        account: (account, reason, model = null) =>
          redeemCodexResetCredit(account, reason, { enforceEligibility: true, model }),
      }
    : null;

  // Probe one account: send a minimal /v1/messages with its own auth and fold the
  // rate-limit headers into its quota. Best-effort and side-effect-light:
  //  - Never refreshes tokens — a background refresh failure could mark the account
  //    'error' and pull it from rotation before any real request proved auth. An
  //    OAuth account with an expiring token is left to the client path (which has
  //    the proper 401 → forced-refresh → error handling).
  //  - Does NOT reserve a client concurrency slot. The hard rule is "client traffic
  //    must not break". A probe that shared the per-account cap would inevitably
  //    subtract one client slot, which — with the overflow queue disabled — lets
  //    the proxy itself 429 a client when every slot is momentarily taken (no
  //    account to fail over to). So the cap is left entirely to clients; a probe is
  //    at most ONE extra concurrent request, and only ever on an idle, non-sticky,
  //    unmeasured account (warmupCandidates requires inflight===0; real traffic
  //    concentrates on the *measured* sticky account, not here). maxConcurrent is a
  //    conservative soft cap kept under Anthropic's real per-account limit (see
  //    CLAUDE.md, "the cap is not a hard binding"), so that transient +1 stays
  //    safe — and in the unlikely event it did cause a client rate-429, the
  //    existing 429 failover transparently recovers it, whereas a probe-induced
  //    capacity 429 could not.
  //  - Learns ONLY from a response upstream accepted (2xx) or an account-level
  //    quota 429 ('rejected') — a 4xx / non-exhaustion 429 / 5xx never mutates state.
  async function warmupAccount(account, { force = false, template = probeTemplate } = {}) {
    if (!template || warmupClosed || account._warming) return;
    // Don't refresh from a background probe; skip an OAuth account that needs one.
    if (account.type === 'oauth' && isTokenExpiringSoon(account.expiresAt)) return;
    // Re-confirm it's still an available, unmeasured, idle candidate — unless
    // this is a FORCED re-measure (TUI Reload), which deliberately probes
    // already-measured (and even throttled/near-quota) accounts to pull fresh
    // upstream numbers. The idle/enabled screening for that path lives in
    // refreshQuotaAll.
    if (!force && !accountManager.warmupCandidates().includes(account)) return;
    account._warming = true;
    const probe = probeSignal();
    try {
      const headers = { 'content-type': 'application/json', 'anthropic-version': template.version };
      if (template.beta) headers['anthropic-beta'] = template.beta;
      if (account.type === 'oauth') headers['authorization'] = `Bearer ${account.credential}`;
      else headers['x-api-key'] = account.credential;

      const res = await fetch(`${upstream}/v1/messages`, {
        method: 'POST', headers, body: buildProbeBody(template), signal: probe.signal,
      });
      // A completed 2xx is authoritative proof that this organization can use
      // Claude Code again. Clear the durable quarantine before folding quota so
      // the account immediately returns to selection and the config flag is
      // removed through onAccountFlag.
      if (res.ok && account.subscriptionDisabled
          && accountManager.accounts[account.index] === account) {
        console.log(`[TeamClaude] Subscription access recheck succeeded for "${account.name}" — returning account to rotation`);
        accountManager.setSubscriptionDisabled(account, false);
        delete account._subscriptionRecheckAt;
      }
      const rl = {};
      for (const [k, v] of res.headers.entries()) {
        if (k.startsWith('anthropic-ratelimit-')) rl[k] = v;
      }
      await res.body?.cancel();
      // Learn ONLY from a response upstream accepted (2xx) or an *account-level*
      // quota 429 — one whose `unified-status` is `rejected` (the account is
      // genuinely over its limit). A non-exhaustion 429 (request-rate / global /
      // transient) carries rate-limit headers too but is NOT account state;
      // folding it in would wrongly mark the account measured/unavailable and
      // break best-effort. updateQuota by OBJECT is reindex-safe; still skip a
      // detached (removed-mid-fetch) account.
      const accountExhausted429 = res.status === 429
        && rl['anthropic-ratelimit-unified-status'] === 'rejected';
      if ((res.ok || accountExhausted429) && Object.keys(rl).length
          && accountManager.accounts[account.index] === account) {
        accountManager.updateQuota(account, rl, { status: res.status });
        // Convergence accounting: a probe that leaves the account fully
        // measured resets the fruitless-probe counter; one that leaves it
        // half-measured (a header family missing) counts toward the cap.
        if (accountManager._fullyMeasured(account)) {
          account._partialProbes = 0;
        } else {
          account._partialProbes = (account._partialProbes || 0) + 1;
          account._lastFruitlessProbeAt = Date.now(); // paces the slow retry backstop
        }
        // Model-weekly (Fable) top-up accounting: if this probe's response
        // carried the window, clear the top-up budget; if it did NOT (this
        // account/tier just doesn't report it) count toward the cap so the
        // top-up pass below doesn't probe it forever.
        if (Object.keys(account.quota.modelWeekly).length > 0) account._mwProbes = 0;
        else account._mwProbes = (account._mwProbes || 0) + 1;
        console.log(`[TeamClaude] Warm-up measured account "${account.name}"`);
        return true; // quota actually folded — the forced-refresh path counts these
      } else if (accountManager.accounts[account.index] === account
          && (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429))) {
        // The probe COMPLETED with a DETERMINISTIC fruitless outcome — a 2xx
        // with no rate-limit headers (contract violation that will repeat), or
        // a 4xx (bad shape / revoked auth — same next time). Count it toward
        // the convergence cap so such an upstream/account is not probed every
        // interval forever. Transient trouble — 5xx, a non-exhaustion 429, or
        // a network failure (the catch below) — is deliberately NOT counted: a
        // fully unmeasured account has no reset timestamp, so no sweep would
        // ever clear its counter, and counting a passing blip would abandon it
        // permanently even after upstream recovers.
        account._partialProbes = (account._partialProbes || 0) + 1;
        account._lastFruitlessProbeAt = Date.now(); // paces the slow retry backstop
      }
    } catch (err) {
      // Best-effort: leave the account unmeasured (exactly as before warm-up).
      console.error(`[TeamClaude] Warm-up probe failed for "${account.name}": ${err.message}`);
    } finally {
      probe.cleanup(); // clear the timeout + warmupAbort listener now (not 15s later)
      account._warming = false;
    }
    return false; // skipped, fruitless, or failed — nothing was measured
  }

  // Forced fleet re-measure (TUI Reload / R): probe EVERY idle account —
  // measured or not, ENABLED OR DISABLED — so the dashboard reflects fresh
  // upstream numbers on demand. Usage spent from other devices/sessions never
  // flows through this proxy, so the displayed values can silently drift until
  // the next organic measurement. Disabled accounts are out of *rotation*, not
  // out of *monitoring*: R is an explicit "show me everything" action, and a
  // probe is read-only (it reserves no rotation slot and routes no client
  // traffic), so refreshing a disabled account's dashboard row is safe and is
  // what the user expects. Throttled/near-quota accounts are included on purpose
  // (their exhausted-429 responses still carry authoritative quota headers);
  // only accounts with a request in flight are skipped (that response refreshes
  // them anyway). The convergence budgets are renewed first — an explicit user
  // action is a fresh reason to probe. Returns { targets, measured }, or -1 when
  // no probe template exists yet (nothing has flowed through the proxy, so there
  // is no known-accepted request shape to replay).
  async function refreshQuotaAll() {
    if (provider === 'codex') return refreshCodexQuotaAll();
    if (!activeWarmup || warmupClosed || !probeTemplate) return -1;
    // API keys are excluded: a probe on a key spends paid credit, and their
    // order does not depend on quota headers.
    const targets = accountManager.accounts.filter(a =>
      !isApiKeyAccount(a)
      && (a.status !== 'error' || a.errorReason === 'subscription-disabled')
      && a.inflight === 0 && !a._warming);
    // Revive lapsed tokens FIRST. Background probes never refresh tokens (a
    // background failure could mark an account 'error' before any real request
    // proved auth), so an account that has sat idle past its token lifetime
    // gets silently skipped by warmupAccount's expiring-token guard — the
    // no.1 reason a fleet-wide refresh would quietly update almost nothing.
    // An explicit user action (R) is the right moment to pay that refresh:
    // failures are the same actionable truth the client path would surface.
    await Promise.all(targets.map(a =>
      accountManager.ensureTokenFresh(a).catch(() => { /* surfaces via status/error below */ })));
    const alive = targets.filter(a =>
      a.status !== 'error' || a.errorReason === 'subscription-disabled');
    // Renew both probe budgets — R is an explicit "measure everything now".
    for (const a of alive) { a._partialProbes = 0; a._mwProbes = 0; }
    const outcomes = await Promise.all(alive.map(a => warmupAccount(a, { force: true })));
    // Honest accounting: `targets` is what the user asked to refresh, `measured`
    // is what actually got fresh data — the TUI reports M/N, never a blanket
    // "refreshed N" while probes silently skipped or failed.
    return { targets: targets.length, measured: outcomes.filter(Boolean).length };
  }

  // Model-weekly (Fable) top-up: an account fully measured for 5h/7d but missing
  // its 7d_oi window (measured by lower-tier traffic/probe) is NOT an ordinary
  // warm-up candidate, so nothing re-probes it — its `Fbl` bar stays blank
  // indefinitely. Once the committed template is known to elicit the window,
  // re-probe such accounts (bounded by _mwProbes) so the Fable numbers self-heal
  // within a warm-up interval instead of waiting for the user to press R while
  // that exact account is idle. Force-probes so the fully-measured guard doesn't
  // exclude them; still skips in-flight/disabled/error accounts.
  async function topUpModelWeekly() {
    if (!activeWarmup || warmupClosed || !probeTemplate || !probeTemplate._elicitsModelWeekly) return;
    const targets = accountManager.accounts.filter(a =>
      a.enabled !== false && a.status !== 'error' && a.inflight === 0 && !a._warming
      && accountManager.needsModelWeekly(a));
    if (!targets.length) return;
    await Promise.all(targets.map(a => warmupAccount(a, { force: true })));
  }

  // Partial-quota top-up: after a restart the lazy sweep clears an expired
  // session (5h) window while a still-future weekly (7d) window survives, so an
  // account is measured for one window only. `_isMeasured` (any-data) is already
  // true, so warmupUnmeasured skips it; it isn't fully measured, so
  // needsModelWeekly skips it too — and if the surviving weekly window is
  // exhausted, no real traffic reaches it. Its session/Fable numbers stay a
  // permanent blank. Re-probe such accounts (bounded by _partialProbes) so one
  // response repopulates both windows. Force-probes so the near-quota guard
  // doesn't exclude an exhausted account (its exhausted-429 still carries
  // authoritative 5h/7d headers); still skips in-flight/disabled/error accounts.
  // Unlike topUpModelWeekly this needs no window-eliciting template — any
  // accepted probe shape repopulates the unified windows.
  async function topUpPartialQuota() {
    if (!activeWarmup || warmupClosed || !probeTemplate) return;
    const targets = accountManager.accounts.filter(a =>
      a.enabled !== false && a.status !== 'error' && a.inflight === 0 && !a._warming
      && accountManager.needsPartialRemeasure(a));
    if (!targets.length) return;
    // Revive lapsed tokens FIRST (same rationale as refreshQuotaAll): a partial
    // account is typically weekly-exhausted → out of rotation → zero client
    // traffic → its OAuth token lapses past the 8h lifetime, and warmupAccount
    // deliberately skips expiring-token accounts (background probes never
    // refresh). Without this step the re-probe silently never happens and the
    // session/Fable blanks persist (measured 2026-07-22: 6 accounts stuck).
    // A refresh failure marks the account 'error', which drops it from future
    // targets — no retry loop; a success is one refresh per ~8h, negligible.
    await Promise.all(targets.map(a =>
      accountManager.ensureTokenFresh(a).catch(() => { /* surfaces via status */ })));
    const alive = targets.filter(a => a.status !== 'error');
    if (!alive.length) return;
    await Promise.all(alive.map(a => warmupAccount(a, { force: true })));
  }

  // Revalidate only the narrowly classified organization-access quarantine.
  // Other auth errors stay parked until re-import/login because a generic
  // probe must never revive revoked credentials. Each account is paced before
  // dispatch so overlapping timer/template triggers cannot duplicate probes.
  // Bounded so a fleet that is near quota all at once cannot fan out one
  // upstream probe per account; the rest wait for a later pass.
  // The cap is global across passes, not per call: a short warm-up interval
  // must not stack new batches on probes still waiting for upstream.
  const STALE_RECHECKS_IN_FLIGHT = 4;
  let staleRechecksInFlight = 0;
  // Selection rotates from where the last pass stopped so the cap cannot keep
  // picking the head of the fleet, and a finished probe pulls the next one in
  // without waiting for another timer tick (warmupIntervalMs may be 0).
  let staleRecheckCursor = 0;
  function recheckStaleNearQuota() {
    if (!activeWarmup || warmupClosed || !probeTemplate) return;
    const now = Date.now();
    const accounts = accountManager.accounts;
    for (let step = 0; step < accounts.length; step += 1) {
      if (staleRechecksInFlight >= STALE_RECHECKS_IN_FLIGHT) break;
      const index = (staleRecheckCursor + step) % accounts.length;
      const account = accounts[index];
      if (account.enabled === false || account.status === 'error' || account.authRevoked
          || account.subscriptionDisabled || account.inflight !== 0 || account._warming
          || (account.type === 'oauth' && isTokenExpiringSoon(account.expiresAt))
          || (account.status === 'throttled' && account.rateLimitedUntil
            && account.rateLimitedUntil > now)
          || now < (account._nearQuotaRecheckAt || 0)) continue;
      // Use the model-tier template only when that model window itself is
      // near: its response carries the general windows too, so one probe
      // refreshes both, while a general-only shortage spends no Fable request.
      const modelWindowNear = Boolean(staleRecheckTemplate)
        && accountManager._isModelNearQuota(account, staleRecheckTemplate.model);
      const template = modelWindowNear
        || (staleRecheckTemplate && !accountManager._isNearQuota(account, probeTemplate.model))
        ? staleRecheckTemplate : probeTemplate;
      if (!template || !accountManager._isNearQuota(account, template.model)) continue;
      account._nearQuotaRecheckAt = now + Math.max(60_000, warmupIntervalMs);
      staleRecheckCursor = (index + 1) % accounts.length;
      staleRechecksInFlight += 1;
      void warmupAccount(account, { force: true, template })
        .finally(() => {
          staleRechecksInFlight -= 1;
          setImmediate(recheckStaleNearQuota);
        });
    }
  }

  async function recheckSubscriptionDisabled() {
    if (!activeWarmup || warmupClosed || !probeTemplate
        || subscriptionRecheckIntervalMs <= 0) return;
    const now = Date.now();
    const targets = accountManager.accounts.filter(a =>
      a.enabled !== false && a.subscriptionDisabled === true
      && a.errorReason === 'subscription-disabled'
      && a.inflight === 0 && !a._warming
      && (!a._subscriptionRecheckAt || now >= a._subscriptionRecheckAt));
    if (!targets.length) return;
    for (const account of targets) {
      account._subscriptionRecheckAt = now + subscriptionRecheckIntervalMs;
    }
    await Promise.all(targets.map(async account => {
      await accountManager.ensureTokenFresh(account)
        .catch(() => { /* keep quarantined; the next interval retries */ });
      if (account.errorReason !== 'subscription-disabled') return false;
      return warmupAccount(account, { force: true });
    }));
  }

  // Probe every currently-unmeasured idle account in parallel. Guarded so two
  // triggers (first-commit + the interval) can't run overlapping fan-outs.
  async function warmupUnmeasured() {
    if (!activeWarmup || warmupClosed || !probeTemplate || warmupInFlight) return;
    warmupInFlight = true;
    try {
      await Promise.all(accountManager.warmupCandidates().map(a => warmupAccount(a)));
    } finally {
      warmupInFlight = false;
    }
  }

  // Periodic warm-up: re-measures any account that is still unmeasured — including
  // one whose quota window just reset (its utilization is cleared, so the
  // dashboard reads "—" again) — without waiting for client traffic to reach it.
  let warmupTimer = null;
  if (activeWarmup && warmupIntervalMs > 0) {
    warmupTimer = setInterval(() => {
      // Sweep expired quota windows first: a rolled-over window keeps its
      // account "measured" (with stale values) until some request-path sweep
      // runs, and warm-up only probes UNMEASURED accounts — so without this an
      // idle proxy would never re-measure after a reset. Sweep → unmeasured →
      // the fan-out below re-probes → fresh data → ordering/display update.
      accountManager.sweepExpired();
      warmupUnmeasured();
      topUpPartialQuota(); // heal half-measured accounts (a window swept, the other survives)
      topUpModelWeekly(); // heal fully-measured accounts still missing their Fable window
      recheckStaleNearQuota();
    }, warmupIntervalMs);
    warmupTimer.unref(); // never keep the process alive just for warm-up
  }
  // Subscription recovery has its OWN scheduler. It must not inherit
  // `warmupIntervalMs: 0` (quota startup-only mode), or a later organization
  // access 403 would be parked forever even though automatic rechecks remain
  // enabled. Tick at least once a minute; `_subscriptionRecheckAt` above keeps
  // the configured per-account interval authoritative and prevents early probes.
  let subscriptionRecheckTimer = null;
  if (activeWarmup && subscriptionRecheckIntervalMs > 0) {
    const tickMs = Math.min(subscriptionRecheckIntervalMs, 60_000);
    subscriptionRecheckTimer = setInterval(() => {
      recheckSubscriptionDisabled();
    }, tickMs);
    subscriptionRecheckTimer.unref();
  }
  let codexUsageTimer = null;
  if (codexUsageRefresh) {
    setImmediate(() => { refreshCodexQuotaAll(); });
    if (warmupIntervalMs > 0) {
      codexUsageTimer = setInterval(() => { refreshCodexQuotaAll(); }, warmupIntervalMs);
      codexUsageTimer.unref();
    }
  }

  function rejectEarlyRequest(req, res, statusCode, headers, payload) {
    req.pause();
    res.shouldKeepAlive = false;
    res.once('finish', () => req.destroy());
    res.writeHead(statusCode, { ...headers, connection: 'close' });
    res.end(JSON.stringify(payload));
  }

  function startRequestBodyDeadline(req, res) {
    let timedOut = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      req.off('end', cleanup);
      req.off('aborted', cleanup);
      req.off('error', cleanup);
    };
    const onTimeout = () => {
      timedOut = true;
      cleanup();
      if (!res.headersSent && !res.destroyed) {
        rejectEarlyRequest(req, res, 408, { 'Content-Type': 'application/json' }, {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Request body timed out' },
        });
      } else if (!req.destroyed) {
        req.destroy();
      }
    };
    req.once('end', cleanup);
    req.once('aborted', cleanup);
    req.once('error', cleanup);
    timer = setTimeout(onTimeout, requestBodyTimeoutMs);
    timer.unref();
    return { cleanup, didTimeout: () => timedOut };
  }

  const server = http.createServer(async (req, res) => {
    let bodyDeadline = null;
    try {
      // Auth check — skip for localhost connections
      const clientKey = req.headers['x-api-key'];
      const authorization = req.headers.authorization;
      const hasRecoveryMarker = provider === 'anthropic'
        && hasClaudeRecoveryMarker(authorization);
      const recoveryMarker = provider === 'anthropic'
        ? parseClaudeRecoveryMarker(authorization)
        : null;
      const recoveryAccountUuid = recoveryMarker?.accountUuid ?? null;
      // A v2 marker (with a per-launch handle) does not pin routing; only a v1
      // marker keeps the legacy fail-closed pin to its account.
      const recoveryHandle = recoveryMarker?.handle ?? null;
      const pinnedRecoveryAccountUuid = recoveryHandle === null ? recoveryAccountUuid : null;
      const bearerKey = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : null;
      const remoteAddr = req.socket.remoteAddress;
      const isLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      const isRotateRequest = req.url === '/teamclaude/rotate';

      // BYOK lane. Claude Code never carries this prefix, so no traffic on
      // /v1/... can reach the normalization below — the isolation is structural.
      // Resolved BEFORE the generic auth check because this surface carries its
      // own credential and deliberately does not honor the localhost bypass.
      const byokMatch = byokConfig.enabled
        ? matchByokSurface(req.url, byokConfig.prefix)
        : null;
      if (byokMatch) {
        // Local-only, like the other credentialed surfaces above. The public
        // port is owned by the supervisor, whose own proxy-key check (index.js)
        // rejects a remote request before it can reach this worker — so a
        // remote BYOK client could never authenticate anyway. Saying so here
        // keeps the two layers from disagreeing.
        if (!isLocal) {
          rejectEarlyRequest(req, res, 403, { 'Content-Type': 'application/json' }, {
            type: 'error',
            error: { type: 'permission_error', message: 'The BYOK surface is local-only.' },
          });
          return;
        }
        if (answerByokPreflight(req, res)) return;
        // The control plane (status, rotate, drain), the OAuth relay (which is
        // handled before body normalization and would skip the header scrub),
        // and dot-segment paths all stay off this surface.
        const [byokPathname] = byokMatch.path.split('?');
        if (byokPathname === '/'
          || byokPathname.startsWith('/teamclaude/')
          || byokPathname === '/v1/oauth/token'
          || hasUnsafeSegments(byokMatch.path)) {
          rejectEarlyRequest(req, res, 404, { 'Content-Type': 'application/json' }, {
            type: 'error',
            error: { type: 'not_found_error', message: 'Not available on the BYOK surface.' },
          });
          return;
        }
        if (clientKey !== byokConfig.apiKey && bearerKey !== byokConfig.apiKey) {
          byokStats.rejected += 1;
          rejectEarlyRequest(req, res, 401, { 'Content-Type': 'application/json' }, {
            type: 'error',
            error: { type: 'authentication_error', message: 'Invalid BYOK API key' },
          });
          return;
        }
        // BYOK shares the Claude Code account pool, which has no per-client
        // reservation, so it yields while the pool is thin and never occupies
        // more than its own concurrency slice.
        const verdict = admitByok({
          usableCount: accountManager.getStatus().usableCount,
          byokInflight: byokStats.inflight,
          config: byokConfig,
        });
        if (!verdict.ok) {
          byokStats.rejected += 1;
          rejectEarlyRequest(req, res, 429, {
            'Content-Type': 'application/json',
            'retry-after': String(verdict.retryAfter),
          }, {
            type: 'error',
            error: {
              type: 'rate_limit_error',
              message: verdict.reason === 'headroom'
                ? 'BYOK paused: the account pool is below its usable-account floor.'
                : 'BYOK concurrency limit reached.',
            },
          });
          return;
        }
        req.url = byokMatch.path;
      }
      // Operator trigger for a Codex reset credit. Same trust boundary as
      // rotation: loopback only, proxy API key when one is configured, body-free.
      const isResetCreditRequest = provider === 'codex'
        && req.url.split('?', 1)[0] === '/teamclaude/codex/reset-credit';
      if (hasRecoveryMarker && recoveryAccountUuid == null) {
        rejectEarlyRequest(req, res, 403, { 'Content-Type': 'application/json' }, {
          type: 'error',
          error: { type: 'permission_error', message: 'Invalid Claude recovery routing marker.' },
        });
        return;
      }
      if (hasRecoveryMarker && !isLocal) {
        rejectEarlyRequest(req, res, 403, { 'Content-Type': 'application/json' }, {
          type: 'error',
          error: { type: 'permission_error', message: 'Claude recovery routing is local-only.' },
        });
        return;
      }
      if (isRotateRequest && !isLocal) {
        rejectEarlyRequest(req, res, 403, { 'Content-Type': 'application/json' }, {
          type: 'error',
          error: { type: 'permission_error', message: 'Account rotation is local-only.' },
        });
        return;
      }
      if (isResetCreditRequest && !isLocal) {
        rejectEarlyRequest(req, res, 403, { 'Content-Type': 'application/json' }, {
          type: 'error',
          error: { type: 'permission_error', message: 'Reset credit redemption is local-only.' },
        });
        return;
      }
      if ((isRotateRequest || isResetCreditRequest) && proxyApiKey
          && clientKey !== proxyApiKey && bearerKey !== proxyApiKey) {
        rejectEarlyRequest(req, res, 401, { 'Content-Type': 'application/json' }, {
          type: 'error',
          error: { type: 'authentication_error', message: 'Invalid proxy API key' },
        });
        return;
      }
      if (!isRemoteAuthorized({ isLocal, proxyApiKey, clientKey, bearerKey })) {
        rejectEarlyRequest(req, res, 401, { 'Content-Type': 'application/json' }, {
          type: 'error',
          error: { type: 'authentication_error', message: 'Invalid proxy API key' },
        });
        return;
      }

      if (isRotateRequest) {
        if (req.method !== 'POST') {
          rejectEarlyRequest(
            req,
            res,
            405,
            { 'Content-Type': 'application/json', Allow: 'POST' },
            {
              type: 'error',
              error: { type: 'invalid_request_error', message: 'Account rotation requires POST.' },
            },
          );
          return;
        }
        const contentLength = req.headers['content-length'];
        const bodyFree = (contentLength == null || contentLength === '0')
          && req.headers['transfer-encoding'] == null;
        if (!bodyFree) {
          rejectEarlyRequest(req, res, 400, { 'Content-Type': 'application/json' }, {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Account rotation does not accept a body.' },
          });
          return;
        }
        if (recoveryHandle !== null) {
          // v2: rotate away from the one account whose failure ended this
          // child's last attempts; without that evidence nothing is rotated.
          const rotation = rotateForHandle(recoveryLedger, accountManager, recoveryHandle);
          res.writeHead(rotation.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(rotation.body));
          return;
        }
        const result = accountManager.rotateActiveAccount(null, true, recoveryAccountUuid);
        if (!result.rotated) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'no_alternative_account',
              message: 'No alternate account is available.',
            },
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }

      if (isResetCreditRequest) {
        if (req.method !== 'POST') {
          rejectEarlyRequest(
            req,
            res,
            405,
            { 'Content-Type': 'application/json', Allow: 'POST' },
            {
              type: 'error',
              error: { type: 'invalid_request_error', message: 'Reset credit redemption requires POST.' },
            },
          );
          return;
        }
        const contentLength = req.headers['content-length'];
        const bodyFree = (contentLength == null || contentLength === '0')
          && req.headers['transfer-encoding'] == null;
        if (!bodyFree) {
          rejectEarlyRequest(req, res, 400, { 'Content-Type': 'application/json' }, {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Reset credit redemption does not accept a body; pass ?account=<name>.' },
          });
          return;
        }
        const requestedName = new URL(req.url, 'http://localhost').searchParams.get('account');
        const target = typeof requestedName === 'string' && requestedName.length > 0
          ? accountManager.accounts.find(candidate => candidate.provider === 'codex' && candidate.name === requestedName)
          : null;
        if (!target) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'not_found_error', message: 'Unknown Codex account; pass ?account=<name>.' },
          }));
          return;
        }
        // Explicit operator intent bypasses the automatic policy/eligibility
        // (cooldown, reserve, exhaustion) but keeps the single-flight guard.
        const { reset } = await redeemCodexResetCredit(target, 'operator', { enforceEligibility: false });
        const quota = target.quota || {};
        res.writeHead(reset ? 200 : 409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          account: target.name,
          reset,
          outcome: quota.codexResetCreditLastOutcome ?? null,
          resetCredits: quota.codexResetCredits ?? null,
          unified5h: quota.unified5h ?? null,
          unified7d: quota.unified7d ?? null,
        }));
        return;
      }

      const isStatusRequest = req.method === 'GET' && req.url === '/teamclaude/status';
      const contentLength = req.headers['content-length'];
      const bodyFreeStatus = isStatusRequest
        && (contentLength == null || contentLength === '0')
        && req.headers['transfer-encoding'] == null;

      if (bodyFreeStatus) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // `host` rides along so `teamcodex status` (a separate process) can show
        // the machine the PROXY runs on — CPU% is measured between status calls
        // by the tracker, RAM/loadavg are instantaneous.
        const includeIdentity = isLocal
          && Boolean(proxyApiKey)
          && clientKey === proxyApiKey
          && req.headers['x-teamcodex-status-identity'] === '1';
        res.end(JSON.stringify({
          ...accountManager.getStatus({ includeIdentity }),
          // Capability for `teamclaude run`: this proxy understands v2 recovery
          // markers (per-launch handle, no pin). Launchers seed v1 otherwise.
          ...(includeIdentity && provider === 'anthropic' ? { recoveryHandles: 1 } : {}),
          host: hostTracker.sample(),
          ...(provider === 'codex'
            ? {
                resetCredits: {
                  enabled: resetCredits.enabled,
                  policy: resetCredits.policy,
                  cooldownMs: resetCredits.cooldownMs,
                  reserve: resetCredits.reserve,
                },
                codexCredits: { enabled: accountManager.codexUseCredits },
              }
            : {}),
          ...(includeIdentity ? { lifecycleId: config.lifecycleId || null } : {}),
          byok: byokConfig.enabled
            ? { prefix: byokConfig.prefix, ...byokStats }
            : null,
        }, null, 2));
        return;
      }

      // Everything below buffers a request body (the OAuth relay AND the proxied
      // path) → request count stays within fleet/queue capacity before buffering.
      // Each process reserves its local body copy; the supervisor separately
      // accounts for public-path copies before forwarding to a worker.
      const admissionCapacity = accountManager.totalCapacity();
      if (inFlightProxied >= admissionCapacity) {
        if (byokMatch) byokStats.rejected += 1;
        rejectEarlyRequest(
          req,
          res,
          429,
          { 'Content-Type': 'application/json', 'retry-after': '5' },
          {
            type: 'error',
            error: { type: 'rate_limit_error', message: 'Proxy at capacity; retry shortly.' },
          },
        );
        return;
      }
      inFlightProxied++;
      if (byokMatch) {
        byokStats.inflight += 1;
        byokStats.admitted += 1;
      }
      let requestBufferedBytes = 0;
      let responseBufferedBytes = 0;
      let auxiliaryResponseBytes = 0;
      let logResponseBytes = 0;
      let responseReleased = false;
      let releaseIdleLogReservation = null;
      const reserveRequestBytes = bytes => {
        if (bytes <= 0) return true;
        if (bytes > maxBufferedRequestBytes - bufferedRequestBytes) return false;
        bufferedRequestBytes += bytes;
        requestBufferedBytes += bytes;
        return true;
      };
      const releaseRequestBytes = bytes => {
        if (bytes <= 0) return;
        if (bytes > requestBufferedBytes || bytes > bufferedRequestBytes) {
          throw new Error('Request buffer reservation underflow');
        }
        bufferedRequestBytes -= bytes;
        requestBufferedBytes -= bytes;
      };
      const reserveResponseBytes = bytes => {
        if (bytes <= 0) return true;
        if (responseReleased) return false;
        if (bytes > maxBufferedResponseBytes - bufferedResponseBytes) {
          releaseIdleLogReservation?.();
        }
        if (bytes > maxBufferedResponseBytes - bufferedResponseBytes) return false;
        bufferedResponseBytes += bytes;
        responseBufferedBytes += bytes;
        return true;
      };
      const releaseResponseBytes = () => {
        if (responseReleased) return;
        releaseReservedResponseBytes(responseBufferedBytes);
        responseReleased = true;
      };
      const releaseReservedResponseBytes = bytes => {
        if (bytes <= 0) return;
        if (responseReleased) return;
        if (bytes > responseBufferedBytes || bytes > bufferedResponseBytes) {
          throw new Error('Response buffer reservation underflow');
        }
        bufferedResponseBytes -= bytes;
        responseBufferedBytes -= bytes;
      };
      const reserveAuxiliaryResponseBytes = bytes => {
        if (bytes <= 0) return true;
        if (bytes > maxBufferedResponseBytes - bufferedResponseBytes) return false;
        bufferedResponseBytes += bytes;
        auxiliaryResponseBytes += bytes;
        return true;
      };
      const releaseAuxiliaryResponseBytes = (bytes = auxiliaryResponseBytes) => {
        if (bytes <= 0) return;
        if (bytes > auxiliaryResponseBytes || bytes > bufferedResponseBytes) {
          throw new Error('Auxiliary response buffer reservation underflow');
        }
        bufferedResponseBytes -= bytes;
        auxiliaryResponseBytes -= bytes;
      };
      const reserveLogResponseBytes = bytes => {
        if (bytes <= 0) return true;
        if (bytes > maxBufferedResponseBytes - bufferedResponseBytes) return false;
        bufferedResponseBytes += bytes;
        logResponseBytes += bytes;
        return true;
      };
      const releaseLogResponseBytes = bytes => {
        if (bytes <= 0) return;
        if (bytes > logResponseBytes || bytes > bufferedResponseBytes) {
          throw new Error('Request log buffer reservation underflow');
        }
        bufferedResponseBytes -= bytes;
        logResponseBytes -= bytes;
      };
      const registerIdleLogReservation = release => {
        releaseIdleLogReservation = release;
        return () => {
          if (releaseIdleLogReservation === release) releaseIdleLogReservation = null;
        };
      };
      res.once('finish', releaseResponseBytes);
      res.once('close', releaseResponseBytes);
      bodyDeadline = startRequestBodyDeadline(req, res);
      try {
        const bodyRead = await readRequestBody(req, {
          maxBodyBytes,
          supervisedWorker,
          reserveRequestBytes,
          releaseRequestBytes,
        });
        if (bodyRead.error) {
          const headers = { 'Content-Type': 'application/json' };
          if (bodyRead.error.status === 429) headers['retry-after'] = '5';
          rejectEarlyRequest(req, res, bodyRead.error.status, headers, {
            type: 'error',
            error: {
              type: bodyRead.error.status === 429 ? 'rate_limit_error' : 'invalid_request_error',
              message: bodyRead.error.message,
            },
          });
          return;
        }
        let body = bodyRead.body;

        // Let client token refresh requests pass through to upstream untouched.
        // The proxy manages its own tokens via ensureTokenFresh(); intercepting
        // or rewriting client refreshes would cause token rotation conflicts.
        if (provider === 'anthropic'
            && req.method === 'POST' && req.url === '/v1/oauth/token') {
          await relayRaw(
            req,
            res,
            upstream,
            body,
            maxResponseBytes,
            upstreamResponseTimeoutMs,
            reserveResponseBytes,
            releaseReservedResponseBytes,
          );
          return; // outer finally decrements inFlightProxied
        }

        if (provider === 'codex') {
          body = normalizeCodexRequestBody(req, body);
        }

        // Normalize the BYOK request exactly once, here — not inside
        // forwardRequest, which recurses once per account and would stack the
        // injection. Every retry and model fallback reuses this buffer.
        if (byokMatch) {
          const normalized = applyByokRequest(req, body);
          body = normalized.body;
          if (normalized.injected) byokStats.injected += 1;
        }

        // Track request
        const reqId = ++requestCounter;
        hooks.onRequestStart?.(reqId, { method: req.method, path: req.url });

        // tried429/tried5xx/authRetried/auth401 hold account OBJECTS (not indexes),
        // and `held` is the acquired account OBJECT — both stable across a concurrent
        // removeAccount() re-index, so a release/exclude can't target the wrong account.
        // auth401 = accounts that answered 401 after their refresh chance (cascade
        // guard input + per-request exclusion); authParked = what THIS request parked,
        // kept so a cascade can put it back.
        const ctx = { account: null, status: null, model: null, provider, authRetried: new Set(), auth401: new Set(), authParked: [], authCascade: false, tried429: new Set(), tried5xx: new Set(), overloadRetries: 0, capacityWaits: 0, held: null, queueTimeoutMs, abortSignal: null, affinityKey: affinityKeyFor(req, '', true), upstreamFailureAvoidMs, codexCreditRefusalMs, preferredAccountUuid: pinnedRecoveryAccountUuid, recoveryHandle, recoveryLedger, sawModelWeekly: false, byok: byokMatch != null, continuity, continuityDeadlineAt: null, failedFast: false, last429: null, modelFallbacks: config.modelFallbacks || null, fallbackQueue: undefined, streamRecovery, maxResponseBytes, reserveResponseBytes, releaseReservedResponseBytes, reserveAuxiliaryResponseBytes, releaseAuxiliaryResponseBytes, reserveLogResponseBytes, releaseLogResponseBytes, registerIdleLogReservation, upstreamResponseTimeoutMs, streamIdleTimeoutMs, streamTotalTimeoutMs, subscriptionRecheckIntervalMs, resetCredits: resetCreditController, resetCreditAttempts: 0, resetCreditRetried: new Set(), resetCreditBackstopYielded: false, codexOverloadHeldSince: null };
        ctx.routeLog = routeLog;
        try {
          if (isStatusRequest) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              type: 'error',
              error: { type: 'invalid_request_error', message: 'Status requests must not include a body.' },
            }));
            return;
          }
          const requestModel = extractRequestModel(body);
          ctx.model = requestModel.model;
          ctx.advisorToolIndex = requestModel.advisorToolIndex;
          if (ctx.affinityKey === DEFERRED_SESSION_KEY) {
            ctx.affinityKey = affinityKeyFor(req, requestModel.json?.model);
          }

          // Session reserve: keep the fleet's last 5-hour slice for work in
          // progress — a new user turn waits for the reset, a tool-loop
          // continuation still flows (it is what must not stop mid-change).
          const reserveUntil = sessionReserve > 0 && ctx.byok !== true
            && req.method === 'POST' && req.url.split('?')[0] === '/v1/messages'
            ? accountManager.sessionReserveUntil(sessionReserve, ctx.model)
            : null;
          if (reserveUntil != null && isNewUserTurn(requestModel.json)) {
            const retryAfter = Math.max(1, Math.ceil((reserveUntil - Date.now()) / 1000));
            if (!sessionReserveLogged) {
              sessionReserveLogged = true;
              console.log(`[TeamClaude] Session reserve active — every account is within ${Math.round(sessionReserve * 100)}% of its 5-hour limit; holding new turns for ${retryAfter}s, tool-loop continuations still flow`);
            }
            ctx.status = 429;
            ctx.account = '(session reserve)';
            res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': String(retryAfter) });
            res.end(JSON.stringify({
              type: 'error',
              error: {
                type: 'rate_limit_error',
                message: `Every account is near its 5-hour limit; the remaining session reserve is kept for work already in progress. New requests resume in about ${Math.ceil(retryAfter / 60)} min.`,
              },
            }));
            return;
          }
          if (reserveUntil == null) sessionReserveLogged = false;
          // This request's size for the large-conversation pin: the byte length of
          // a body that parsed as JSON, null (unknown) for anything else.
          ctx.bodyBytes = requestModel.json ? body.length : null;
          requestModel.json = null; // don't hold the parsed body for the request's lifetime

          // Tie an abort signal to client disconnect so a request that's only
          // WAITING in the overflow queue is cancelled if the client goes away —
          // otherwise it would acquire a slot later and be dispatched upstream,
          // burning quota for a response nobody is listening for.
          const ac = new AbortController();
          const onClose = () => ac.abort();
          res.on('close', onClose);
          ctx.abortSignal = ac.signal;
          try {
            await forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
            // Stage + commit the warm-up template AFTER the response: only an
            // upstream-accepted shape (2xx via ctx.status) is trusted, and the
            // response also tells us whether this request's model tier reports
            // the model-scoped weekly windows (ctx.sawModelWeekly → the Fable
            // limit) — the one property worth a one-way template upgrade.
            // A BYOK request carries a synthesized shape, so it must never be
            // promoted to the fleet warm-up template — that would replay a
            // third-party client's prompt across every account's probe.
            if (ctx.advisorToolIndex == null && ctx.byok !== true && !ctx.quotaProbeRepaired
                && (!probeTemplate || probeTemplate._restored
                  || (!probeTemplate._elicitsModelWeekly && ctx.sawModelWeekly))) {
              const candidate = stageProbeTemplate(req, body);
              if (candidate) commitProbeTemplate(candidate, ctx.status, ctx.sawModelWeekly === true);
            }
          } finally {
            res.removeListener('close', onClose);
          }
        } catch (err) {
          if (bodyDeadline.didTimeout()) {
            ctx.status = 408;
          } else {
            ctx.status = ctx.status || 502;
            console.error('[TeamClaude] Unhandled error:', err);
            if (!res.headersSent) {
              res.writeHead(502, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                type: 'error',
                error: { type: 'proxy_error', message: 'Internal proxy error' },
              }));
            }
          }
        } finally {
          // Release the concurrency slot held by this request (if any). A failover
          // releases the previous account before re-acquiring, so at this point only
          // the last-held slot remains; releaseAccount guards against double-release.
          const servedAccount = ctx.held;
          if (ctx.held != null) {
            accountManager.releaseAccount(ctx.held);
            ctx.held = null;
          }
          // Codex fast-lane usage refresh for the account that just finished
          // serving — AFTER the slot release so it can never hold capacity,
          // and fire-and-forget so it can never delay this response.
          if (servedAccount != null) maybeRefreshCodexUsage(servedAccount);
          hooks.onRequestEnd?.(reqId, {
            method: req.method, path: req.url,
            account: ctx.account, status: ctx.status,
          });
        }
      } finally {
        bodyDeadline.cleanup();
        try {
          if (res.writableFinished || res.destroyed) releaseResponseBytes();
        } finally {
          try {
            releaseAuxiliaryResponseBytes();
          } finally {
            try {
              releaseRequestBytes(requestBufferedBytes);
            } finally {
              inFlightProxied--;
              if (byokMatch) byokStats.inflight -= 1;
            }
          }
        }
      }
    } catch (err) {
      if (!bodyDeadline?.didTimeout()) {
        console.error('[TeamClaude] Unhandled error:', err);
      }
    }
  });

  // Shut warm-up down the instant a close is REQUESTED, not when the `'close'`
  // event finally fires — that waits for open keep-alive connections to drain,
  // and during that window the interval could still dispatch a credentialed
  // probe. Wrap server.close() to run the (idempotent) shutdown synchronously;
  // keep the `'close'` handler as a fallback for closes that bypass the method.
  // It stops scheduling new fan-outs (warmupClosed), aborts any in-flight /
  // scheduled probe (warmupAbort), and clears the periodic timer.
  const shutdownWarmup = () => {
    if (warmupClosed) return;
    warmupClosed = true;
    warmupAbort.abort();
    if (warmupTimer) clearInterval(warmupTimer);
    if (subscriptionRecheckTimer) clearInterval(subscriptionRecheckTimer);
    if (codexUsageTimer) clearInterval(codexUsageTimer);
  };
  const closeServer = server.close.bind(server);
  server.close = (cb) => { shutdownWarmup(); return closeServer(cb); };
  server.on('close', shutdownWarmup);

  // Exposed for the TUI Reload path (and tests): forced fleet-wide quota
  // re-measure. Kept off the HTTP surface — it spends real upstream requests,
  // so only a deliberate local action should trigger it.
  server.refreshQuotaAll = refreshQuotaAll;

  // Probe-template persistence (wired into the quota snapshot by index.js).
  // The template is the only known-accepted request shape — without persisting
  // it, a freshly restarted idle proxy can't probe at all: quota restores from
  // the snapshot (accounts read "measured"), no traffic flows, so forced
  // re-measure (TUI R) returns -1 until the first genuine request. Restoring
  // the last run's template closes that gap; it is marked `_restored` so the
  // first freshly accepted shape replaces it (see commitProbeTemplate).
  server.exportProbeTemplate = () => (probeTemplate ? {
    ...probeTemplate,
    _staleRecheckTemplate: staleRecheckTemplate ? { ...staleRecheckTemplate } : null,
  } : null);
  server.importProbeTemplate = (t) => {
    // Never clobber live evidence: a committed-in-this-process template wins.
    if (!activeWarmup || warmupClosed || probeTemplate) return false;
    if (!t || typeof t !== 'object' || typeof t.model !== 'string' || !t.model) return false;
    const restoredStale = t._staleRecheckTemplate;
    probeTemplate = {
      model: t.model,
      version: typeof t.version === 'string' && t.version ? t.version : '2023-06-01',
      beta: typeof t.beta === 'string' && t.beta ? t.beta : null,
      system: t.system ?? null,
      _elicitsModelWeekly: t._elicitsModelWeekly === true,
      _restored: true,
    };
    staleRecheckTemplate = restoredStale && typeof restoredStale === 'object'
      && modelQuotaLabel(restoredStale.model)
      ? {
          model: restoredStale.model,
          version: typeof restoredStale.version === 'string' && restoredStale.version ? restoredStale.version : '2023-06-01',
          beta: typeof restoredStale.beta === 'string' && restoredStale.beta ? restoredStale.beta : null,
          system: restoredStale.system ?? null,
          _elicitsModelWeekly: restoredStale._elicitsModelWeekly === true,
          _restored: true,
        }
      : (modelQuotaLabel(probeTemplate.model) ? probeTemplate : null);
    setImmediate(() => {
      recheckSubscriptionDisabled();
      recheckStaleNearQuota();
    });
    return true;
  };

  return server;
}

async function readRequestBody(
  req,
  { maxBodyBytes, supervisedWorker, reserveRequestBytes, releaseRequestBytes },
) {
  const rawLength = req.headers['content-length'];
  if (rawLength !== undefined) {
    if (Array.isArray(rawLength) || !/^\d+$/.test(rawLength)) {
      return {
        error: { status: 400, message: 'Request Content-Length must be a non-negative integer.' },
      };
    }
    const expectedLength = Number(rawLength);
    if (!Number.isSafeInteger(expectedLength)) {
      return {
        error: { status: 400, message: 'Request Content-Length is outside the supported range.' },
      };
    }
    if (expectedLength > maxBodyBytes) {
      return {
        error: { status: 413, message: `Request body exceeds ${maxBodyBytes} bytes.` },
      };
    }
    if (!reserveRequestBytes(expectedLength)) {
      return {
        error: { status: 429, message: 'Proxy request buffer budget exhausted; retry shortly.' },
      };
    }

    const body = Buffer.allocUnsafe(expectedLength);
    let offset = 0;
    for await (const chunk of req) {
      if (chunk.length > expectedLength - offset) {
        return {
          error: { status: 400, message: 'Request body does not match Content-Length.' },
        };
      }
      chunk.copy(body, offset);
      offset += chunk.length;
    }
    if (offset !== expectedLength) {
      return {
        error: { status: 400, message: 'Request body does not match Content-Length.' },
      };
    }
    return { body };
  }

  if (supervisedWorker) {
    return {
      error: { status: 400, message: 'Supervised requests require an exact Content-Length.' },
    };
  }

  const bodyChunks = [];
  let bodyLen = 0;
  for await (const chunk of req) {
    bodyLen += chunk.length;
    if (bodyLen > maxBodyBytes) {
      return {
        error: { status: 413, message: `Request body exceeds ${maxBodyBytes} bytes.` },
      };
    }
    if (!reserveRequestBytes(chunk.length * 2)) {
      return {
        error: { status: 429, message: 'Proxy request buffer budget exhausted; retry shortly.' },
      };
    }
    bodyChunks.push(chunk);
  }
  const body = Buffer.concat(bodyChunks, bodyLen);
  bodyChunks.length = 0;
  releaseRequestBytes(bodyLen);
  return { body };
}

/**
 * Relay a request to upstream with no header rewriting — pure passthrough.
 */
async function relayRaw(
  req,
  res,
  upstream,
  body,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  upstreamResponseTimeoutMs = DEFAULT_UPSTREAM_RESPONSE_TIMEOUT_MS,
  reserveResponseBytes = () => true,
  releaseResponseBytes = () => {},
) {
  // Abort the relay if the client disconnects, so a hung upstream OAuth endpoint
  // can't pin this connection (and its admission-control inFlightProxied slot)
  // forever. Tied to res 'close'; the listener is removed once we're done.
  const ac = new AbortController();
  const onClose = () => ac.abort();
  res.on('close', onClose);
  const deadline = createUpstreamDeadline(ac.signal, upstreamResponseTimeoutMs);
  try {
    const requestHeaders = {};
    const connectionHeaders = connectionHeaderNames(req.headers.connection);
    for (const [key, value] of Object.entries(req.headers)) {
      const lowerKey = key.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lowerKey) || connectionHeaders.has(lowerKey)) continue;
      if (lowerKey === 'x-api-key' || lowerKey === 'accept-encoding') continue;
      requestHeaders[key] = value;
    }
    if (!requestHeaders['content-type']) requestHeaders['content-type'] = 'application/json';
    if (!requestHeaders.accept) requestHeaders.accept = 'application/json';
    if (!requestHeaders['user-agent']) requestHeaders['user-agent'] = 'node';

    const upstreamRes = await fetch(`${upstream}${req.url}`, {
      method: req.method,
      headers: requestHeaders,
      body: body.length > 0 ? body : undefined,
      redirect: 'manual',
      signal: deadline.signal,
    });

    const responseBody = await readBodyBounded(
      upstreamRes.body,
      maxResponseBytes,
      reserveResponseBytes,
      releaseResponseBytes,
    );
    if (responseBody === null) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'proxy_error', message: 'Upstream response exceeded the proxy limit.' },
      }));
      return;
    }
    const responseHeaders = {};
    const responseConnectionHeaders = connectionHeaderNames(upstreamRes.headers.get('connection'));
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (HOP_BY_HOP_HEADERS.has(key) || responseConnectionHeaders.has(key)) continue;
      if (key === CODEX_RECOVERY_SESSION_HEADER) continue;
      if (key === 'content-encoding' || key === 'content-length') continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(responseBody);
  } catch (err) {
    if (deadline.timedOut && !res.destroyed) {
      console.error('[TeamClaude] Raw relay timed out while waiting for upstream response');
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'proxy_error', message: 'Upstream response timed out.' },
        }));
      }
      return;
    }
    // Client disconnected → we aborted the relay; nothing to respond to.
    if (ac.signal.aborted || res.destroyed) {
      if (!res.writableEnded) res.destroy();
      return;
    }
    console.error('[TeamClaude] Raw relay error:', err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  } finally {
    deadline.dispose();
    res.removeListener('close', onClose);
  }
}

function createUpstreamDeadline(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  const abortFromParent = () => controller.abort();

  if (parentSignal?.aborted) {
    abortFromParent();
  } else {
    parentSignal?.addEventListener('abort', abortFromParent, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
  }

  const stopTimeout = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  return {
    signal: controller.signal,
    get timedOut() { return timedOut; },
    stopTimeout,
    dispose() {
      stopTimeout();
      parentSignal?.removeEventListener('abort', abortFromParent);
    },
  };
}

async function raceTimeout(promise, timeoutMs, message) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(message);
          err.code = 'ETIMEDOUT';
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function readBodyBounded(webStream, maxBytes, reserveBytes = () => true, releaseBytes = () => {}) {
  if (!webStream) return Buffer.alloc(0);
  const reader = webStream.getReader();
  const chunks = [];
  let totalBytes = 0;
  let reservedChunkBytes = 0;
  let finalReservedBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        if (!reserveBytes(totalBytes)) {
          releaseBytes(reservedChunkBytes);
          reservedChunkBytes = 0;
          return null;
        }
        finalReservedBytes = totalBytes;
        let result;
        try {
          result = Buffer.concat(chunks, totalBytes);
        } catch (error) {
          releaseBytes(finalReservedBytes + reservedChunkBytes);
          finalReservedBytes = 0;
          reservedChunkBytes = 0;
          throw error;
        }
        releaseBytes(reservedChunkBytes);
        reservedChunkBytes = 0;
        finalReservedBytes = 0;
        return result;
      }
      const chunk = Buffer.from(value);
      totalBytes += chunk.length;
      if (totalBytes > maxBytes || !reserveBytes(chunk.length)) {
        await reader.cancel().catch(() => {});
        return null;
      }
      reservedChunkBytes += chunk.length;
      chunks.push(chunk);
    }
  } finally {
    if (reservedChunkBytes > 0) releaseBytes(reservedChunkBytes);
    reader.releaseLock();
  }
}

function isClaudeSubscriptionAccessDisabled(body) {
  try {
    const payload = JSON.parse(body.toString());
    return payload?.error?.type === 'permission_error'
      && payload?.error?.details?.error_code === 'oauth_not_allowed_for_organization';
  } catch {
    return false;
  }
}

// B8: Claude Code sends OAuth-only beta flags (`oauth-2025-04-20`) that mean
// nothing on an x-api-key request. For API-key dispatches only, drop the
// `oauth-*` tokens from anthropic-beta and keep every other token as sent; an
// emptied header is removed. Whether upstream actually rejects the flag on a
// key is unmeasured (needs a real key), so this removes only that one family.
function stripOAuthBetaTokens(headers) {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== 'anthropic-beta') continue;
    const raw = Array.isArray(headers[key]) ? headers[key].join(',') : String(headers[key]);
    const tokens = raw.split(',').map(token => token.trim()).filter(Boolean);
    const kept = tokens.filter(token => !token.toLowerCase().startsWith('oauth-'));
    if (kept.length === tokens.length) continue;
    if (kept.length === 0) delete headers[key];
    else headers[key] = kept.join(',');
  }
}

function logTimestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

async function writeRequestLog(logDir, reqId, sections) {
  if (!logDir) return;
  const ts = logTimestamp();
  const filename = `${ts}_${String(reqId).padStart(5, '0')}.log`;
  let file = null;
  try {
    file = await open(join(logDir, filename), 'wx', 0o600);
    for (let index = 0; index < sections.length; index++) {
      if (index > 0) await file.write('\n\n');
      await file.write(sections[index]);
    }
  } catch (err) {
    console.error(`[TeamClaude] Failed to write log: ${err.message}`);
  } finally {
    await file?.close().catch(() => {});
  }
}

function flushRequestLog(logDir, reqId, sections, hooks) {
  if (!logDir || sections.flushing || sections.released || sections.length === 0) return;
  sections.flushing = true;
  void (async () => {
    try {
      await hooks.beforeRequestLogFlush?.();
      await writeRequestLog(logDir, reqId, sections);
    } finally {
      sections.release?.();
    }
  })().catch(err => {
    console.error(`[TeamClaude] Failed to flush log: ${err.message}`);
  });
}

function formatLogBody(heading, body) {
  if (body.length === 0) return `${heading}\n(empty)`;
  const logged = body.subarray(0, REQUEST_LOG_BODY_BYTES).toString('utf8');
  const truncation = body.length > REQUEST_LOG_BODY_BYTES
    ? `\n[log body truncated after ${REQUEST_LOG_BODY_BYTES} of ${body.length} bytes]`
    : '';
  return `${heading} (${body.length} bytes) ===\n${logged}${truncation}`;
}

async function writeStreamRequestLog(logDir, reqId, sections, heading, streamLog, truncation, hooks) {
  if (!logDir || sections.flushing) return;
  sections.flushing = true;
  const ts = logTimestamp();
  const filename = `${ts}_${String(reqId).padStart(5, '0')}.log`;
  let file = null;
  try {
    await hooks.beforeRequestLogFlush?.();
    file = await open(join(logDir, filename), 'wx', 0o600);
    for (let index = 0; index < sections.length; index++) {
      if (index > 0) await file.write('\n\n');
      await file.write(sections[index]);
    }
    if (sections.length > 0) await file.write('\n\n');
    await file.write(`${heading}\n`);
    for (const chunk of streamLog.chunks) await file.write(chunk);
    if (truncation) await file.write(truncation);
  } catch (err) {
    console.error(`[TeamClaude] Failed to write log: ${err.message}`);
  } finally {
    await file?.close().catch(() => {});
    sections.release?.();
  }
}

const CODEX_LOG_HEADER_ALLOWLIST = new Set([
  'accept',
  'content-length',
  'content-type',
  'retry-after',
  'user-agent',
]);

function formatHeaders(headers, metadataOnly = false) {
  const entries = headers.entries ? [...headers.entries()] : Object.entries(headers);
  const sensitive = /^(?:authorization|proxy-authorization|x-api-key|x-goog-api-key|chatgpt-account-id|cookie|set-cookie|(?:x-|openai-)?request-id)$/i;
  return entries
    .filter(([key]) => !sensitive.test(key)
      && (!metadataOnly || CODEX_LOG_HEADER_ALLOWLIST.has(key.toLowerCase())))
    .map(([key, value]) => `  ${key}: ${value}`)
    .join('\n');
}

function formatRequestUrlForLog(url, metadataOnly = false) {
  if (!metadataOnly) return url;
  try {
    const parsed = new URL(url);
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '[invalid-url]';
  }
}

// Candidate transient statuses. A separate method gate permits internal
// failover/backoff only for replay-safe requests; an ambiguous POST passes
// through because a 5xx does not prove the upstream skipped its execution.
const RETRYABLE_STATUS = new Set([500, 502, 503, 504, 507, 529]);
// Default steer-away window after an unreplayed upstream failure (config
// `upstreamFailureAvoidMs`). Long enough to cover a client's own reconnect
// burst (Codex CLI: 5 attempts with backoff), short enough that a healthy
// account is back in rotation well within one warm-up interval.
const DEFAULT_UPSTREAM_FAILURE_AVOID_MS = 30_000;
// Sleep that also resolves immediately if `signal` aborts — so a client that
// disconnects during an overload backoff doesn't keep its account slot reserved
// for the whole (up to multi-second) wait. Cleans up its timer/listener either way.
function sleepOrAbort(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const cleanup = () => { clearTimeout(t); signal?.removeEventListener('abort', onAbort); };
    const onAbort = () => { cleanup(); resolve(); };
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Await `promise`, but stop waiting the instant `signal` aborts (client gone).
// The underlying op (e.g. a coalesced token refresh shared by other requests)
// is NOT cancelled — we only stop *this* request from blocking on it, so its
// account slot can be released promptly. Rejections still propagate.
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => { cleanup(); resolve(); };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { cleanup(); resolve(v); },
      (e) => { cleanup(); reject(e); },
    );
  });
}

// parseInt with a default that HONORS an explicit 0 — unlike `parseInt(...) || def`,
// which discards a valid 0 (0 is falsy). e.g. TEAMCLAUDE_OVERLOAD_RETRIES=0 must
// actually disable proxy-held backoff retries during an incident, not fall back to
// the default. Mirrors the Number.isFinite guard used for reevalIntervalMs in index.js.
const envInt = (name, def) => {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) ? v : def;
};

function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value == null || value === '') return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - nowMs) : 0;
}

/**
 * Does this /v1/messages body start a new user turn (the last user message is
 * typed content) rather than continue an agent loop (it carries a tool_result)?
 * Fails open (false) on anything unparseable, so the session-reserve gate never
 * blocks a request it cannot classify.
 */
export function isNewUserTurn(body) {
  let json = body;
  if (Buffer.isBuffer(body)) {
    try {
      json = JSON.parse(body.toString());
    } catch {
      return false;
    }
  }
  const messages = json?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const last = messages[messages.length - 1];
  if (last?.role !== 'user') return false;
  if (typeof last.content === 'string') return true;
  if (!Array.isArray(last.content)) return false;
  return !last.content.some(block => block?.type === 'tool_result');
}

function extractRequestModel(body) {
  try {
    const json = JSON.parse(body.toString());
    const advisorToolIndex = Array.isArray(json?.tools)
      ? json.tools.findIndex(tool =>
        tool && typeof tool === 'object'
        && typeof tool.type === 'string' && tool.type.startsWith('advisor_')
        && typeof tool.model === 'string' && tool.model.length > 0)
      : -1;
    if (advisorToolIndex >= 0) {
      return { model: json.tools[advisorToolIndex].model, advisorToolIndex, json };
    }
    return {
      model: typeof json?.model === 'string' ? json.model : null,
      advisorToolIndex: null,
      json,
    };
  } catch {
    return { model: null, advisorToolIndex: null, json: null };
  }
}

// Codex runtimes can retain deprecated request fields after a model upgrade.
// Remove only the known-incompatible field; implicit prompt caching remains
// available and no unsupported TTL is guessed on the client's behalf.
function normalizeCodexRequestBody(req, body) {
  let json;
  try {
    json = JSON.parse(body.toString());
  } catch {
    return body;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)
      || !Object.hasOwn(json, 'prompt_cache_retention')) return body;
  delete json.prompt_cache_retention;
  const normalizedBody = Buffer.from(JSON.stringify(json));
  req.headers['content-length'] = String(normalizedBody.length);
  return normalizedBody;
}

function isCodexChatGptModelUnsupported(body, model) {
  if (typeof model !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(model)) return false;
  let payload;
  try {
    payload = JSON.parse(body.toString());
  } catch {
    return false;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).length !== 1) return false;
  return payload.detail === `The '${model}' model is not supported when using Codex with a ChatGPT account.`;
}

// --- Model fallback (config.modelFallbacks) --------------------------------
// When the whole fleet is out of quota for the REQUESTED model, the proxy can
// rewrite the request to a configured fallback model and retry the fleet,
// instead of surfacing a 429 that kills the client's turn:
//   "modelFallbacks": { "claude-fable-5": ["claude-opus-4-8", "claude-sonnet-5"] }
// The chain is resolved ONCE per request from the original model (fallbacks of
// fallbacks are not followed) and consumed in order; when it runs dry the
// request falls through to the pre-existing 429 behavior unchanged. Lookup
// tolerates a client-side bracket suffix ("claude-fable-5[1m]") by retrying
// with the suffix stripped — the API itself knows no bracketed model IDs
// (probed 2026-07-13: "claude-opus-4-8[1m]" → not_found_error), so configured
// targets must be plain model IDs.
function resolveModelFallbacks(modelFallbacks, model) {
  if (!modelFallbacks || typeof modelFallbacks !== 'object' || !model) return null;
  let chain = modelFallbacks[model];
  if (!Array.isArray(chain)) {
    const stripped = model.replace(/\[[^\]]*\]$/, '');
    if (stripped !== model) chain = modelFallbacks[stripped];
  }
  if (!Array.isArray(chain)) return null;
  const filtered = chain.filter(m => typeof m === 'string' && m && m !== model);
  return filtered.length ? filtered : null;
}

// Advance to the next fallback model: returns { model, body } with the request
// body's `model` field rewritten, or null when no fallback remains / applies.
// Side effect: keeps req.headers' content-length honest for the rewritten body
// (content-length is NOT hop-by-hop, so the upstream re-dispatch copies it —
// a mismatch would make undici reject the request outright).
function nextModelFallback(ctx, req, body) {
  if (ctx.fallbackQueue === undefined) {
    ctx.fallbackQueue = resolveModelFallbacks(ctx.modelFallbacks, ctx.model);
  }
  while (ctx.fallbackQueue && ctx.fallbackQueue.length) {
    const next = ctx.fallbackQueue.shift();
    if (next === ctx.model) continue;
    let json;
    try {
      json = JSON.parse(body.toString());
    } catch {
      return null;
    }
    const target = ctx.advisorToolIndex == null
      ? json
      : json?.tools?.[ctx.advisorToolIndex];
    if (typeof target?.model !== 'string') return null;
    target.model = next;
    const newBody = Buffer.from(JSON.stringify(json));
    if (req.headers['content-length'] != null) {
      req.headers['content-length'] = String(newBody.length);
    }
    return { model: next, body: newBody };
  }
  return null;
}

function logModelFallback(ctx, fallback, reason) {
  const decision = ctx.provider === 'codex' ? 'codex-model-fallback' : 'Model fallback';
  console.log(`[TeamClaude] ${decision}: ${ctx.model} → ${fallback.model} (${reason})`);
}

function startContinuityDeadline(ctx) {
  if (ctx.continuity.maxWaitMs <= 0) return null;
  if (ctx.continuityDeadlineAt == null) {
    ctx.continuityDeadlineAt = Date.now() + ctx.continuity.maxWaitMs;
  }
  return ctx.continuityDeadlineAt;
}

function sendSaved429(res, ctx) {
  if (!ctx.last429 || res.destroyed || res.headersSent) return false;
  ctx.status = 429;
  res.writeHead(429, ctx.last429.headers);
  res.end(ctx.last429.body.length > 0 ? ctx.last429.body : undefined);
  return true;
}

function sendUpstreamTimeout(res, ctx, headers = { 'Content-Type': 'application/json' }) {
  if (res.destroyed || res.headersSent) return false;
  ctx.status = 502;
  res.writeHead(502, headers);
  res.end(JSON.stringify({
    type: 'error',
    error: { type: 'proxy_error', message: 'Upstream response timed out.' },
  }));
  return true;
}

function codexRecoveryResponseHeaders(req, body, ctx, method, headers = {}) {
  const identity = ctx.provider === 'codex' && method === 'POST'
      && isCodexResponsesPath(req.url)
    ? codexRecoveryIdentity(req.headers, body)
    : null;
  if (identity) headers['X-TeamCodex-Recovery-Session'] = identity.sessionId;
  return headers;
}

/**
 * One line per acquired attempt so cache-affinity routing can be checked after
 * the fact: hashed session / subagent ids, the account's index (never its
 * name or credentials), how it was chosen, and how long the acquire waited.
 */
function logRoute(ctx, account, via, waitedMs) {
  const { s, g } = routeLabels(ctx.affinityKey);
  console.log(`[TeamClaude] Route s=${s} g=${g} acct=#${account.index} via=${via ?? 'none'} held=${waitedMs}`);
}

/** Hashed session / subagent labels of an affinity key ('-' when not session-keyed). */
function routeLabels(key) {
  if (!(key && typeof key.sessionId === 'string')) return { s: '-', g: '-' };
  const [session, agent] = key.sessionId.split('\u0000');
  return { s: routeLabel(session), g: agent ? routeLabel(agent) : 'main' };
}

/** One line per closed large-conversation pin shadow record (see AccountManager._recordPinShadow). */
function logPinShadow(record) {
  const { s, g } = routeLabels(record.key);
  const wait = record.outcome === 'freed' ? record.waitedMs : record.outcome;
  console.log(`[TeamClaude] PinShadow s=${s} g=${g} home=#${record.home} acct=#${record.account} tok=${record.tokens} big=${record.big ? 1 : 0} wait=${wait}`);
}

/** One line per finished large-conversation pin wait (mode 'on', see src/large-conversation-pin.js). */
function logPin(record) {
  const { s, g } = routeLabels(record.key);
  console.log(`[TeamClaude] Pin s=${s} g=${g} home=#${record.home} tok=${record.tokens} wait=${record.waitedMs} result=${record.outcome}`);
}

async function forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir) {
  const maxRetries = accountManager.accounts.length;
  // Fresh retry cycle = retryCount 0: the initial dispatch or ANY restart that
  // recursed with 0 (fleet redemption, model fallback, continuity wait,
  // overload backoff, network failover…). The one-shot backstop yield re-arms
  // here — a single place no call site can forget — and only here plus
  // restartRetryCycle() below; it stays armed inside a stale-429 cycle, which
  // recurses with retryCount + 1.
  if (retryCount === 0) ctx.resetCreditBackstopYielded = false;
  const restartRetryCycle = () => {
    retryCount = 0;
    ctx.resetCreditBackstopYielded = false;
  };
  if (ctx.provider === 'codex' && ctx.credentialType == null
      && accountManager.accounts.some(candidate => candidate.type === 'oauth'
        && accountManager._isModelUnsupported(candidate, ctx.model))) {
    ctx.credentialType = 'oauth';
  }
  const requestExclusions = (extra = null) => {
    const excluded = new Set(extra || []);
    if (ctx.provider === 'codex' && ctx.credentialType != null) {
      for (const candidate of accountManager.accounts) {
        if (candidate.type !== ctx.credentialType) excluded.add(candidate);
      }
    }
    return excluded.size > 0 ? excluded : null;
  };
  // Paid-credit gate scope: only accounts that cannot serve this request at
  // all (credential-type filter, auth-failed). Accounts merely TRIED by this
  // request (transient 429 / 5xx) keep their included quota, so they still
  // hold the request off paid credits — it retries/waits instead.
  // Once this request has charged its single reset-credit pass (fleet or
  // account policy), no further redemption can serve it, so a reset credit
  // still held by another account must not keep it off paid credits: the
  // scope carries that fact to the creditDeferral check.
  const creditScope = () => {
    const scope = requestExclusions(ctx.auth401);
    const resetCreditsSpent = ctx.resetCreditAttempts >= 1;
    const byok = ctx.byok === true;
    return resetCreditsSpent || byok ? new CreditScope(scope, { resetCreditsSpent, byok }) : scope;
  };
  const hasUsable = extra => accountManager.anyUsable(requestExclusions(extra), ctx.model, creditScope());
  const hasCapped = extra => accountManager.anyCapped(requestExclusions(extra), ctx.model, creditScope());
  // An account that already answered 401 to THIS request is auth-failed FOR this
  // request even when the cascade guard deliberately left its status intact.
  // Both fleet-wide "everyone failed auth" checks below must see that, or a
  // request nobody will authenticate falls into the continuity capacity wait
  // (and finally a 429) instead of surfacing its 401 promptly.
  // A send-failed park is a network cooldown, not an auth verdict: counting
  // it here told operators to re-login during a pure connectivity outage.
  // A credit-refused API key is a billing state, not an auth verdict either.
  const authFailedForRequest = a => ctx.auth401.has(a)
    || (a.status === 'error' && a.errorReason !== 'send-failed' && a.errorReason !== 'credit-exhausted');
  const fleetModelQuarantined = () => {
    const candidates = accountManager.accounts.filter(candidate =>
      candidate.enabled !== false
      // `status !== 'error'` alone is not "usable by THIS request": the cascade
      // guard deliberately leaves a 401'd account un-parked, so without the
      // ctx.auth401 term an account this request can no longer select would
      // still count as a live model-capable candidate. The codex pre-dispatch
      // fallback then decides against a fallback it should have taken, and the
      // request waits out the continuity deadline instead (adversarial review
      // 2026-09-05).
      && !ctx.auth401.has(candidate)
      && candidate.status !== 'error'
      && (ctx.provider !== 'codex' || ctx.credentialType == null
        || candidate.type === ctx.credentialType));
    return candidates.length > 0
      && candidates.every(candidate => accountManager._isModelUnsupported(candidate, ctx.model));
  };
  const canUsePreDispatchFallback = () => ctx.provider !== 'codex'
    || fleetModelQuarantined();

  // Reserve a per-account concurrency slot. On a 401 same-account refresh-retry
  // the slot is already held (ctx.held set, exclude unchanged) → reuse it.
  // Otherwise acquire a fresh slot, waiting briefly if every available account is
  // at its cap (overflow queue) before giving up with a 429. Releasing this slot
  // before any account-switching retry is the caller's job, via releaseHeld().
  let account;
  while (!account) {
    if (ctx.continuity.enabled) {
      const waited = await ctx.continuity.waitGlobal(ctx.abortSignal, ctx);
      if (!waited) break;
    }
    if (ctx.abortSignal?.aborted || res.destroyed) return;

    // On a failover retry, skip accounts already tried for this request.
    const excludeForSelect = requestExclusions(new Set([...ctx.tried429, ...ctx.tried5xx, ...ctx.auth401]));
    if (ctx.held != null) {
      account = ctx.held;
    } else {
      // A continuity request must keep its FIFO position while the fleet is
      // merely concurrency-capped. Re-applying the short overflow timeout on
      // every loop removes the waiter and appends it at the back again, so a
      // saturated fleet can starve an older request indefinitely. The overall
      // continuity deadline already bounds this wait; client abort still
      // removes it immediately. Preserve an explicit queueTimeoutMs: 0 opt-out.
      let acquireTimeoutMs = ctx.queueTimeoutMs;
      const preferred = typeof ctx.preferredAccountUuid === 'string'
        ? accountManager.accounts.find(a => a.accountUuid === ctx.preferredAccountUuid)
        : null;
      const selectionHasUsable = ctx.preferredAccountUuid == null
        ? hasUsable(excludeForSelect)
        : preferred && accountManager._isAvailable(preferred, ctx.model, { scope: creditScope() })
          && accountManager._hasCapacity(preferred)
          && !(excludeForSelect && excludeForSelect.has(preferred));
      const selectionHasCapped = ctx.preferredAccountUuid == null
        ? hasCapped(excludeForSelect)
        : preferred && accountManager._isAvailable(preferred, ctx.model, { scope: creditScope() })
          && !accountManager._hasCapacity(preferred)
          && !(excludeForSelect && excludeForSelect.has(preferred));
      if (acquireTimeoutMs > 0 && ctx.continuity.enabled && ctx.continuity.maxWaitMs > 0
          && !selectionHasUsable && selectionHasCapped) {
        acquireTimeoutMs = Math.max(0, startContinuityDeadline(ctx) - Date.now());
      }
      const acquireStartedAt = Date.now();
      // Defensive: the deferred placeholder must never act as a shared key.
      if (ctx.affinityKey === DEFERRED_SESSION_KEY) ctx.affinityKey = null;
      const routed = await accountManager.acquireAccountRouted(
        excludeForSelect,
        acquireTimeoutMs,
        ctx.abortSignal,
        ctx.affinityKey,
        ctx.model,
        ctx.preferredAccountUuid,
        creditScope(),
        ctx.bodyBytes,
      );
      account = routed.account;
      if (account) {
        ctx.held = account;
        if (ctx.routeLog && ctx.provider === 'anthropic') logRoute(ctx, account, routed.via, Date.now() - acquireStartedAt);
      }
    }

    if (account || ctx.abortSignal?.aborted || res.destroyed) break;

    const accts = ctx.provider === 'codex' && ctx.credentialType != null
      ? accountManager.accounts.filter(candidate => candidate.type === ctx.credentialType)
      : accountManager.accounts;
    const allAuthFailed = accts.length > 0 && accts.every(authFailedForRequest);
    const modelDeadEnd = !hasUsable(null) && !hasCapped(null);
    // Quota dead end with automatic reset credits on: redeem a "Full reset"
    // on the best exhausted account and re-acquire, BEFORE any model fallback
    // or the fail-fast 429 — the operator asked for the pool to keep serving
    // the requested model while credits remain. Bounded per request by the
    // pool size; each pass already walks every eligible candidate.
    // ONE fleet pass per request: if the reset account still 429s afterwards
    // (backend did not honour the reset), the request must fail fast rather
    // than walk the pool spending one credit per account. A fleet-wide model
    // quarantine is not a quota problem — let the model fallback handle it.
    if (!allAuthFailed && modelDeadEnd && ctx.resetCredits
        && ctx.resetCreditAttempts < 1 && !fleetModelQuarantined()) {
      const pass = await ctx.resetCredits.fleet(
        accts,
        'fleet-exhausted',
        ctx.model,
        () => hasUsable(null) || hasCapped(null), // request-scoped "dead end resolved?"
      );
      // Only spend-capable work uses up the pass; a walk that found no
      // eligible candidate leaves it for a later account-policy redemption.
      if (pass.chargePass) ctx.resetCreditAttempts += 1;
      if (ctx.abortSignal?.aborted || res.destroyed) return;
      if (pass.redeemed) {
        ctx.tried429.clear();
        ctx.tried5xx.clear();
        restartRetryCycle();
        continue;
      }
      // The pass freed nothing, but by consuming the redemption chance it
      // may have unlocked the paid-credit tier (AccountManager.creditDeferral).
      // Re-acquire once so this request is served on credits instead of
      // failing at a dead end that no longer exists.
      if (!ctx.creditUnlockRetried && (hasUsable(null) || hasCapped(null))) {
        ctx.creditUnlockRetried = true;
        restartRetryCycle();
        continue;
      }
    }
    if (!allAuthFailed && modelDeadEnd && canUsePreDispatchFallback()) {
      const fallback = nextModelFallback(ctx, req, body);
      if (fallback) {
        logModelFallback(ctx, fallback, `no usable account for ${ctx.model}`);
        ctx.model = fallback.model;
        ctx.tried429.clear();
        ctx.tried5xx.clear();
        return forwardRequest(req, res, fallback.body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
      }
    }
    // A send-failed park is a short cooldown, so a fleet made only of those
    // still recovers: waiting is correct, a quota-shaped 429 is not.
    const canEventuallyRecover = accts.some(a => a.enabled !== false
      && (a.status !== 'error' || accountManager.isInSendFailureCooldown(a)));
    const modelQuarantined = fleetModelQuarantined();
    if (modelQuarantined) break;
    if (allAuthFailed || !ctx.continuity.enabled || !canEventuallyRecover) break;

    const status = accountManager.getStatus();
    const capped = hasCapped(null);
    const recovery = capped
      ? null
      : fleetRecovery(status.accounts, accountManager.switchThreshold, ctx.model);
    const sendFailedMs = capped ? null : accountManager.soonestSendFailureRecoveryMs(accts);
    if (recovery && sendFailedMs != null && (recovery.soonestMs == null || sendFailedMs < recovery.soonestMs)) {
      recovery.soonestMs = sendFailedMs;
      recovery.retryAfter = Math.max(1, Math.ceil(sendFailedMs / 1000));
      recovery.soonestKnown = true;
    }
    const retryAfter = capped ? 1 : recovery.retryAfter;
    const deadlineMode = ctx.continuity.maxWaitMs > 0;
    const maxCapacityWaits = Math.max(0, envInt('TEAMCLAUDE_OVERLOAD_RETRIES', 6));
    if (!deadlineMode && ctx.capacityWaits >= maxCapacityWaits) break;
    // Fail fast when waiting cannot help: the fleet is blocked by a KNOWN quota
    // reset (not merely at its concurrency cap, and not the 60s quota-healthy
    // fallback — an account excluded by a bare 429 may free up any second) and
    // that reset lies beyond the remaining continuity budget — e.g. every
    // account spent its WEEKLY window and the reset is days away. Polling until
    // the deadline would only hold the client for the full budget before
    // returning the very same 429 (2026-09-04). Finalize exactly as the
    // deadline would (`failedFast` → saved upstream 429 replay still wins).
    if (deadlineMode && recovery?.soonestKnown) {
      const remainingMs = startContinuityDeadline(ctx) - Date.now();
      if (recovery.soonestMs > remainingMs) {
        console.log(`[TeamClaude] No eligible capacity${ctx.model ? ` for ${ctx.model}` : ''} — soonest recovery in ${retryAfter}s exceeds the ${Math.max(0, remainingMs)}ms continuity budget; failing fast`);
        ctx.failedFast = true;
        break;
      }
    }
    console.log(`[TeamClaude] No eligible capacity${ctx.model ? ` for ${ctx.model}` : ''} — waiting ${Math.min(retryAfter * 1000, ctx.continuity.maxSleepMs)}ms`);
    ctx.capacityWaits += 1;
    const waited = await ctx.continuity.waitFor(
      retryAfter,
      ctx.abortSignal,
      deadlineMode ? startContinuityDeadline(ctx) : null,
    );
    if (!waited) break;
    ctx.tried429.clear();
    ctx.tried5xx.clear();
    restartRetryCycle();
  }
  const releaseHeld = () => {
    if (ctx.held != null) {
      accountManager.releaseAccount(ctx.held);
      ctx.held = null;
    }
  };

  // The client disconnected while this request was queued (acquireAccount was
  // cancelled by the abort signal) — nothing to respond to.
  if (!account && (ctx.abortSignal?.aborted || res.destroyed)) return;

  if (!account) {
    ctx.account = '(none available)';
    // If every account is in auth-error state, this is an authentication
    // problem (revoked/expired tokens needing re-login), not a rate limit —
    // return 401 so the client surfaces it instead of pointlessly backing off.
    const accts = ctx.provider === 'codex' && ctx.credentialType != null
      ? accountManager.accounts.filter(candidate => candidate.type === ctx.credentialType)
      : accountManager.accounts;
    if (accts.length > 0 && accts.every(authFailedForRequest)) {
      ctx.status = 401;
      // A cascade means the accounts are still in rotation on purpose: telling
      // the operator to re-login would send them after the wrong thing.
      const requestScoped = ctx.authCascade && accts.some(a => a.status !== 'error');
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'authentication_error',
          message: requestScoped
            ? `All ${accts.length} accounts rejected this request's authentication; the accounts stay in rotation.`
            : `All ${accts.length} accounts failed authentication. Re-login required.`,
        },
      }));
      return;
    }
    // Fleet-wide dead end at selection time. If the REQUESTED model has no
    // usable account (model-tier or full exhaustion — not a mere concurrency
    // queue timeout, which must never silently change the client's model),
    // walk the configured fallback chain before surfacing a 429.
    if (!res.destroyed
        && !hasUsable(null)
        && !hasCapped(null)
        && canUsePreDispatchFallback()) {
      const fallback = nextModelFallback(ctx, req, body);
      if (fallback) {
        logModelFallback(ctx, fallback, `no usable account for ${ctx.model}`);
        ctx.model = fallback.model;
        ctx.tried429.clear();
        ctx.tried5xx.clear();
        return forwardRequest(req, res, fallback.body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
      }
    }
    const deadlineExpired = ctx.continuity.maxWaitMs > 0
      && ctx.continuityDeadlineAt != null
      && Date.now() >= ctx.continuityDeadlineAt;
    if ((deadlineExpired || ctx.failedFast) && sendSaved429(res, ctx)) return;
    ctx.status = 429;
    // Internal snapshot: identity is needed only to attribute the plan of the
    // soonest-recovering account; it never leaves the process.
    const status = accountManager.getStatus({ includeIdentity: true });
    const recovery = fleetRecovery(status.accounts, accountManager.switchThreshold, ctx.model);
    // A fleet-wide model quarantine (unsupported-model 400 contract) is not a
    // usage limit: keep its own retry-after and the generic body.
    const quarantineRetryAfter = modelQuarantineRetryAfter(accts, ctx.model);
    // When the soonest capacity is a send-failed cooldown, the dead end is a
    // connectivity outage, not a usage limit: say so with a retryable 503.
    const sendFailedMs = quarantineRetryAfter == null
      ? accountManager.soonestSendFailureRecoveryMs(accts)
      : null;
    if (sendFailedMs != null && !hasUsable(null) && !hasCapped(null)
        && (recovery.soonestMs == null || sendFailedMs <= recovery.soonestMs)) {
      const cooldownRetryAfter = Math.max(1, Math.ceil(sendFailedMs / 1000));
      ctx.status = 503;
      res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': String(cooldownRetryAfter) });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'overloaded_error',
          message: `Upstream connection failures on all ${accts.length} accounts; retry in ${cooldownRetryAfter}s.`,
        },
      }));
      return;
    }
    const retryAfter = quarantineRetryAfter ?? recovery.retryAfter;
    // Codex-native exhaustion body. The Codex CLI cannot read the generic
    // rate_limit_error above ("exceeded retry limit, last status: 429"); it DOES
    // natively render a 429 whose body is {error:{type:"usage_limit_reached",
    // resets_at:<unix seconds>, plan_type}} ("You've hit your usage limit …
    // try again at <time>"). Only for a QUOTA dead end (never a concurrency
    // queue timeout) and only in deadline mode — the path the fail-fast above
    // short-circuits; legacy polling keeps its historical body.
    if (quarantineRetryAfter == null && ctx.provider === 'codex' && ctx.continuity.enabled && ctx.continuity.maxWaitMs > 0
        && !hasUsable(null)
        && !hasCapped(null)) {
      const resetsAt = Math.floor(Date.now() / 1000) + retryAfter;
      const planType = codexPoolPlanType(accountManager.accounts, recovery.soonestName);
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'retry-after': String(retryAfter),
      });
      res.end(JSON.stringify({
        error: {
          type: 'usage_limit_reached',
          message: `TeamCodex pool exhausted: all ${accts.length} accounts have hit their usage limit. Resets at ${new Date(resetsAt * 1000).toISOString()} (in ${retryAfter}s).`,
          ...(planType ? { plan_type: planType } : {}),
          resets_at: resetsAt,
        },
      }));
      return;
    }
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'retry-after': String(retryAfter),
    });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: `All ${accts.length} accounts exhausted. Retry in ${retryAfter}s.`,
      },
    }));
    return;
  }

  // Track which account handles this request
  if (ctx.provider === 'codex' && ctx.credentialType == null) {
    ctx.credentialType = account.type;
  }
  ctx.account = account.name;
  // Was THIS dispatch served on paid credits? The 429 handler only applies
  // the long credit hold to such a dispatch, and only on explicit evidence.
  ctx.creditBackedDispatch = ctx.provider === 'codex' && accountManager.codexUseCredits
    && accountManager.routedOnCredits(account, ctx.model);
  hooks.onRequestRouted?.(reqId, { account: account.name });

  // Refresh OAuth token if needed. Stop waiting if the client disconnects (the
  // refresh is coalesced/shared, so we don't cancel it — we just don't pin this
  // request's account slot on a possibly-hung token endpoint).
  await raceAbort(accountManager.ensureTokenFresh(account), ctx.abortSignal);
  if (res.destroyed || ctx.abortSignal?.aborted) return; // client gone — outer finally frees the slot

  if (typeof ctx.preferredAccountUuid === 'string') {
    const preferredStillEligible = account.accountUuid === ctx.preferredAccountUuid
      && accountManager.accounts[account.index] === account
      && accountManager._isAvailable(account, ctx.model);
    if (!preferredStillEligible) {
      releaseHeld();
      ctx.status = 409;
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'no_alternative_account',
          message: 'Selected Claude recovery account became unavailable before dispatch.',
        },
      }));
      return;
    }
  }

  // The account may have been REMOVED (TUI/CLI delete) during the awaited refresh
  // above (or the 401 forced-refresh that recurses back here). A detached account
  // must not be used to dispatch upstream — its slot release is a no-op and we'd
  // be sending traffic on a credential the operator just retired. Re-select a live
  // account instead. (accounts[i] === account holds only while it's still live.)
  if (accountManager.accounts[account.index] !== account) {
    releaseHeld();
    if (res.destroyed) return; // client gone — outer finally cleans up
    if (retryCount < maxRetries) {
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
    }
    // Out of retry budget after repeated removals — respond rather than hang.
    ctx.status = 503;
    if (!res.headersSent) {
      res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': '5' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'Account removed mid-request; retry shortly.' },
      }));
    }
    return;
  }

  if (account.status === 'error' && retryCount < maxRetries) {
    releaseHeld(); // failing over to a different account
    return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
  }

  // Build upstream request headers
  const isOAuth = account.type === 'oauth';
  let upstreamBody = body;
  // Claude Code's background quota_check omits its own required system marker.
  // Keep this compatibility repair scoped to that exact OAuth CLI probe.
  if (ctx.provider === 'anthropic' && isOAuth && !ctx.byok
      && req.method === 'POST' && req.url.split('?', 1)[0] === '/v1/messages'
      && /^claude-cli\//.test(req.headers['user-agent'] || '') && body.length < 4096) {
    try {
      const probe = JSON.parse(body.toString());
      if (probe.system == null && probe.stream !== true && probe.max_tokens === 1
          && probe.messages?.length === 1 && probe.messages[0].role === 'user'
          && probe.messages[0].content === 'quota') {
        upstreamBody = Buffer.from(JSON.stringify({ ...probe, system: CLAUDE_CODE_SYSTEM_MARKER }));
        ctx.quotaProbeRepaired = true;
      }
    } catch { /* malformed input remains upstream's validation responsibility */ }
  }
  const headers = {};
  const connectionHeaders = connectionHeaderNames(req.headers.connection);
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lk) || connectionHeaders.has(lk)) continue;
    if (lk === 'x-api-key') continue;
    if (lk === 'authorization') continue;
    if (lk === 'chatgpt-account-id') continue;
    if (lk === CODEX_INVOCATION_HEADER) continue;
    // Strip accept-encoding: Node fetch auto-decompresses, which would
    // mismatch the Content-Encoding header we forward to the client
    if (lk === 'accept-encoding') continue;
    headers[key] = value;
  }

  if (upstreamBody !== body) headers['content-length'] = String(upstreamBody.length);

  if (ctx.provider === 'codex') {
    headers['authorization'] = `Bearer ${account.credential}`;
    if (account.accountId) headers['chatgpt-account-id'] = account.accountId;
  } else if (isOAuth) {
    headers['authorization'] = `Bearer ${account.credential}`;
  } else {
    headers['x-api-key'] = account.credential;
    stripOAuthBetaTokens(headers);
  }

  const hasDuplicatedCodexPrefix = ctx.provider === 'codex'
    && /\/codex\/?$/.test(new URL(upstream).pathname)
    && req.url.startsWith('/codex/');
  const upstreamUrl = hasDuplicatedCodexPrefix
    ? `${upstream.replace(/\/$/, '')}${req.url.slice('/codex'.length)}`
    : `${upstream}${req.url}`;
  const method = req.method;
  const replaySafe = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  const metadataOnlyLog = ctx.provider === 'codex';

  // Build log sections
  const logSections = [];
  let logSectionBytes = 0;
  let logSectionReleased = false;
  let unregisterIdleLogReservation = () => {};
  logSections.release = () => {
    if (logSectionReleased) return;
    logSectionReleased = true;
    logSections.released = true;
    unregisterIdleLogReservation();
    ctx.releaseLogResponseBytes(logSectionBytes);
    logSectionBytes = 0;
    logSections.length = 0;
  };
  const appendLogSection = section => {
    if (!logDir || logSections.flushing || logSectionReleased) return false;
    const separatorBytes = logSections.length > 0 ? 2 : 0;
    const sectionBytes = Buffer.byteLength(section) + separatorBytes;
    if (!ctx.reserveLogResponseBytes(sectionBytes)) return false;
    logSectionBytes += sectionBytes;
    logSections.push(section);
    return true;
  };
  unregisterIdleLogReservation = ctx.registerIdleLogReservation(() => {
    if (logSections.flushing || logSectionReleased) return false;
    logSections.release();
    return true;
  });
  if (logDir) {
    appendLogSection(
      `=== REQUEST (account: pool-${account.index}, retry: ${retryCount}) ===\n${method} ${formatRequestUrlForLog(upstreamUrl, metadataOnlyLog)}\n${formatHeaders(headers, metadataOnlyLog)}`,
    );
    if (!metadataOnlyLog && body.length > 0) {
      appendLogSection(formatLogBody('=== REQUEST BODY', upstreamBody));
    }
  }

  const continuityRemainingMs = ctx.continuityDeadlineAt == null
    ? null
    : Math.max(0, ctx.continuityDeadlineAt - Date.now());
  if (continuityRemainingMs != null && continuityRemainingMs <= 1) {
    try {
      if (ctx.abortSignal?.aborted || res.destroyed) return;
      if (sendSaved429(res, ctx)) return;
      sendUpstreamTimeout(res, ctx);
      return;
    } finally {
      logSections.release();
    }
  }
  // Unsafe requests may already have side effects, so give an admitted dispatch its full upstream timeout.
  const continuityBoundedTimeout = replaySafe && continuityRemainingMs != null
    && continuityRemainingMs <= ctx.upstreamResponseTimeoutMs;
  const upstreamDeadline = createUpstreamDeadline(
    ctx.abortSignal,
    continuityBoundedTimeout ? continuityRemainingMs : ctx.upstreamResponseTimeoutMs,
  );
  try {
    const requestOptions = {
      method,
      headers,
      body: ['GET', 'HEAD'].includes(method) ? undefined : upstreamBody,
      signal: upstreamDeadline.signal,
    };
    const dispatchedAt = Date.now();
    // API key credit state as it was when this request left (key fingerprint,
    // creditSince, re-arm generation). A refusal that arrives after a recharge
    // or key change must not park the key it no longer describes.
    const creditStamp = accountManager.creditDispatchStamp?.(account) ?? null;
    const upstreamRequest = ctx.provider === 'codex'
      ? requestUpstreamRaw(upstreamUrl, requestOptions)
      : fetch(upstreamUrl, { ...requestOptions, redirect: 'manual' });
    ctx.preferredAccountUuid = null;
    const upstreamRes = await upstreamRequest;
    if (ctx.recoveryHandle) {
      ctx.recoveryLedger?.record(ctx.recoveryHandle, account.accountUuid, upstreamRes.status);
    }
    // Reaching here means the request was actually SENT and a response came
    // back — the request never even reaching the backend is exactly what
    // `send-failed` means, so this is proof the earlier park on THIS account
    // was transient, not a credential problem. EXCLUDING 401/403: those are
    // handled below as credential-rejection evidence in their own right (a
    // concurrent request on the same account could have parked it for
    // auth-revoked/subscription-disabled moments ago; clearing here before
    // that handling runs could briefly reactivate it on THIS response's own
    // say-so even when this very response turns out to be another rejection).
    if (account._errorFromSendFailure
      && upstreamRes.status !== 401 && upstreamRes.status !== 403) {
      accountManager.clearSendFailure(account, { evidenceSince: dispatchedAt });
    }
    const contentType = upstreamRes.headers.get('content-type');
    let isStreaming = isEventStream(contentType);
    // The Codex backend can omit Content-Type on successful Responses SSE.
    // Its explicit stream request still identifies that wire format.
    if (!contentType && ctx.provider === 'codex' && req.method === 'POST'
        && isCodexResponsesPath(req.url) && upstreamRes.status >= 200 && upstreamRes.status < 300) {
      try { isStreaming = JSON.parse(body.toString()).stream === true; }
      catch { /* Invalid request JSON does not establish a streaming response. */ }
    }
    if (isStreaming && upstreamRes.status !== 429) upstreamDeadline.stopTimeout();
    // A response to a request dispatched BEFORE this account's reset credit
    // landed describes the pre-reset meter (e.g. a 429 that was already in
    // flight on the last healthy account). Its x-codex headers must not
    // re-mark the freshly reset account as exhausted, and a 429 from it is
    // retried rather than throttled — otherwise the fleet would burn a second
    // credit on another account for a window that is already open.
    const staleAfterReset = ctx.provider === 'codex'
      && Number.isFinite(account.quota?.codexResetCreditResetAt)
      && dispatchedAt < account.quota.codexResetCreditResetAt;
    // Inside the post-reset grace an ACCEPTED (non-429) response may still
    // carry the pre-reset meter in its x-codex-* headers; folding it would
    // re-mark the reset account at 100% and the authoritative poll could no
    // longer lower it (it only refuses to RAISE). A 429 is folded regardless:
    // the rejection itself is the evidence that the reset did not take.
    const holdHeaderFold = staleAfterReset
      || (ctx.provider === 'codex' && upstreamRes.status !== 429
        && withinCodexResetCreditGrace(account.quota));

    // Extract rate limit headers
    const rateLimitHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key.startsWith('anthropic-ratelimit-') || key.startsWith('x-codex-')) {
        rateLimitHeaders[key] = value;
      }
    }
    // Did this request's model tier report a model-scoped weekly window
    // (anthropic-ratelimit-unified-7d_<label>-*)? Only such requests can teach
    // probes to refresh the Fable weekly numbers — used by the template-upgrade
    // decision in the request handler. Request-scoped: any attempt's headers
    // prove the property, since the request shape is identical across failovers.
    if (Object.keys(rateLimitHeaders).some(k => k.startsWith('anthropic-ratelimit-unified-7d_'))) {
      ctx.sawModelWeekly = true;
    }
    // A held fold still records the request itself (usage counters / lastUsed
    // live in updateQuota): fold an empty header set instead of skipping.
    accountManager.updateQuota(account, holdHeaderFold ? {} : rateLimitHeaders, { status: upstreamRes.status });
    // B7: upstream refused this API key for credit. The refusal arrived as a
    // complete error response before any byte went to the client, so the key
    // is parked persistently and the request moves on (never back to the same
    // key). With no alternative, selection lands on the existing 429 /
    // continuity path instead of relaying the billing error.
    // A stale refusal (dispatched before a recharge / key change) parks nothing;
    // this request still moves on without re-sending to the same key. A failed
    // config write is reported in status (credit.persistFailed) and retried by
    // the next refusal or reload; the request itself is not failed for it.
    const creditRefusal = async (reason, status) => {
      const parked = accountManager.setCreditExhausted(account, reason, { stamp: creditStamp });
      // Only a park that actually happened uses up the per-request message cap.
      if (parked && isMessageBasedCreditReason(reason)) ctx.creditMessageParks = (ctx.creditMessageParks || 0) + 1;
      if (parked) {
        await accountManager.waitForAccountFlag(account).catch(err => {
          console.error(`[TeamClaude] Failed to persist credit state for "${account.name}": ${err.message}`);
        });
      } else {
        ctx.tried5xx.add(account);
      }
      if (logDir) {
        appendLogSection(`=== RESPONSE ${status} — API key credit refused (${reason}), ${parked ? 'account parked' : 'stale, not parked'} ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
      releaseHeld();
      if (res.destroyed) return;
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
    };
    // 401 = auth failure (stale or revoked token). For OAuth, attempt one
    // forced token refresh and retry the same account (the token may be stale
    // but still refreshable). If that doesn't fix it — refresh fails, the token
    // is revoked, or it's an API-key account — mark the account 'error' so it's
    // excluded from BOTH selection and warm-up, then switch to another account.
    // Without this, warm-up would keep routing client traffic to a revoked
    // account (it stays unmeasured/active), yielding repeated 401s.
    if (upstreamRes.status === 401) {
      await upstreamRes.body?.cancel();
      // A 401 is a credential verdict and outranks a transport cooldown: lift
      // the send-failed park so the handling below judges this account as it
      // would any active one, instead of skipping it and letting the cooldown
      // revive a rejected credential. The cooldown was set by another request
      // after this one was sent, so every exit below that does NOT park the
      // account for auth puts it back (refresh retry, request-scoped cascade).
      const priorSendFailure = accountManager.snapshotSendFailure(account);
      accountManager.clearSendFailure(account);

      if (account.type === 'oauth' && account.refreshToken
          && !ctx.authRetried.has(account)
          && retryCount < maxRetries && !res.destroyed) {
        ctx.authRetried.add(account);
        console.log(`[TeamClaude] 401 on "${account.name}" — forcing token refresh and retrying`);
        await raceAbort(accountManager.ensureTokenFresh(account, true), ctx.abortSignal);
        if (res.destroyed || ctx.abortSignal?.aborted) { // client gone during refresh
          accountManager.restoreSendFailure(account, priorSendFailure);
          return;
        }
        // ensureTokenFresh only marks 'error' for an expired token; a successful
        // (or non-fatal) refresh leaves status intact → retry the same account.
        if (account.status !== 'error') {
          accountManager.restoreSendFailure(account, priorSendFailure);
          if (logDir) {
            appendLogSection(`=== RESPONSE 401 — forced token refresh, retrying ===`);
            flushRequestLog(logDir, reqId, logSections, hooks);
          }
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
        }
      }

      // Refresh didn't help (failed / already retried / revoked-but-unexpired)
      // or it's an API-key account — fail this account out and switch.
      //
      // Cascade guard: this account exhausted its refresh chance and still got
      // 401, so record it. Once AUTH_401_CASCADE_THRESHOLD distinct accounts
      // have done that for ONE request, the request is the common factor, not
      // the credentials — stop parking, and put back what this request parked.
      //
      // Only UNEXPLAINED 401s count. An account that arrives here already
      // parked carries evidence of its own (its refresh just failed, or its
      // grant was revoked), so its 401 is already accounted for without blaming
      // the request. Counting it would inflate the tally and let the NEXT
      // account — whose 401 IS unexplained — trip the guard and escape parking
      // (adversarial review 2026-09-05: with a degraded account visited first,
      // a genuinely revoked account stayed in rotation, invisible to status).
      // It needs no ctx.auth401 exclusion either: 'error' already removes it
      // from selection.
      if (account.status !== 'error') ctx.auth401.add(account);
      if (!ctx.authCascade && ctx.auth401.size >= AUTH_401_CASCADE_THRESHOLD) {
        ctx.authCascade = true;
        const restored = [];
        for (const parked of ctx.authParked) {
          const target = parked.account;
          // Revert ONLY a park this request still owns and that still reads
          // exactly as this request wrote it. `_authParkSeq` is the ownership
          // half: a later park stamps its own sequence, and `updateAccountTokens`
          // (re-import / login) heals the status outright, so both outrank the
          // revert. Credential GENERATION deliberately does NOT gate this:
          // the background `refreshLapsedTokens` sweep bumps the generation
          // while leaving an 'auth-revoked' park untouched (it only heals
          // `_errorFromRefresh` accounts), so gating on it would strand a
          // freshly-refreshed, perfectly valid account in the parked state —
          // the exact outage this guard exists to prevent (Codex review
          // 2026-09-05).
          if (target._authParkSeq !== parked.seq
              || target.status !== 'error'
              || target.errorReason !== 'auth-revoked'
              || target._errorFromRefresh !== false) continue;
          target.status = parked.status;
          if (parked.errorReason == null) delete target.errorReason;
          else target.errorReason = parked.errorReason;
          if (parked.errorFromRefresh === undefined) delete target._errorFromRefresh;
          else target._errorFromRefresh = parked.errorFromRefresh;
          // markAuthenticationError drops the usage-poll cause tag; put it back
          // so the poll-quarantine healing rules keep applying to this account.
          if (parked.errorFromUsagePoll !== undefined) target._errorFromUsagePoll = parked.errorFromUsagePoll;
          accountManager.restoreSendFailure(target, parked.sendFailure);
          delete target._authParkSeq;
          restored.push(target.name);
        }
        ctx.authParked.length = 0;
        console.log(`[TeamClaude] 401 from ${ctx.auth401.size} accounts on one request — request-scoped rejection, not parking accounts${restored.length > 0 ? ` (restored ${restored.join(', ')})` : ''}`);
      }
      if (ctx.authCascade) {
        // Leave every account's status alone. An account already parked with
        // its OWN evidence (a failed refresh) keeps that label untouched.
        console.log(`[TeamClaude] 401 on "${account.name}" — left in rotation (request-scoped rejection)`);
      } else if (account.status !== 'error') {
        const before = {
          status: account.status,
          errorReason: account.errorReason ?? null,
          errorFromRefresh: account._errorFromRefresh,
          errorFromUsagePoll: account._errorFromUsagePoll,
          sendFailure: priorSendFailure,
        };
        accountManager.markAuthenticationError(account, 'auth-revoked');
        // Claim the park only if it actually landed the way the rollback
        // expects. markAuthenticationError has codex cancellation branches that
        // park under a different reason (or not at all); those are not ours to
        // revert, so they get no ownership stamp.
        if (account.status === 'error' && account.errorReason === 'auth-revoked') {
          const seq = ++authParkSeq;
          account._authParkSeq = seq; // ownership stamp for the rollback above
          ctx.authParked.push({ account, seq, ...before });
        }
        console.log(`[TeamClaude] 401 on "${account.name}" — auth failed, marking account error`);
      } else if (account.expiresAt && Date.now() < normalizeExpiresAt(account.expiresAt)) {
        // A 401 on a still-valid token is account-level rejection evidence.
        // It must override a refresh-failure label so the sweep cannot revive it.
        accountManager.markAuthenticationError(account, 'auth-revoked');
      }
      accountManager.restoreSendFailure(account, priorSendFailure);
      await accountManager.waitForAccountFlag(account).catch(err => {
        console.error(`[TeamClaude] Failed to persist subscription state for "${account.name}": ${err.message}`);
      });
      if (logDir) {
        appendLogSection(`=== RESPONSE 401 — auth failure, account marked error ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
      if (res.destroyed) return;
      if (retryCount < maxRetries) {
        // Parked ('error') or, under the cascade guard, merely excluded for this
        // request via ctx.auth401 — either way this account is out of the next
        // selection, so the failover cannot loop back onto it.
        releaseHeld();
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
      }
      // Retry budget spent with every attempt rejected — surface the 401.
      ctx.status = 401;
      if (!res.headersSent) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'authentication_error',
            message: ctx.authCascade
              ? 'All attempted accounts rejected this request\'s authentication; the accounts stay in rotation.'
              : 'All accounts failed authentication.',
          },
        }));
      }
      return;
    }

    // Anthropic returns a completed 403 when an OAuth account's organization
    // has disabled Claude Code subscription access. This is account-scoped and
    // safe to replay: the upstream explicitly rejected the request before doing
    // work. Match the product-specific JSON message narrowly; unrelated 403s
    // remain byte-preserving pass-through responses and do not poison the pool.
    if (ctx.provider === 'anthropic' && upstreamRes.status === 403 && account.type === 'oauth') {
      const responseBody = await readBodyBounded(
        upstreamRes.body,
        ctx.maxResponseBytes,
        ctx.reserveResponseBytes,
        ctx.releaseReservedResponseBytes,
      );
      if (responseBody === null) {
        ctx.status = 502;
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'proxy_error', message: 'Upstream 403 response exceeded the proxy limit.' },
          }));
        }
        return;
      }

      const subscriptionDisabled = isClaudeSubscriptionAccessDisabled(responseBody);
      if (subscriptionDisabled) {
        // Park + persist: marks the account error (refresh sweeps and
        // _recoverSoonest cannot revive it) and mirrors the flag into config
        // via the onAccountFlag hook, so a restart keeps the lapsed label
        // instead of resetting to active until the next 403.
        accountManager.setSubscriptionDisabled(account, true);
        if (ctx.subscriptionRecheckIntervalMs > 0) {
          account._subscriptionRecheckAt = Date.now() + ctx.subscriptionRecheckIntervalMs;
        }
        const flagPersisted = await accountManager.waitForAccountFlag(account).then(
          () => true,
          err => {
            console.error(`[TeamClaude] Failed to persist subscription state for "${account.name}": ${err.message}`);
            return false;
          },
        );
        console.log(`[TeamClaude] 403 subscription access disabled on "${account.name}" — marking account error and switching`);
        if (logDir) {
          appendLogSection(`=== RESPONSE 403 — subscription access disabled, account marked error ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
          flushRequestLog(logDir, reqId, logSections, hooks);
        }
        if (res.destroyed) return;
        const hasAlternative = hasUsable(null) || hasCapped(null);
        if (flagPersisted && retryCount < maxRetries && hasAlternative) {
          releaseHeld();
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
        }
      }

      ctx.status = 403;
      const responseHeaders = {};
      const responseConnectionHeaders = connectionHeaderNames(upstreamRes.headers.get('connection'));
      for (const [key, value] of upstreamRes.headers.entries()) {
        if (HOP_BY_HOP_HEADERS.has(key) || responseConnectionHeaders.has(key)) continue;
        if (key === CODEX_RECOVERY_SESSION_HEADER) continue;
        if (key === 'content-encoding' || key === 'content-length') continue;
        responseHeaders[key] = value;
      }
      if (logDir && !subscriptionDisabled) {
        appendLogSection(`=== RESPONSE 403 ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
        if (!metadataOnlyLog) appendLogSection(formatLogBody('=== RESPONSE BODY', responseBody));
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
      if (!res.headersSent) res.writeHead(403, responseHeaders);
      res.end(responseBody.length > 0 ? responseBody : undefined);
      return;
    }

    if (ctx.provider === 'anthropic' && account.type === 'apikey'
        && (upstreamRes.status === 400 || upstreamRes.status === 402)) {
      const responseBody = await readBodyBounded(
        upstreamRes.body,
        ctx.maxResponseBytes,
        ctx.reserveResponseBytes,
        ctx.releaseReservedResponseBytes,
      );
      if (responseBody === null) {
        ctx.status = 502;
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'proxy_error', message: `Upstream ${upstreamRes.status} response exceeded the proxy limit.` },
          }));
        }
        return;
      }
      const reason = classifyCreditRefusal(upstreamRes.status, responseBody);
      // A 400 judged only by its message text may echo request content, so one
      // request may park at most ONE key that way (same idea as the 401
      // cascade guard). A second identical 400 on the next key is treated as
      // request-scoped: not persisted, and this request gets the error as is.
      // Structured signals (402 billing_error) are not capped.
      const messageCapped = reason && isMessageBasedCreditReason(reason)
        && (ctx.creditMessageParks || 0) >= 1;
      if (reason && !messageCapped) return creditRefusal(reason, upstreamRes.status);
      if (messageCapped) {
        console.log(`[TeamClaude] ${upstreamRes.status} credit message on "${account.name}" after one key was already parked by this request; not parking, relaying the error`);
      }

      // Not a credit refusal: relay it byte for byte, exactly as before.
      ctx.status = upstreamRes.status;
      const responseHeaders = {};
      const responseConnectionHeaders = connectionHeaderNames(upstreamRes.headers.get('connection'));
      for (const [key, value] of upstreamRes.headers.entries()) {
        if (HOP_BY_HOP_HEADERS.has(key) || responseConnectionHeaders.has(key)) continue;
        if (key === CODEX_RECOVERY_SESSION_HEADER) continue;
        if (key === 'content-encoding' || key === 'content-length') continue;
        responseHeaders[key] = value;
      }
      if (logDir) {
        appendLogSection(`=== RESPONSE ${upstreamRes.status} ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
        appendLogSection(formatLogBody('=== RESPONSE BODY', responseBody));
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
      if (!res.headersSent) res.writeHead(upstreamRes.status, responseHeaders);
      res.end(responseBody.length > 0 ? responseBody : undefined);
      return;
    }

    if (ctx.provider === 'codex' && upstreamRes.status === 400 && account.type === 'oauth') {
      const responseBody = await readBodyBounded(
        upstreamRes.body,
        ctx.maxResponseBytes,
        ctx.reserveResponseBytes,
        ctx.releaseReservedResponseBytes,
      );
      if (responseBody === null) {
        ctx.status = 502;
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'proxy_error', message: 'Upstream 400 response exceeded the proxy limit.' },
          }));
        }
        return;
      }

      let modelUnsupported = false;
      if (ctx.reserveAuxiliaryResponseBytes(CODEX_ERROR_INSPECTION_MAX_BYTES)) {
        try {
          const inspectionBody = decodeBodyForInspection(
            responseBody,
            upstreamRes.headers.get('content-encoding'),
            CODEX_ERROR_INSPECTION_MAX_BYTES,
          );
          modelUnsupported = inspectionBody != null
            && isCodexChatGptModelUnsupported(inspectionBody, ctx.model);
        } finally {
          ctx.releaseAuxiliaryResponseBytes(CODEX_ERROR_INSPECTION_MAX_BYTES);
        }
      }
      if (modelUnsupported) {
        accountManager.markModelUnsupported(account, ctx.model);
        console.log(`[TeamClaude] codex-model-unsupported for ${ctx.model} — quarantined; POST was not replayed`);
      }

      ctx.status = 400;
      const responseHeaders = {};
      const responseConnectionHeaders = connectionHeaderNames(upstreamRes.headers.get('connection'));
      for (const [key, value] of upstreamRes.headers.entries()) {
        if (HOP_BY_HOP_HEADERS.has(key) || responseConnectionHeaders.has(key)) continue;
        if (key === CODEX_RECOVERY_SESSION_HEADER) continue;
        if (ctx.provider !== 'codex'
            && (key === 'content-encoding' || key === 'content-length')) continue;
        responseHeaders[key] = value;
      }
      if (logDir) {
        appendLogSection(`=== RESPONSE 400${modelUnsupported ? ' — codex model unsupported' : ''} ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
        if (!metadataOnlyLog && !modelUnsupported) appendLogSection(formatLogBody('=== RESPONSE BODY', responseBody));
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
      if (!res.headersSent) res.writeHead(400, responseHeaders);
      res.end(responseBody.length > 0 ? responseBody : undefined);
      return;
    }

    // Handle 429s. A 429 can mean two very different things:
    //   (a) this account is out of quota (account-level exhaustion), or
    //   (b) a transient / global / IP / request-level limit that would 429 on
    //       any account.
    // Only (a) should throttle the account and switch; replaying (b) across the
    // fleet would mark every account throttled and break unrelated requests.
    // isExhausted() (checked after updateQuota folds in the 429 headers)
    // distinguishes them.
    if (upstreamRes.status === 429) {
      let retryAfter = parseInt(upstreamRes.headers.get('retry-after'), 10);
      if (Number.isNaN(retryAfter)) retryAfter = 60;
      retryAfter = Math.min(Math.max(retryAfter, 1), 300); // clamp [1s, 5m]
      const responseBody = await readBodyBounded(
        upstreamRes.body,
        ctx.maxResponseBytes,
        ctx.reserveResponseBytes,
        ctx.releaseReservedResponseBytes,
      );
      if (responseBody === null) {
        ctx.status = 502;
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'proxy_error', message: 'Upstream 429 response exceeded the proxy limit.' },
          }));
        }
        return;
      }
      if (ctx.provider === 'anthropic' && account.type === 'apikey') {
        const reason = classifyCreditRefusal(429, responseBody);
        if (reason) return creditRefusal(reason, 429);
      }
      const responseHeaders = {};
      const responseConnectionHeaders = connectionHeaderNames(upstreamRes.headers.get('connection'));
      for (const [key, value] of upstreamRes.headers.entries()) {
        if (HOP_BY_HOP_HEADERS.has(key) || responseConnectionHeaders.has(key)) continue;
        if (key === CODEX_RECOVERY_SESSION_HEADER) continue;
        if (ctx.provider !== 'codex'
            && (key === 'content-encoding' || key === 'content-length')) continue;
        responseHeaders[key] = value;
      }
      if (responseHeaders['retry-after'] == null) {
        responseHeaders['retry-after'] = String(retryAfter);
      }
      ctx.last429 = { body: responseBody, headers: responseHeaders };

      if (staleAfterReset && !res.destroyed && retryCount < maxRetries) {
        console.log(`[TeamCodex] 429 on "${account.name}" was dispatched before its reset credit landed — ignoring it and retrying`);
        if (logDir) {
          appendLogSection(`=== RESPONSE 429 — dispatched before reset credit, retrying ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
          flushRequestLog(logDir, reqId, logSections, hooks);
        }
        releaseHeld();
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
      }

      // A model-scoped exhaustion must only exclude this account for that model.
      // Globally throttling it would unnecessarily remove healthy Sonnet/Haiku
      // capacity for up to five minutes.
      if (accountManager.isModelExhausted(account, ctx.model)) {
        ctx.tried429.add(account);
        console.log(`[TeamClaude] 429 (model quota exhausted) on "${account.name}" — switching for ${ctx.model}`);
        if (!res.destroyed
            && (hasUsable(ctx.tried429) || hasCapped(ctx.tried429))) {
          releaseHeld();
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
        }
        releaseHeld();
        // Every account is out of quota for THIS model tier. Before waiting on
        // a (possibly days-away) weekly reset or surfacing a 429, walk the
        // configured fallback chain — a rewrite to a still-served model keeps
        // the client's turn alive.
        {
          const fallback = nextModelFallback(ctx, req, body);
          if (fallback && !res.destroyed) {
            logModelFallback(ctx, fallback, `fleet exhausted for ${ctx.model}`);
            ctx.model = fallback.model;
            ctx.tried429.clear();
            ctx.tried5xx.clear();
            return forwardRequest(req, res, fallback.body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
          }
        }
        // Continuity polls: each pass sleeps at most continuityMaxSleepMs and
        // retries. That is right for a 5h window, which really does clear while
        // we wait. A model-tier window is WEEKLY, so with no fallback configured
        // (the default `modelFallbacks: {}`) the same pass repeats until the week
        // rolls over: the client hangs for days and every sleep burns one real
        // upstream 429. Bound the polling; once the budget is spent the client
        // gets its 429 and can back off far more cheaply than we can.
        const deadlineMode = ctx.continuity.maxWaitMs > 0;
        const legacyWaitOpen = !deadlineMode
          && (ctx.modelWaitPasses || 0) < MODEL_EXHAUST_WAIT_PASSES;
        if (ctx.continuity.enabled && !res.destroyed && (deadlineMode || legacyWaitOpen)) {
          if (!deadlineMode) ctx.modelWaitPasses = (ctx.modelWaitPasses || 0) + 1;
          const wait = computeRetryAfter(
            accountManager.getStatus().accounts,
            accountManager.switchThreshold,
            ctx.model,
          );
          const deadlineAt = deadlineMode ? startContinuityDeadline(ctx) : null;
          const waited = await ctx.continuity.waitFor(wait, ctx.abortSignal, deadlineAt);
          if (ctx.abortSignal?.aborted || res.destroyed) return;
          if (!waited) {
            sendSaved429(res, ctx);
            return;
          }
          ctx.tried429.clear();
          return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
        }
        ctx.status = 429;
        if (!res.headersSent) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': String(retryAfter) });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'rate_limit_error', message: `Model quota exhausted (retry in ${retryAfter}s).` },
          }));
        }
        return;
      }

      if (accountManager.isExhausted(account)) {
        accountManager.noteGraceRefused(account, rateLimitHeaders);
        // Account policy: redeem a reset credit on THIS account and retry it
        // here, before throttling/switching. (The fleet policy waits for the
        // acquisition dead end instead, so rotation to a healthy account wins.)
        // Once per account per request and only while the request's single
        // redemption pass is unspent (a fleet pass earlier in this request
        // already used it). The retry does NOT count toward maxRetries so a
        // second 429 still reaches the normal throttle → dead end →
        // Codex-native fail-fast body (never the legacy backstop).
        if (ctx.resetCredits?.policy === 'account' && !res.destroyed
            && ctx.resetCreditAttempts < 1
            && !ctx.resetCreditRetried.has(account)) {
          const attempt = await ctx.resetCredits.account(account, '429-exhausted', ctx.model);
          // Any outcome that may have spent a credit (reset, reset with no
          // windows, timeout/5xx) IS the request's single pass: the dead end
          // that follows must fail fast, not walk the pool spending again.
          if (attempt.kind !== 'no-spend') ctx.resetCreditAttempts = Math.max(ctx.resetCreditAttempts, 1);
          if (attempt.reset) {
            ctx.resetCreditRetried.add(account);
            if (res.destroyed) return;
            if (logDir) {
              appendLogSection(`=== RESPONSE 429 — account quota exhausted, reset credit redeemed, retrying same account ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
              flushRequestLog(logDir, reqId, logSections, hooks);
            }
            releaseHeld();
            return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir);
          }
        }
        // (a) Account-level exhaustion: throttle this account (so
        // getActiveAccount skips it until it resets) and immediately
        // re-dispatch to another available account — never sleep holding the
        // client. When every account is throttled, getActiveAccount returns
        // null and the client gets a 429 to back off on its own.
        // A credit-backed account that still gets a limit 429 was NOT served
        // from credits: hold it off the credit tier as well, so the short
        // throttle lapsing cannot bring it straight back into a refusal loop.
        // A transient 429 (no usage-limit signal) takes only the bounded
        // Retry-After throttle below.
        // The reached-type header is NOT evidence: it means "included quota
        // reached", the premise of every credit-backed dispatch.
        if (ctx.creditBackedDispatch && creditRefusalInBody(ctx, responseBody,
          upstreamRes.headers.get('content-encoding'), account.name)) {
          accountManager.noteCreditRefusal(account, ctx.codexCreditRefusalMs, ctx.model);
        }
        console.log(`[TeamClaude] 429 (quota exhausted) on "${account.name}" — throttling ${retryAfter}s, switching accounts`);
        accountManager.markRateLimited(account, retryAfter);
        if (logDir) {
          appendLogSection(`=== RESPONSE 429 — account quota exhausted, throttled ${retryAfter}s, switching ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
          flushRequestLog(logDir, reqId, logSections, hooks);
        }
        if (res.destroyed) return;

        // Safety backstop: each retry throttles a distinct account, so
        // getActiveAccount returns null before this can fire. Cap anyway —
        // EXCEPT, exactly once per request, when it still holds an unspent
        // reset-credit pass: retryCount is shared with non-throttling hops
        // (5xx/auth/stale failovers), so under a 5xx burst it can hit the cap
        // on the very 429 that empties the pool. That single extra recursion
        // reaches the acquisition dead end, where the redemption (or the
        // Codex-native fail-fast body) is decided; the one-shot flag keeps a
        // pathological stale-429 loop from bypassing the cap forever.
        const yieldToPass = ctx.resetCredits && ctx.resetCreditAttempts < 1 && !ctx.resetCreditBackstopYielded;
        if (retryCount >= maxRetries && yieldToPass) {
          ctx.resetCreditBackstopYielded = true;
          console.log(`[TeamCodex] Retry cap reached on "${account.name}" with an unspent reset-credit pass — yielding once to the acquisition dead end`);
        }
        if (retryCount >= maxRetries && !yieldToPass) {
          ctx.status = 429;
          const ra = computeRetryAfter(accountManager.getStatus().accounts, accountManager.switchThreshold, ctx.model);
          if (!res.headersSent) {
            res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': String(ra) });
            res.end(JSON.stringify({
              type: 'error',
              error: { type: 'rate_limit_error', message: `All accounts throttled. Retry in ${ra}s.` },
            }));
          }
          return;
        }
        releaseHeld(); // throttled this account; switch to another
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
      }

      // (b) Non-exhaustion 429: usually an account-level request-rate /
      // concurrency limit (the account still has token quota, but is being hit
      // too fast) — or a transient / global limit. Try ANOTHER account for THIS
      // request (per-request exclusion via ctx.tried429) so concurrent overflow
      // spreads to an idle account instead of failing. Crucially we do NOT
      // throttle the account: throttling on a request-global 429 would poison
      // the fleet for unrelated requests. The configured failover budget bounds
      // this replay before continuity handling or passthrough; no account
      // state is mutated either way. A complete 429 rejection is replayable
      // even for POST because upstream completed the rejection.
      ctx.tried429.add(account);
      const failoverLimit = ctx.continuity.rateLimitFailovers;
      if (!res.destroyed && retryCount < maxRetries && ctx.tried429.size <= failoverLimit
          && (hasUsable(ctx.tried429) || hasCapped(ctx.tried429))) {
        console.log(`[TeamClaude] 429 (rate/transient) on "${account.name}" — switching account for this request`);
        if (logDir) {
          appendLogSection(`=== RESPONSE 429 — rate/transient, switching account (not throttled) ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
          flushRequestLog(logDir, reqId, logSections, hooks);
        }
        releaseHeld(); // free this account's slot before trying another
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
      }

      const maxOverload = Math.max(0, envInt('TEAMCLAUDE_OVERLOAD_RETRIES', 6));
      const deadlineMode = ctx.continuity.enabled && ctx.continuity.maxWaitMs > 0;
      const deadlineAt = deadlineMode ? startContinuityDeadline(ctx) : null;
      const deadlineOpen = deadlineMode && Date.now() < deadlineAt;
      const legacyRetryOpen = !deadlineMode && ctx.overloadRetries < maxOverload;
      // A BYOK 429 must not open the process-global cooldown: that variable is
      // shared with every Claude Code session, so one third-party client's
      // headerless 429 would stall the whole fleet. BYOK falls straight through
      // to the pass-through 429 below and lets its own client back off.
      if (ctx.continuity.enabled && ctx.byok !== true
          && !res.destroyed && (deadlineOpen || legacyRetryOpen)) {
        const backoffBase = Math.max(50, envInt('TEAMCLAUDE_OVERLOAD_BACKOFF_BASE_MS', 1000));
        const backoffCap = Math.max(backoffBase, envInt('TEAMCLAUDE_OVERLOAD_BACKOFF_CAP_MS', 10000));
        const exponentialBackoff = Math.min(
          backoffBase * 2 ** Math.min(ctx.overloadRetries, 30),
          backoffCap,
        );
        const waitMs = Math.max(retryAfter * 1000, exponentialBackoff);
        ctx.overloadRetries += 1;
        const retryBudget = deadlineMode
          ? `${Math.max(0, deadlineAt - Date.now())}ms remaining`
          : `${ctx.overloadRetries}/${maxOverload}`;
        console.log(`[TeamClaude] 429 (global) on "${account.name}" — cooling down internally (${retryBudget})`);
        releaseHeld();
        ctx.continuity.deferMs(waitMs);
        const waited = await ctx.continuity.waitGlobal(ctx.abortSignal, ctx);
        if (ctx.abortSignal?.aborted || res.destroyed) return;
        if (waited) {
          ctx.tried429.clear();
          ctx.tried5xx.clear();
          return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
        }
      }

      console.log(`[TeamClaude] 429 (global) on "${account.name}" — failover budget exhausted, passing through`);
      ctx.status = 429;
      if (logDir) {
        appendLogSection(`=== RESPONSE 429 — global, passed through after exhausting failover budget ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
      if (sendSaved429(res, ctx)) return;
      if (res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': String(retryAfter) });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: `Upstream rate limited (retry in ${retryAfter}s).` },
        }));
      }
      return;
    }

    // Handle retryable upstream 5xx (notably 529 "Overloaded" — Anthropic is over
    // capacity). Unlike a 429, a 529 is NOT account-specific: every account hits
    // the same overloaded upstream. Surfacing it fails the client's turn, so:
    //   (1) fail this request over to another account (cheap; for 500/502/503/504 a
    //       different account/region is occasionally healthier), then
    //   (2) once every account has 5xx'd for this request, wait a bounded
    //       exponential backoff and retry the whole fleet — the client transparently
    //       gets the eventual success instead of an error.
    // Outside continuity mode the configured backoff budget bounds the wait.
    // In continuity mode the client explicitly chose continuity over fail-fast:
    // keep the request inside the proxy until upstream recovers or the client
    // disconnects. No account state is mutated — a 529 is upstream overload,
    // not a bad account.
    if (RETRYABLE_STATUS.has(upstreamRes.status)) {
      const code = upstreamRes.status;

      // A 5xx only proves the response failed, not that the upstream skipped
      // the request. Replaying a POST here can duplicate inference, tool side
      // effects, and billing. Complete 503/507 responses are still ambiguous:
      // the provider may have accepted the request before the error surfaced.
      // Only exact-session TUI continuation may recover an unsafe POST.
      //
      // Narrow codex-mode exception (qjc fork, B1): a complete 503/529 whose
      // body is a JSON error object, received before a single byte reached the
      // client, is a capacity rejection issued BEFORE inference. The Codex CLI
      // renders the passthrough as "model is at capacity" and never retries by
      // itself, so that one shape is replayed through the same failover/backoff
      // loop a replay-safe request uses — bounded by the existing retry budget
      // and by TEAMCODEX_OVERLOAD_HOLD_MS (total hold per client request; 0
      // disables the exception). No account state is mutated on this path.
      let codexReplayable = false;
      // Why a codex POST 503/529 was NOT replayed — logged so a silent
      // "passing through without replay" can be explained from the log alone.
      let codexNotReplayable = null;
      const codexCandidate = !replaySafe && ctx.provider === 'codex' && method === 'POST'
        && CODEX_CAPACITY_REPLAY_STATUS.has(code);
      if (codexCapacityReplayEligible({
        replaySafe, provider: ctx.provider, method, url: req.url, status: code, res,
      })) {
        codexNotReplayable = await readCodexCapacityRejection(upstreamRes, ctx);
        codexReplayable = codexNotReplayable == null;
      } else {
        if (codexCandidate) {
          codexNotReplayable = !isCodexResponsesPath(req.url) ? 'not-responses-path'
            : res.headersSent ? 'headers-sent'
              : 'client-gone';
        }
        await upstreamRes.body?.cancel();
      }

      const codexHoldMs = Math.max(0, envInt('TEAMCODEX_OVERLOAD_HOLD_MS', 90_000));
      if (codexReplayable && codexHoldMs === 0) codexNotReplayable = 'hold-disabled';
      if (codexCandidate && codexNotReplayable) {
        console.log(`[TeamCodex] ${code} not replayable: ${codexNotReplayable}`);
      }
      let codexHeldMs = 0;
      if (codexReplayable) {
        if (ctx.codexOverloadHeldSince == null) ctx.codexOverloadHeldSince = Date.now();
        codexHeldMs = Date.now() - ctx.codexOverloadHeldSince;
      }
      const codexHoldOpen = codexReplayable && codexHeldMs < codexHoldMs;

      // Legacy unsafe-POST passthrough. Its shape (status, recovery header,
      // message) is a wrapper recovery signal — keep it byte-identical, and
      // reuse it when the codex replay runs out of budget or hold time.
      const passThroughUnsafe = () => {
        console.log(`[TeamClaude] ${code} after ${method} dispatch on "${account.name}" — passing through without replay`);
        accountManager.noteUpstreamFailure(account, ctx.affinityKey, ctx.upstreamFailureAvoidMs, `HTTP ${code} after dispatch`);
        ctx.status = code;
        if (logDir) {
          appendLogSection(`=== RESPONSE ${code} — unsafe request was not replayed ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
          flushRequestLog(logDir, reqId, logSections, hooks);
        }
        if (!res.destroyed && !res.headersSent) {
          const responseHeaders = codexRecoveryResponseHeaders(
            req,
            body,
            ctx,
            method,
            { 'Content-Type': 'application/json' },
          );
          res.writeHead(code, responseHeaders);
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'overloaded_error',
              message: `Upstream overloaded (HTTP ${code}). Request was not replayed.`,
            },
          }));
        }
      };

      if (!replaySafe && !codexHoldOpen) {
        if (codexReplayable) {
          console.log(`[TeamCodex] ${code} capacity on "${account.name}" — hold cap ${codexHoldMs}ms reached (held ${codexHeldMs}ms, ${ctx.overloadRetries} backoffs), passing through`);
        }
        passThroughUnsafe();
        return;
      }

      const maxOverload = Math.max(0, envInt('TEAMCLAUDE_OVERLOAD_RETRIES', 6));
      const backoffBase = Math.max(50, envInt('TEAMCLAUDE_OVERLOAD_BACKOFF_BASE_MS', 1000));
      const backoffCap = Math.max(backoffBase, envInt('TEAMCLAUDE_OVERLOAD_BACKOFF_CAP_MS', 10000));

      if (codexReplayable) {
        console.log(`[TeamCodex] ${code} capacity on "${account.name}" — JSON error before any client bytes, retrying (${ctx.overloadRetries}/${maxOverload}, held ${codexHeldMs}ms)`);
      }

      // (1) Per-request failover to an account not yet 5xx'd (or 429'd) this
      // request.
      ctx.tried5xx.add(account);
      const exclude5xx = new Set([...ctx.tried429, ...ctx.tried5xx]);
      if (!res.destroyed && retryCount < maxRetries
          && (hasUsable(exclude5xx) || hasCapped(exclude5xx))) {
        console.log(`[TeamClaude] ${code} on "${account.name}" — switching account for this request`);
        if (logDir) {
          appendLogSection(`=== RESPONSE ${code} — transient upstream 5xx, switching account ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
          flushRequestLog(logDir, reqId, logSections, hooks);
        }
        releaseHeld(); // free this account's slot before trying another
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
      }

      // (2) Every account 5xx'd for this request → upstream overload. Back off and
      // retry the whole fleet so the client transparently rides out the blip.
      const overloadRetryOpen = ctx.overloadRetries < maxOverload;
      if (!res.destroyed && overloadRetryOpen) {
        const retryAfterMs = parseRetryAfterMs(upstreamRes.headers.get('retry-after'));
        const backoffMs = Math.min(
          backoffBase * 2 ** Math.min(ctx.overloadRetries, 30),
          backoffCap,
        );
        const waitMs = Math.max(retryAfterMs, backoffMs);
        // codex: a wait that would overrun the hold cap only delays the same
        // passthrough — surface it now instead of parking the client.
        if (codexReplayable && codexHeldMs + waitMs > codexHoldMs) {
          console.log(`[TeamCodex] ${code} capacity on "${account.name}" — backoff ${waitMs}ms would exceed hold cap ${codexHoldMs}ms (held ${codexHeldMs}ms), passing through`);
          passThroughUnsafe();
          return;
        }
        ctx.overloadRetries += 1;
        const retryBudget = `${ctx.overloadRetries}/${maxOverload}`;
        console.log(`[TeamClaude] ${code} on every account — upstream overloaded, backing off ${waitMs}ms (retry ${ctx.overloadRetries}, ${retryBudget})`);
        if (logDir) {
          appendLogSection(`=== RESPONSE ${code} — all accounts overloaded, backoff ${waitMs}ms (retry ${ctx.overloadRetries}, ${retryBudget}) ===`);
          flushRequestLog(logDir, reqId, logSections, hooks);
        }
        await sleepOrAbort(waitMs, ctx.abortSignal);
        if (res.destroyed || ctx.abortSignal?.aborted) return;
        ctx.tried5xx.clear();
        releaseHeld();
        return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
      }

      // (3) Backoff budget spent — surface the 5xx rather than hold the client forever.
      if (codexReplayable) {
        console.log(`[TeamCodex] ${code} capacity on "${account.name}" — retry budget spent after ${ctx.overloadRetries} backoffs (held ${codexHeldMs}ms), passing through`);
        passThroughUnsafe();
        return;
      }
      console.log(`[TeamClaude] ${code} on "${account.name}" — overload persisted after ${ctx.overloadRetries} backoffs, passing through`);
      ctx.status = code;
      if (logDir) {
        appendLogSection(`=== RESPONSE ${code} — overload persisted after ${ctx.overloadRetries} backoffs, passed through ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
      if (res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'overloaded_error', message: `Upstream overloaded (HTTP ${code}). Retried ${ctx.overloadRetries}x.` },
        }));
      }
      return;
    }

    // Log response headers
    if (logDir) {
      appendLogSection(`=== RESPONSE ${upstreamRes.status} ===\n${formatHeaders(upstreamRes.headers, metadataOnlyLog)}`);
    }

    ctx.status = upstreamRes.status;

    if (ctx.provider === 'codex' && upstreamRes.status >= 200 && upstreamRes.status < 300) {
      accountManager.clearModelUnsupported(account, ctx.model);
    }

    // A 2xx on this account is live upstream proof its subscription serves
    // again — clear the persistent lapse flag (memory + config). Guarded on
    // the flag so the common path never touches account or config state.
    if (account.subscriptionDisabled && upstreamRes.status >= 200 && upstreamRes.status < 300) {
      console.log(`[TeamClaude] 2xx on "${account.name}" — clearing subscription-disabled flag`);
      accountManager.setSubscriptionDisabled(account, false);
    }

    const responseHeaders = {};
    const responseConnectionHeaders = connectionHeaderNames(upstreamRes.headers.get('connection'));
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (HOP_BY_HOP_HEADERS.has(key) || responseConnectionHeaders.has(key)) continue;
      if (key === CODEX_RECOVERY_SESSION_HEADER) continue;
      if (ctx.provider !== 'codex'
          && (key === 'content-encoding' || key === 'content-length')) continue;
      responseHeaders[key] = value;
    }

    // Same predicate the supervisor relay uses (index.js). These two must agree:
    // the supervisor only frames what the worker framed, so a local copy that
    // drifts would silently break recovery on whatever the two classify differently.
    if (isStreaming && upstreamRes.body) {
      const parseStreamUsage = ctx.provider !== 'codex'
        || !String(upstreamRes.headers.get('content-encoding') || '')
          .split(',')
          .some(encoding => encoding.trim() && encoding.trim().toLowerCase() !== 'identity');
      const streamLog = logDir && !metadataOnlyLog
        ? {
            chunks: [],
            bytes: 0,
            truncated: false,
            maxBytes: ctx.maxResponseBytes,
            reserveBytes: ctx.reserveAuxiliaryResponseBytes,
            releaseBytes: ctx.releaseAuxiliaryResponseBytes,
          }
        : null;
      // Defer headers only until the first whole frame. Unsafe requests cannot
      // be replayed internally, so buffering their entire generation only hides
      // progress and heartbeats from the client until it times out.
      const ensureHeaders = () => {
        if (!res.headersSent) res.writeHead(upstreamRes.status, responseHeaders);
      };
      // Codex-mode pre-output staging (B2, see stageCodexPreOutput). Scope:
      // POST /codex/responses, a single identity/gzip/x-gzip/deflate/br
      // encoding (raw bytes staged, decoded on the side to classify), 2xx,
      // nothing sent yet, and the hold cap enabled (TEAMCODEX_OVERLOAD_HOLD_MS=0
      // disables B1 and B2 alike). streamRecovery stays anthropic-only — codex
      // never gets the anthropic-shaped error injection.
      let streamBody = upstreamRes.body;
      const codexPrestreamEncoding = codexPrestreamEncodingOf(upstreamRes.headers.get('content-encoding'));
      const codexEncodingTag = codexPrestreamEncoding && codexPrestreamEncoding !== 'identity'
        ? `, ${codexPrestreamEncoding}` : '';
      const codexPrestreamHoldMs = Math.max(0, envInt('TEAMCODEX_OVERLOAD_HOLD_MS', 90_000));
      const codexPrestreamMaxMs = Math.max(
        CODEX_PRESTREAM_STAGE_MIN_MS,
        envInt('CODEX_PRESTREAM_STAGE_MAX_MS', codexPrestreamHoldMs),
      );
      const codexPrestreamReasoningMaxMs = Math.max(
        CODEX_PRESTREAM_STAGE_MIN_MS,
        envInt('CODEX_PRESTREAM_REASONING_MAX_MS', CODEX_PRESTREAM_REASONING_DEFAULT_MS),
      );
      // Why the gate did NOT stage — without this, a turn that fails in 3s and
      // one that never entered B2 look identical in the log (2026-09-17). The
      // diagnostics are CODEX-ONLY: anthropic mode never enters B2, and saying
      // so on every stream would put new noise in a different product surface
      // (the Claude pool's log), so a non-codex provider is skipped silently and
      // there is no `not-codex` reason at all.
      const codexPrestreamEligible = ctx.provider === 'codex';
      const codexPrestreamSkip = !codexPrestreamEligible ? null
        : (method !== 'POST' || replaySafe) ? 'not-post'
          : !isCodexResponsesPath(req.url) ? 'not-responses-path'
            : !(upstreamRes.status >= 200 && upstreamRes.status < 300) ? 'non-2xx'
              : (res.headersSent || res.destroyed) ? 'headers-sent'
                : codexPrestreamHoldMs <= 0 ? 'hold-disabled'
                  : codexPrestreamEncoding == null ? 'unsupported-encoding'
                    : null;
      const codexPrestreamStageBytes = codexPrestreamStageMaxBytes();
      const codexPrestreamReserved = codexPrestreamEligible && codexPrestreamSkip == null
        && ctx.reserveAuxiliaryResponseBytes(codexPrestreamStageBytes);
      if (codexPrestreamEligible && (codexPrestreamSkip != null || !codexPrestreamReserved)) {
        const reason = codexPrestreamSkip ?? 'aux-budget';
        if (codexPrestreamDiagAllowed(accountManager, account, reason)) {
          console.log(`[TeamCodex] prestream skip: ${reason}`);
        }
      } else if (codexPrestreamReserved) {
        let stage;
        try {
          stage = await stageCodexPreOutput(upstreamRes.body, {
            idleTimeoutMs: ctx.streamIdleTimeoutMs,
            maxBytes: codexPrestreamStageBytes,
            maxMs: codexPrestreamMaxMs,
            encoding: codexPrestreamEncoding,
            reasoningMaxMs: codexPrestreamReasoningMaxMs,
          });
        } finally {
          ctx.releaseAuxiliaryResponseBytes(codexPrestreamStageBytes);
        }
        if (stage.verdict === 'failed') {
          if (res.destroyed || ctx.abortSignal?.aborted) {
            // Client left during staging: drop upstream, no further hits. The
            // request's finally releases the slot.
            await stage.cancel();
            return;
          }
          const { failure } = stage;
          const label = `${failure.code ? `${failure.kind} ${failure.code}` : failure.kind}${codexEncodingTag}`;
          const replayable = failure.replayable && !res.headersSent;
          let codexHeldMs = 0;
          if (replayable) {
            if (ctx.codexOverloadHeldSince == null) ctx.codexOverloadHeldSince = Date.now();
            codexHeldMs = Date.now() - ctx.codexOverloadHeldSince;
          }
          const maxOverload = Math.max(0, envInt('TEAMCLAUDE_OVERLOAD_RETRIES', 6));
          const backoffBase = Math.max(50, envInt('TEAMCLAUDE_OVERLOAD_BACKOFF_BASE_MS', 1000));
          const backoffCap = Math.max(backoffBase, envInt('TEAMCLAUDE_OVERLOAD_BACKOFF_CAP_MS', 10000));
          // Same budget and hold cap as B1: (1) per-request failover to an
          // account not yet tried, (2) bounded fleet backoff, (3) passthrough.
          let plan = null;
          let waitMs = 0;
          if (replayable && codexHeldMs < codexPrestreamHoldMs) {
            ctx.tried5xx.add(account);
            const excludeStage = new Set([...ctx.tried429, ...ctx.tried5xx]);
            if (retryCount < maxRetries && (hasUsable(excludeStage) || hasCapped(excludeStage))) {
              plan = 'failover';
            } else if (ctx.overloadRetries < maxOverload) {
              waitMs = Math.min(backoffBase * 2 ** Math.min(ctx.overloadRetries, 30), backoffCap);
              if (codexHeldMs + waitMs <= codexPrestreamHoldMs) plan = 'backoff';
            }
          }
          if (plan) {
            console.log(`[TeamCodex] pre-output stream failure on "${account.name}" (${label}) — replaying (${ctx.overloadRetries}/${maxOverload}, held ${codexHeldMs}ms)`);
            if (logDir) {
              appendLogSection(`=== STREAM pre-output ${label} — replaying (${plan}) ===`);
              flushRequestLog(logDir, reqId, logSections, hooks);
            }
            await stage.cancel(); // no account state mutated — capacity, not a bad credential
            releaseHeld(); // free this account's slot before trying another / waiting
            if (plan === 'failover') {
              return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
            }
            ctx.overloadRetries += 1;
            console.log(`[TeamCodex] pre-output stream failure on every account — backing off ${waitMs}ms (retry ${ctx.overloadRetries}/${maxOverload}, held ${codexHeldMs}ms)`);
            await sleepOrAbort(waitMs, ctx.abortSignal);
            if (res.destroyed || ctx.abortSignal?.aborted) return;
            ctx.tried5xx.clear();
            return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
          }
          console.log(replayable
            ? `[TeamCodex] pre-output stream failure on "${account.name}" (${label}) — budget spent (${ctx.overloadRetries} backoffs, held ${codexHeldMs}ms), passing through`
            : `[TeamCodex] pre-output stream failure on "${account.name}" (${label}) — not replayable, passing through`);
          if (logDir) {
            appendLogSection(`=== STREAM pre-output ${label} — passed through ===`);
            flushRequestLog(logDir, reqId, logSections, hooks);
          }
        }
        if (stage.capped) {
          console.log(`[TeamCodex] pre-output staging cap ${codexPrestreamMaxMs}ms reached on "${account.name}"${codexEncodingTag ? ` (${codexPrestreamEncoding})` : ''} — going live`);
        } else if (stage.reasoningCapped) {
          console.log(`[TeamCodex] pre-output reasoning cap ${codexPrestreamReasoningMaxMs}ms reached on "${account.name}"${codexEncodingTag} — going live`);
        }
        if (stage.verdict === 'live'
            && codexPrestreamDiagAllowed(accountManager, account, `live:${stage.reason}`)) {
          const why = stage.reason === 'output' ? `output:${stage.event || 'unknown'}` : stage.reason;
          console.log(`[TeamCodex] prestream live on "${account.name}"${codexEncodingTag}: ${why} after ${stage.frames} frames, ${stage.elapsedMs}ms`);
        }
        // Live or passthrough: replay the staged bytes through the legacy
        // path so the client sees exactly what it always did, just later.
        streamBody = stage.resume();
      }
      if (!ctx.streamRecovery) ensureHeaders(); // legacy: headers first, bytes as they come
      const outcome = await streamResponse(
        streamBody,
        res,
        account,
        accountManager,
        streamLog,
        ctx.streamRecovery,
        ctx.streamRecovery && ctx.continuity.enabled && replaySafe,
        ensureHeaders,
        ctx.maxResponseBytes,
        ctx.streamIdleTimeoutMs,
        ctx.streamTotalTimeoutMs,
        ctx.reserveResponseBytes,
        ctx.reserveAuxiliaryResponseBytes,
        ctx.releaseAuxiliaryResponseBytes,
        parseStreamUsage,
        upstreamRes.headers.get('content-encoding'),
        promptTokensSink(ctx, accountManager),
      );
      if (outcome.limitExceeded && !res.headersSent && !res.destroyed) {
        ctx.status = 502;
        res.writeHead(502, codexRecoveryResponseHeaders(
          req,
          body,
          ctx,
          method,
          { 'Content-Type': 'application/json' },
        ));
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'proxy_error',
            message: `Upstream stream exceeded the ${ctx.maxResponseBytes}-byte response limit.`,
          },
        }));
        return;
      }
      if (outcome.preStreamFailure && !res.headersSent && !res.destroyed) {
        // Nothing reached the client, but upstream may already have accepted
        // the request. Only replay-safe methods can move to another account;
        // an unsafe POST is surfaced as a retryable error for the client to
        // decide, avoiding a hidden duplicate execution inside the proxy.
        if (!replaySafe) {
          console.log(`[TeamClaude] Upstream stream ${outcome.preStreamFailure} after ${method} dispatch on "${account.name}" — not replaying`);
          accountManager.noteUpstreamFailure(account, ctx.affinityKey, ctx.upstreamFailureAvoidMs, `Stream ${outcome.preStreamFailure} after dispatch`);
          if (logDir) {
            appendLogSection(`=== STREAM ${outcome.preStreamFailure} — unsafe request was not replayed ===`);
            flushRequestLog(logDir, reqId, logSections, hooks);
          }
          ctx.status = 529;
          res.writeHead(529, codexRecoveryResponseHeaders(
            req,
            body,
            ctx,
            method,
            { 'Content-Type': 'application/json', 'retry-after': '5' },
          ));
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'overloaded_error',
              message: 'Upstream stream failed after dispatch. Request was not replayed; please retry.',
            },
          }));
          return;
        }

        console.log(`[TeamClaude] Upstream stream ${outcome.preStreamFailure} before any data on "${account.name}" — replaying on another account`);
        if (logDir) {
          appendLogSection(`=== STREAM ${outcome.preStreamFailure} before any data — replaying ===`);
          flushRequestLog(logDir, reqId, logSections, hooks);
        }
        ctx.tried5xx.add(account);
        const excludeStream = new Set([...ctx.tried429, ...ctx.tried5xx]);
        if (retryCount < maxRetries
            && (hasUsable(excludeStream) || hasCapped(excludeStream))) {
          releaseHeld();
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
        }
        const maxOverload = Math.max(0, envInt('TEAMCLAUDE_OVERLOAD_RETRIES', 6));
        if (ctx.continuity.enabled && ctx.overloadRetries < maxOverload) {
          const backoffBase = Math.max(50, envInt('TEAMCLAUDE_OVERLOAD_BACKOFF_BASE_MS', 1000));
          const backoffCap = Math.max(backoffBase, envInt('TEAMCLAUDE_OVERLOAD_BACKOFF_CAP_MS', 10000));
          const waitMs = Math.min(
            backoffBase * 2 ** Math.min(ctx.overloadRetries, 30),
            backoffCap,
          );
          ctx.overloadRetries += 1;
          console.log(`[TeamClaude] Upstream stream failed on every account — backing off ${waitMs}ms (retry ${ctx.overloadRetries}/${maxOverload})`);
          releaseHeld();
          await sleepOrAbort(waitMs, ctx.abortSignal);
          if (res.destroyed || ctx.abortSignal?.aborted) return;
          ctx.tried5xx.clear();
          return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir);
        }
        ctx.status = 529;
        res.writeHead(529, { 'Content-Type': 'application/json', 'retry-after': '5' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'overloaded_error', message: 'Upstream stream failed before any data. Please retry.' },
        }));
        return;
      }
      if (outcome.injected) {
        // NOT an account failure: the response was already partially delivered,
        // so the only recovery that helps is the CLIENT retrying — which the
        // injected error event triggers. No account state is mutated.
        console.log(`[TeamClaude] Upstream stream ${outcome.reason} on "${account.name}" — appended retryable error event for client-side retry`);
      }
      if (!outcome.injected && (outcome.terminalEvent === 'error' || outcome.terminalEvent === 'response.failed')) {
        // The upstream itself ended the stream with an error event (e.g. the
        // Codex backend's "An error occurred while processing your request …
        // request ID …"). It was relayed verbatim — nothing to replay — but the
        // client's own reconnect must not be pinned to the failing account.
        accountManager.noteUpstreamFailure(account, ctx.affinityKey, ctx.upstreamFailureAvoidMs, `Upstream ${outcome.terminalEvent} event`);
      }
      if (ctx.provider === 'codex' && isCodexInferenceRequest(req)
          && upstreamRes.status >= 200 && upstreamRes.status < 300
          && outcome.responseCompleted) {
        accountManager.markAccountSuccess(account);
        await accountManager.waitForAccountFlag(account).catch(err => {
          console.error(`[TeamClaude] Failed to persist subscription recovery for "${account.name}": ${err.message}`);
        });
      }
      if (streamLog) {
        const truncation = streamLog.truncated
          ? `\n[stream log truncated at ${streamLog.maxBytes} bytes]`
          : '';
        const heading = `=== RESPONSE BODY (streamed${outcome.injected ? `; ${outcome.reason} → injected retryable error event` : ''}) ===`;
        await writeStreamRequestLog(logDir, reqId, logSections, heading, streamLog, truncation, hooks);
        streamLog.releaseBytes(streamLog.bytes);
        streamLog.bytes = 0;
        streamLog.chunks.length = 0;
      } else if (logDir) {
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
    } else {
      // Buffer non-SSE bodies before sending headers so replay-safe methods can
      // recover from body-read failures and oversized upstream responses can be
      // rejected cleanly without exposing partial attacker-controlled bytes.
      const buf = await readBodyBounded(
        upstreamRes.body,
        ctx.maxResponseBytes,
        ctx.reserveResponseBytes,
        ctx.releaseReservedResponseBytes,
      );
      if (buf === null) {
        ctx.status = 502;
        res.writeHead(502, codexRecoveryResponseHeaders(
          req,
          body,
          ctx,
          method,
          { 'Content-Type': 'application/json' },
        ));
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'proxy_error', message: 'Upstream response exceeded the proxy limit.' },
        }));
        return;
      }
      let responseCompleted = false;
      if (ctx.provider === 'codex' && upstreamRes.headers.get('content-encoding')) {
        if (ctx.reserveAuxiliaryResponseBytes(CODEX_ERROR_INSPECTION_MAX_BYTES)) {
          try {
            const inspectionBody = decodeBodyForInspection(
              buf,
              upstreamRes.headers.get('content-encoding'),
              CODEX_ERROR_INSPECTION_MAX_BYTES,
            );
            if (inspectionBody != null) {
              extractUsageFromBody(inspectionBody, account, accountManager);
              responseCompleted = isCompletedCodexResponse(inspectionBody);
            }
          } finally {
            ctx.releaseAuxiliaryResponseBytes(CODEX_ERROR_INSPECTION_MAX_BYTES);
          }
        }
      } else {
        const promptTokens = extractUsageFromBody(buf, account, accountManager);
        promptTokensSink(ctx, accountManager)?.(promptTokens);
        responseCompleted = isCompletedCodexResponse(buf);
      }
      if (ctx.provider === 'codex' && isCodexInferenceRequest(req)
          && upstreamRes.status >= 200 && upstreamRes.status < 300
          && responseCompleted) {
        accountManager.markAccountSuccess(account);
        await accountManager.waitForAccountFlag(account).catch(err => {
          console.error(`[TeamClaude] Failed to persist subscription recovery for "${account.name}": ${err.message}`);
        });
      }
      if (logDir && !metadataOnlyLog) {
        appendLogSection(formatLogBody('=== RESPONSE BODY', buf));
        flushRequestLog(logDir, reqId, logSections, hooks);
      } else if (logDir) {
        flushRequestLog(logDir, reqId, logSections, hooks);
      }
      if (!res.headersSent) res.writeHead(upstreamRes.status, responseHeaders);
      res.end(buf.length ? buf : undefined);
    }
  } catch (err) {
    // Any error in this attempt makes the launch's last outcome unattributable.
    if (ctx.recoveryHandle) ctx.recoveryLedger?.record(ctx.recoveryHandle, account.accountUuid, 0);
    if (upstreamDeadline.timedOut && !res.destroyed) {
      if (continuityBoundedTimeout && replaySafe && sendSaved429(res, ctx)) return;
      console.error(`[TeamClaude] Upstream response timed out on account "${account.name}"`);
      if (logDir) {
        appendLogSection('=== ERROR ===\nUpstream response timed out.');
        flushRequestLog(logDir, reqId, logSections, hooks);
      }

      ctx.tried5xx.add(account);
      if (!continuityBoundedTimeout && replaySafe && retryCount < maxRetries
          && (accountManager.anyUsable(ctx.tried5xx, ctx.model, creditScope())
            || accountManager.anyCapped(ctx.tried5xx, ctx.model, creditScope()))) {
        console.log(`[TeamClaude] Response timeout on "${account.name}" — switching account for this request`);
        releaseHeld();
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
      }

      sendUpstreamTimeout(res, ctx, codexRecoveryResponseHeaders(
        req,
        body,
        ctx,
        method,
        { 'Content-Type': 'application/json' },
      ));
      return;
    }

    // Client disconnected → we aborted the upstream fetch (ctx.abortSignal). This
    // is not the account's fault: don't mark it 'error' or fail over (the client
    // is gone). Just unwind — the outer finally releases the slot / inFlightProxied.
    if (ctx.abortSignal?.aborted || err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || res.destroyed) {
      if (!res.writableEnded) res.destroy();
      return;
    }

    console.error(`[TeamClaude] Upstream error (account "${account.name}"):`, describeNetworkError(err));

    if (logDir) {
      appendLogSection(metadataOnlyLog
        ? '=== ERROR ===\nUpstream request failed.'
        : `=== ERROR ===\n${err.stack || err.message}`);
      flushRequestLog(logDir, reqId, logSections, hooks);
    }

    // Undici surfaces a connection that dies WHILE READING THE BODY differently
    // from one that dies at dispatch: `TypeError: terminated` with the socket
    // error as `cause` (code UND_ERR_SOCKET/ECONNRESET), not a top-level code.
    // Buffered non-SSE bodies also reach this path; the method gate below
    // decides whether transport recovery is safe without poisoning the account.
    // Codex mode dispatches with raw http.request, which rejects with the
    // native socket error un-wrapped. When every address family fails, Node
    // throws an AggregateError with an EMPTY message and the per-family codes
    // in `errors[]` — the 2026-10-08 outage produced 568 of these, all of
    // which slipped past this check and parked the whole pool.
    const isTransient = isTransientNetworkError(err);

    // Transient network errors are ambiguous once dispatch starts: upstream may
    // have accepted an unsafe request even when no response reached us. Keep
    // account-local failover for replay-safe methods only. A network blip does
    // not poison the account; exclusion remains per-request via tried5xx.
    if (isTransient) {
      if (replaySafe && !res.headersSent && !res.destroyed && retryCount < maxRetries) {
        ctx.tried5xx.add(account);
        if (accountManager.anyUsable(ctx.tried5xx, ctx.model, creditScope())
          || accountManager.anyCapped(ctx.tried5xx, ctx.model, creditScope())) {
          console.log(`[TeamClaude] Network error on "${account.name}" — switching account for this request`);
          releaseHeld();
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
        }
      }
      if (!replaySafe && !res.headersSent && !res.destroyed) {
        accountManager.noteUpstreamFailure(account, ctx.affinityKey, ctx.upstreamFailureAvoidMs, 'Network error after dispatch');
        ctx.status = 502;
        const responseHeaders = codexRecoveryResponseHeaders(
          req,
          body,
          ctx,
          method,
          { 'Content-Type': 'application/json' },
        );
        res.writeHead(502, responseHeaders);
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'proxy_error',
            message: 'Upstream connection failed after dispatch. Request was not replayed.',
          },
        }));
      } else if (!res.writableEnded) {
        // Legacy/codex mid-stream: only destroy a genuinely unfinished
        // response; destroying after streamResponse ended it can discard tail.
        res.destroy();
      }
      return;
    }

    if (replaySafe && retryCount < maxRetries && !res.headersSent) {
      // Network-level failures are classified transient above and never park.
      // What reaches here is an unclassified send failure: it still carries
      // no auth evidence, so it parks as a short cooldown (markSendFailure)
      // that lapses on its own, and never overwrites a stricter park.
      accountManager.markSendFailure(account);
      releaseHeld(); // this account errored; fail over to another
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir);
    }
    ctx.status = 502;

    if (!res.headersSent) {
      res.writeHead(502, codexRecoveryResponseHeaders(
        req,
        body,
        ctx,
        method,
        { 'Content-Type': 'application/json' },
      ));
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'proxy_error', message: `Upstream error: ${err.message}` },
      }));
    }
  } finally {
    upstreamDeadline.dispose();
    if (!logSections.flushing) logSections.release();
  }
}

/**
 * Stream an SSE response to the client, parsing usage data along the way.
 *
 * With `recover` (anthropic mode, `config.streamRecovery !== false`) the stream
 * is parsed one WHOLE SSE event at a time (SseFramer). With `transactional`
 * (continuity mode) no event is exposed until a terminal event arrives; an
 * abnormal attempt is discarded and returned without leaking partial output.
 * The caller may replay only a replay-safe method; unsafe requests are surfaced
 * for the client to decide. Outside continuity mode, an abnormal end keeps the
 * legacy recovery contract: append a synthetic retryable `overloaded_error`
 * event and let the client retry.
 *
 * With recovery, `ensureHeaders` defers the client's response headers until the
 * first whole frame is forwarded; a failure BEFORE that point returns
 * { preStreamFailure } with the response untouched, so the caller can either
 * replay a safe method or surface an unsafe request without partial output.
 *
 * Returns { injected, reason, preStreamFailure }.
 */
async function streamResponse(
  webStream,
  res,
  account,
  accountManager,
  streamLog,
  recover = false,
  transactional = false,
  ensureHeaders = null,
  transactionMaxBytes = DEFAULT_MAX_RESPONSE_BYTES,
  streamIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  streamTotalTimeoutMs = null,
  reserveResponseBytes = () => true,
  reserveAuxiliaryResponseBytes = () => true,
  releaseAuxiliaryResponseBytes = () => {},
  parseUsage = true,
  contentEncoding = null,
  onPromptTokens = null,
) {
  const reader = webStream.getReader();
  // Per-stream usage state: the response model from message_start prices the
  // output tokens reported later by message_delta (API-key spend ledger).
  const usageState = { onPromptTokens };
  // Usage-parsing side buffer, kept as RAW BYTES and split on the SSE event
  // boundary as bytes ("\n\n" is ASCII, so the split can never land inside a
  // multi-byte UTF-8 sequence). Reservations are in raw bytes too, so the
  // ledger below stays exact. Decoding text first (TextDecoder in streaming
  // mode) retained partial characters inside the decoder, made the re-encoded
  // retained length disagree with the bytes reserved, and threw
  // "Auxiliary response buffer reservation underflow" on the next flush —
  // which left the client response open forever (2026-09-08 incident).
  let sseBuffer = EMPTY_BYTES;
  let sseBufferBytes = 0;
  let usageBufferDisabled = !parseUsage;
  const framer = recover && parseUsage
    ? new SseFramer({
        reserveBytes: reserveAuxiliaryResponseBytes,
        releaseBytes: releaseAuxiliaryResponseBytes,
    })
    : null;
  const terminalObserver = framer || (parseUsage ? new SseFramer() : null);
  const encodedTerminalObserver = parseUsage
    ? null
    : createEncodedSseObserver(
        contentEncoding,
        reserveAuxiliaryResponseBytes,
        releaseAuxiliaryResponseBytes,
      );
  const bufferedFrames = transactional ? [] : null;
  let bufferedBytes = 0;
  let spillFile = null;
  let spillPath = null;
  let spillUnlinked = false;
  let endedNormally = false;
  const streamDeadlineAt = Number.isFinite(streamTotalTimeoutMs)
    ? Date.now() + streamTotalTimeoutMs
    : Infinity;
  const outcome = {
    injected: false,
    reason: null,
    preStreamFailure: null,
    limitExceeded: false,
    completed: false,
    responseCompleted: false,
    terminalEvent: null,
  };

  // Append a well-formed retryable error frame and end. Only called when every
  // byte written so far ended at an event boundary (the framer guarantees it),
  // so the client's SSE parser sees a clean error event, never half a payload.
  const endWithRetryableError = (reason) => {
    outcome.injected = true;
    outcome.reason = reason;
    res.end(sseErrorEvent(
      `TeamClaude: upstream stream ${reason}; the response is incomplete — please retry.`));
  };

  // Forward bytes + fold their text into logging/usage parsing. Returns
  // res.write()'s backpressure verdict.
  const forwardChunk = (bytes) => {
    ensureHeaders?.(); // first whole frame is ready — commit the deferred headers
    const ok = res.write(bytes);
    if (streamLog && !streamLog.truncated) {
      const remaining = streamLog.maxBytes - streamLog.bytes;
      const logged = bytes.length <= remaining ? bytes : bytes.subarray(0, remaining);
      if (logged.length > 0) {
        if (streamLog.reserveBytes(logged.length)) {
          streamLog.chunks.push(Buffer.from(logged));
          streamLog.bytes += logged.length;
        } else {
          streamLog.truncated = true;
        }
      }
      if (logged.length < bytes.length) streamLog.truncated = true;
    }
    if (!usageBufferDisabled) {
      if (!reserveAuxiliaryResponseBytes(bytes.length)) {
        releaseAuxiliaryResponseBytes(sseBufferBytes);
        sseBuffer = EMPTY_BYTES;
        sseBufferBytes = 0;
        usageBufferDisabled = true;
      } else {
        sseBufferBytes += bytes.length;
        const { events, rest } = splitSseEvents(sseBuffer, bytes);
        sseBuffer = rest; // keep incomplete event (raw bytes)
        const retainedBytes = sseBuffer.length;
        releaseAuxiliaryResponseBytes(sseBufferBytes - retainedBytes);
        sseBufferBytes = retainedBytes;
        // Usage parsing is best-effort: a "partial event" that grows this large is
        // a giant content delta or a CRLF-only stream — nothing parseSSEUsage could
        // read either way. Drop it instead of buffering without bound.
        if (sseBuffer.length > 1_048_576) {
          releaseAuxiliaryResponseBytes(sseBufferBytes);
          sseBuffer = EMPTY_BYTES;
          sseBufferBytes = 0;
          usageBufferDisabled = true;
        }
        for (const event of events) {
          parseSSEUsage(event.toString('utf8'), account, accountManager, usageState);
        }
      }
    }
    return ok;
  };

  const waitForDrain = async () => {
    if (res.destroyed || res.writableEnded) return false;
    return new Promise(resolve => {
      let timer = null;
      const settle = (drained) => {
        res.removeListener('drain', onDrain);
        res.removeListener('close', onClose);
        if (timer !== null) clearTimeout(timer);
        if (!drained && !res.destroyed) res.destroy();
        resolve(drained);
      };
      const onDrain = () => settle(true);
      const onClose = () => settle(false);
      res.once('drain', onDrain);
      res.once('close', onClose);
      const remainingTotalMs = Math.max(1, streamDeadlineAt - Date.now());
      timer = setTimeout(
        () => settle(false),
        Math.min(streamIdleTimeoutMs, remainingTotalMs),
      );
      timer.unref?.();
    });
  };

  const writeSpill = async (bytes) => {
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await spillFile.write(
        bytes,
        offset,
        bytes.length - offset,
        null,
      );
      if (bytesWritten === 0) throw new Error('Unable to buffer upstream stream');
      offset += bytesWritten;
    }
  };

  const stageChunk = async (bytes, auxiliaryReservationBytes = 0) => {
    if (bufferedBytes + bytes.length > transactionMaxBytes) {
      outcome.limitExceeded = true;
      return false;
    }
    const reservationBytes = auxiliaryReservationBytes || bytes.length;
    if (!reserveResponseBytes(reservationBytes)) {
      outcome.limitExceeded = true;
      return false;
    }
    if (auxiliaryReservationBytes > 0) {
      framer.releaseForwarded(auxiliaryReservationBytes, false);
      releaseAuxiliaryResponseBytes(auxiliaryReservationBytes);
    }
    if (!spillFile && bufferedBytes + bytes.length > TRANSACTION_MEMORY_BYTES) {
      spillPath = join(tmpdir(), `teamclaude-stream-${process.pid}-${randomUUID()}.tmp`);
      spillFile = await open(spillPath, 'wx+', 0o600);
      try {
        await unlink(spillPath);
        spillUnlinked = true;
      } catch {}
      for (const frame of bufferedFrames) await writeSpill(frame);
      bufferedFrames.length = 0;
    }
    if (spillFile) await writeSpill(bytes);
    else bufferedFrames.push(bytes);
    bufferedBytes += bytes.length;
    return true;
  };

  const relayChunk = async (bytes) => {
    if (transactional) {
      return stageChunk(bytes, framer?.forwardedReservationBytes || 0);
    }
    if (!forwardChunk(bytes) && !await waitForDrain()) return false;
    return !res.destroyed;
  };

  const flushTransaction = async () => {
    if (spillFile) {
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let position = 0;
      while (position < bufferedBytes) {
        if (res.destroyed || res.writableEnded) return false;
        const { bytesRead } = await spillFile.read(
          chunk,
          0,
          Math.min(chunk.length, bufferedBytes - position),
          position,
        );
        if (bytesRead === 0) throw new Error('Unable to replay buffered upstream stream');
        position += bytesRead;
        if (!forwardChunk(chunk.subarray(0, bytesRead)) && !await waitForDrain()) return false;
      }
    } else {
      for (const bytes of bufferedFrames) {
        if (res.destroyed || res.writableEnded) return false;
        if (!forwardChunk(bytes) && !await waitForDrain()) return false;
      }
    }
    return !res.destroyed;
  };

  try {
    while (true) {
      let step;
      try {
        const remainingTotalMs = streamDeadlineAt - Date.now();
        const totalDeadlineIsSooner = remainingTotalMs <= streamIdleTimeoutMs;
        step = await raceTimeout(
          reader.read(),
          Math.max(1, Math.min(streamIdleTimeoutMs, remainingTotalMs)),
          totalDeadlineIsSooner
            ? `Upstream SSE total timeout after ${streamTotalTimeoutMs}ms`
            : `Upstream SSE idle timeout after ${streamIdleTimeoutMs}ms`,
        );
      } catch (err) {
        // Upstream died mid-stream.
        if (framer && !res.destroyed && !res.writableEnded) {
          const detail = err?.cause?.code || err?.code || err?.name || 'network error';
          if (transactional && !framer.sawTerminal) {
            // No semantic bytes from this attempt reached the client. Discard
            // every staged frame and let the caller apply the method-safety gate.
            outcome.preStreamFailure = `errored (${detail})`;
            return outcome;
          }
          if (!res.headersSent) {
            // Nothing was forwarded yet (headers still deferred): hand the
            // method-aware replay decision back to the caller.
            outcome.preStreamFailure = `errored (${detail})`;
            return outcome;
          }
          if (!framer.sawTerminal && !framer.passthrough) {
            // Events are already out, so another account cannot help THIS
            // response — but a clean retryable error event keeps the client's
            // automatic retry alive, where a destroyed socket fails the turn.
            endWithRetryableError(`errored mid-response (${detail})`);
            return outcome;
          }
          // Terminal already delivered — close out normally. Or framing
          // degraded to passthrough (oversized frame): an injection could land
          // mid-event and corrupt the parse, so end plainly like legacy.
          break;
        }
        if (framer) break; // client gone — nothing left to salvage
        throw err; // legacy mode: caller decides (destroys the client socket)
      }
      if (step.done) {
        endedNormally = true;
        break;
      }

      // Client disconnected — stop reading from upstream
      if (res.destroyed) break;

      const bytes = framer ? framer.push(step.value) : step.value;
      if (framer?.limitExceeded) {
        outcome.limitExceeded = true;
        break;
      }
      if (!framer) {
        if (encodedTerminalObserver) await encodedTerminalObserver.push(step.value);
        else terminalObserver?.push(step.value);
      }
      if (!bytes || bytes.length === 0) continue; // partial frame still buffering

      // Handle backpressure — also bail out if client disconnects,
      // because 'drain' will never fire on a destroyed socket. Both listeners
      // are removed once either fires, so a long stream with many backpressure
      // pauses doesn't accumulate dead 'close' listeners.
      const relayed = await relayChunk(bytes);
      if (!transactional) framer?.releaseForwarded(bytes.length);
      if (!relayed) break;
    }

    if (outcome.limitExceeded) return outcome;

    // Parse any remaining (partial / never-forwarded) text for usage tracking
    if (sseBuffer.length > 0) {
      const trailing = sseBuffer.toString('utf8');
      if (trailing.trim()) parseSSEUsage(trailing, account, accountManager, usageState);
    }

    if (framer && !res.destroyed && !res.writableEnded) {
      if (framer.sawTerminal) {
        // Complete stream — flush any trailing bytes after the terminal event
        // (comments / blank lines) for byte fidelity; finally ends normally.
        if (framer.pending.length) {
          const pending = framer.takePending();
          if (transactional) {
            if (!await stageChunk(pending, pending.length)) return outcome;
          } else {
            res.write(pending);
            framer.releaseForwarded(pending.length);
          }
        }
        if (transactional) await flushTransaction();
      } else if (transactional) {
        // Frames may have been staged, but none were exposed. Treat a clean
        // socket close without a terminal event exactly like a read error.
        outcome.preStreamFailure = 'ended without a terminal event';
        return outcome;
      } else if (!res.headersSent) {
        // Ended before a single whole frame: fully replayable by the caller.
        outcome.preStreamFailure = 'ended without data';
        return outcome;
      } else if (!framer.passthrough) {
        // The upstream ended without message_stop/error: a silently truncated
        // response. The partial frame (if any) was never forwarded, so the
        // injected error lands on a clean event boundary.
        endWithRetryableError('ended mid-response without a terminal event');
        return outcome;
      }
      // else: framing degraded to passthrough — the last relayed bytes may sit
      // mid-event, where an injected frame would corrupt the parse. End plainly.
    }
    await encodedTerminalObserver?.finish();
    outcome.completed = endedNormally && (!framer || framer.sawTerminal);
    outcome.responseCompleted = endedNormally
      && (terminalObserver?.sawResponseCompleted || encodedTerminalObserver?.sawResponseCompleted || false);
  } finally {
    outcome.terminalEvent = framer?.terminalEvent || terminalObserver?.terminalEvent
      || encodedTerminalObserver?.terminalEvent || null;
    // Cancel upstream reader to stop consuming data nobody needs
    reader.cancel().catch(() => {});
    if (spillFile) await spillFile.close().catch(() => {});
    if (spillPath && !spillUnlinked) await unlink(spillPath).catch(() => {});
    framer?.dispose();
    if (!framer) terminalObserver?.dispose();
    encodedTerminalObserver?.dispose();
    releaseAuxiliaryResponseBytes(sseBufferBytes);
    // Only end a response whose headers went out — a deferred-headers response
    // being handed back for replay (preStreamFailure) must stay untouched.
    if (res.headersSent && !res.writableEnded) res.end();
  }
  return outcome;
}

// Anthropic usage objects split the prompt into three input families:
// `input_tokens` EXCLUDES the prompt cache, whose tokens arrive separately as
// `cache_creation_input_tokens` / `cache_read_input_tokens`. Claude Code keeps
// nearly the whole 1M context in cache, so counting `input_tokens` alone made the
// dashboard totals accumulate ~235 tokens/request (qjc, 2026-07-20 measured) —
// the real volume lives in the cache fields. Fold all three.
export function sumInputTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  return (usage.input_tokens || 0)
    + (usage.cache_creation_input_tokens || 0)
    + (usage.cache_read_input_tokens || 0);
}

function parseSSEUsage(event, account, accountManager, usageState = {}) {
  const dataLine = event.split('\n').find(l => l.startsWith('data: '));
  if (!dataLine) return;

  try {
    const data = JSON.parse(dataLine.slice(6));
    if (data.type === 'message_start' && data.message?.usage) {
      const promptTokens = sumInputTokens(data.message.usage);
      accountManager.updateUsage(account, promptTokens, 0);
      usageState.onPromptTokens?.(promptTokens);
      // Input side now; message_delta carries the cumulative output total,
      // so message_start's provisional output count is not charged.
      usageState.model = data.message.model;
      usageState.outputTokens = 0;
      accountManager.recordApiSpend?.(account, { ...data.message.usage, output_tokens: 0 }, usageState.model);
    } else if (data.type === 'message_delta' && data.usage) {
      accountManager.updateUsage(account, 0, data.usage.output_tokens);
      // output_tokens is the cumulative total so far: charge only its increase,
      // or several deltas for one message would be billed several times.
      const total = data.usage.output_tokens;
      const previous = usageState.outputTokens || 0;
      if (Number.isFinite(total) && total > previous) {
        usageState.outputTokens = total;
        accountManager.recordApiSpend?.(account, { output_tokens: total - previous }, usageState.model);
      }
    } else if (data.type === 'response.completed' && data.response?.usage) {
      accountManager.updateUsage(
        account,
        sumInputTokens(data.response.usage),
        data.response.usage.output_tokens,
      );
    }
  } catch {
    // not valid JSON, skip
  }
}

/** Fold a non-streamed body's usage into the account; returns its prompt tokens (0 if none). */
function extractUsageFromBody(buffer, account, accountManager) {
  try {
    const json = JSON.parse(buffer.toString());
    if (json.usage) {
      const promptTokens = sumInputTokens(json.usage);
      accountManager.updateUsage(account, promptTokens, json.usage.output_tokens);
      accountManager.recordApiSpend?.(account, json.usage, json.model);
      return promptTokens;
    }
  } catch {
    // not JSON or no usage
  }
  return 0;
}

/**
 * Where an Anthropic inference response's prompt size goes: the request's
 * affinity key (large-conversation pin), together with the request body's
 * size. null when nothing should record it.
 */
function promptTokensSink(ctx, accountManager) {
  if (ctx.provider !== 'anthropic' || ctx.affinityKey == null
      || typeof accountManager.notePromptTokens !== 'function') return null;
  const key = ctx.affinityKey;
  return tokens => accountManager.notePromptTokens(key, tokens, ctx.bodyBytes);
}

// Seconds a client should wait before ANY account can serve again, derived from
// *why* each account is currently unusable — so an all-exhausted fleet tells the
// client the real (often hours-long) wait instead of a flat 60s it would just
// re-flood against every minute:
// An account is usable again only once BOTH its throttle AND every quota window
// it is currently past `threshold` on have cleared — so we take the LATEST (max)
// of them per account:
//   - an explicit throttle (a live exhaustion 429 → markRateLimited) is clamped
//     to <=5m, but the binding 5h/7d window that 429 came with may reset hours
//     later; the account stays `_isNearQuota` until then, so returning the
//     throttle alone made the client re-flood every 5 min while still exhausted;
//   - the quota reset is the unified 5h/7d reset the dashboard shows, NOT
//     `resetsAt` (a standard/API-key-only field the old code looked at, so a
//     utilization-exhausted Max fleet always fell through to the 60s default).
// A window UNDER threshold is not binding, so its (always-future) reset is
// ignored — and an account with NO binding constraint at all (quota-healthy,
// merely concurrency-capped or overflow-queued) contributes a short 60s
// candidate instead: its slot frees in seconds, so one healthy account caps the
// whole fleet's wait at the short fallback even when every other account is
// hours from reset. Disabled/auth-error accounts never return on a timer, so
// they're skipped. Falls back to 60s when nothing contributes anything.
function modelQuarantineRetryAfter(accounts, model) {
  if (typeof model !== 'string' || !model) return null;
  const now = Date.now();
  let soonest = Infinity;
  let eligible = 0;
  for (const account of accounts) {
    if (account.enabled === false || account.status === 'error') continue;
    eligible += 1;
    const until = account.unsupportedModels instanceof Map
      ? account.unsupportedModels.get(model)
      : null;
    if (!Number.isFinite(until) || until <= now) return null;
    soonest = Math.min(soonest, until);
  }
  if (eligible === 0 || soonest === Infinity) return null;
  return Math.max(1, Math.ceil((soonest - now) / 1000));
}

function computeRetryAfter(accounts, threshold = 0.98, model = null) {
  return fleetRecovery(accounts, threshold, model).retryAfter;
}

// Soonest the fleet has anything to serve: `retryAfter` (whole seconds, for
// headers/messages), `soonestMs` (the raw wait), and `soonestName` — the
// account whose KNOWN reset/throttle sets that wait, or null when the minimum
// is the 60s quota-healthy fallback (or the fleet is empty), i.e. when the
// wait is a guess rather than a reset the proxy can compare a budget against.
function fleetRecovery(accounts, threshold = 0.98, model = null) {
  const now = Date.now();
  const modelLabel = modelQuotaLabel(model);
  let soonest = Infinity;
  let soonestName = null;
  // `known` marks a minimum set by an actual reset/throttle timestamp (vs the
  // 60s quota-healthy guess). Tracked separately from the name because the
  // public status snapshot redacts account names (includeIdentity=false) — the
  // fail-fast decision must not silently disappear with the name.
  let soonestKnown = false;
  const consider = (ms, name = null, known = false) => {
    if (ms > 0 && ms < soonest) { soonest = ms; soonestName = name ?? null; soonestKnown = known; }
  };
  for (const acct of accounts) {
    if (acct.enabled === false || acct.status === 'error') continue;
    // freeAt = max(throttle, every over-threshold quota reset). The account is
    // blocked until the LAST of these clears; taking the min across accounts
    // then gives the soonest the fleet has anything to serve.
    let freeAt = 0;
    if (acct.rateLimitedUntil) freeAt = Math.max(freeAt, new Date(acct.rateLimitedUntil).getTime());
    const q = acct.quota || {};
    if (q.unified5h != null && q.unified5h >= threshold && q.unified5hReset)
      freeAt = Math.max(freeAt, q.unified5hReset);
    if (q.unified7d != null && q.unified7d >= threshold && q.unified7dReset)
      freeAt = Math.max(freeAt, q.unified7dReset);
    const modelWindow = modelLabel ? q.modelWeekly?.[modelLabel] : null;
    if (modelWindow?.utilization != null && modelWindow.utilization >= threshold
        && modelWindow.reset)
      freeAt = Math.max(freeAt, modelWindow.reset);
    // Standard windows reset independently — use each window's OWN reset
    // (falling back to the collapsed resetsAt for snapshots predating the
    // split fields), so when both are binding the LATER one wins instead of
    // resetsAt's preference for the sooner token reset.
    const tokensReset = q.tokensReset || q.resetsAt;
    if (q.tokensLimit != null && q.tokensRemaining != null && tokensReset
        && 1 - q.tokensRemaining / q.tokensLimit >= threshold)
      freeAt = Math.max(freeAt, new Date(tokensReset).getTime());
    const requestsReset = q.requestsReset || q.resetsAt;
    if (q.requestsLimit != null && q.requestsRemaining != null && requestsReset
        && 1 - q.requestsRemaining / q.requestsLimit >= threshold)
      freeAt = Math.max(freeAt, new Date(requestsReset).getTime());
    // Credit path (codex): an account whose included quota is spent but that
    // can serve on its credit balance is back as soon as its throttle and any
    // credit-refusal hold lapse — not at the (days-away) included reset. The
    // status snapshot carries `creditRecoverable` (credits on, usable balance,
    // reserve not exceeded) and `creditRefusedUntil`; take the earlier path.
    if (freeAt > 0 && acct.creditRecoverable === true) {
      let creditFreeAt = now;
      if (acct.rateLimitedUntil) creditFreeAt = Math.max(creditFreeAt, new Date(acct.rateLimitedUntil).getTime());
      if (acct.creditRefusedUntil) creditFreeAt = Math.max(creditFreeAt, new Date(acct.creditRefusedUntil).getTime());
      freeAt = Math.min(freeAt, Math.max(creditFreeAt, now + 1000));
    }
    if (freeAt > 0) consider(freeAt - now, acct.name, true);
    else consider(60_000); // quota-healthy (merely capped/queued): a slot frees in seconds — cap the fleet wait at the short fallback
  }
  return {
    retryAfter: soonest === Infinity ? 60 : Math.max(1, Math.ceil(soonest / 1000)),
    soonestMs: soonest === Infinity ? null : soonest,
    soonestName,
    soonestKnown,
  };
}

// Plan spellings the Codex CLI deserializes into a known plan (upstream
// codex-rs/protocol/src/auth.rs `PlanType::from_str`, verified 2026-09-04). A
// value outside this set is omitted from the usage-limit body rather than
// risking an unparseable plan_type that would drop the CLI back to its opaque
// "exceeded retry limit" path.
const CODEX_KNOWN_PLAN_TYPES = new Set([
  'free', 'go', 'plus', 'pro', 'prolite', 'team',
  'self_serve_business_prolite', 'self_serve_business_usage_based',
  'business', 'ent26', 'enterprise_cbp_automation', 'enterprise_cbp_usage_based',
  'enterprise', 'hc', 'education', 'edu', 'edu_plus', 'edu_pro',
]);

// Plan to report for a fleet-wide codex exhaustion: the soonest-recovering
// account's plan (that is the account whose reset the message quotes), else
// the most common plan across the eligible pool. Null when unknown — the body
// then omits plan_type instead of guessing.
function codexPoolPlanType(accounts, soonestName = null) {
  const eligible = accounts.filter(a => a.enabled !== false && a.status !== 'error'
    && typeof a.planType === 'string' && CODEX_KNOWN_PLAN_TYPES.has(a.planType));
  const soonest = soonestName == null ? null : eligible.find(a => a.name === soonestName);
  if (soonest) return soonest.planType;
  const counts = new Map();
  for (const a of eligible) counts.set(a.planType, (counts.get(a.planType) || 0) + 1);
  let best = null;
  for (const [plan, n] of counts) {
    if (best == null || n > best.n) best = { plan, n };
  }
  return best?.plan ?? null;
}
