// agy subprocess wrapper. One function, one process, structured result.
//
// Calibration facts this encodes (docs/calibration/):
//   - agy 1.1.1 returns non-zero exit code + stderr on server-side failure
//   - prompt goes on stdin; AGENTS.md/GEMINI.md in cwd auto-load
//   - model names are the exact `agy models` strings

import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, chmodSync, existsSync, readFileSync, writeFileSync, rmdirSync, unlinkSync, realpathSync, openSync, writeSync, closeSync, constants, rmSync, mkdtempSync, lstatSync, statSync, symlinkSync, readdirSync, copyFileSync, cpSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { basename, dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { resolveAgyBinary } from './plugin-paths.mjs';
import { forceRemoveTree, isGitDirEntryName } from './worktrees.mjs';
import { verifyWindowsSandboxAttestation, verifyWindowsSandboxActive, checkKernelContainment, isTestExecution } from './doctor.mjs';
import { isProcessAlive, getProcessStartTime } from './pools.mjs';
import {
  MODELS,
  ALL_MODELS,
  MODEL_ALIASES,
  RETIRED_35_MAP,
  resolveModelSlug,
  poolOf,
  familyOf,
  upstreamPoolOf,
  resolveDynamicEffort,
} from './models.mjs';
import { safeExtractJson } from './json.mjs';
import { buildRoleSettingsProfile } from './role-settings.mjs';
import {
  validateJsonSchema,
  QUOTA_RESPONSE_SCHEMA,
  STREAM_EVENT_SCHEMA,
  PROSECUTION_VERDICT_SCHEMA,
  COLDSTART_VERDICT_SCHEMA,
  COLDSTART_FINDINGS_SCHEMA,
  COLDSTART_SCHEMA,
  PARALLAX_VERDICT_SCHEMA,
  BRAIN_PLAN_SCHEMA,
  REVIEW_FINDINGS_SCHEMA,
} from './schemas.mjs';

export {
  safeExtractJson,
  buildRoleSettingsProfile,
  resolveDynamicEffort,
  validateJsonSchema,
  QUOTA_RESPONSE_SCHEMA,
  STREAM_EVENT_SCHEMA,
  PROSECUTION_VERDICT_SCHEMA,
  COLDSTART_VERDICT_SCHEMA,
  COLDSTART_FINDINGS_SCHEMA,
  COLDSTART_SCHEMA,
  PARALLAX_VERDICT_SCHEMA,
  BRAIN_PLAN_SCHEMA,
  REVIEW_FINDINGS_SCHEMA,
};

/**
 * Returns true only while a Node ChildProcess handle has neither exited nor been
 * terminated by a signal (i.e. `waitpid()` has not yet reaped it, so the OS
 * kernel cannot have recycled its PID to an unrelated process).
 */
export function isChildUnreaped(child) {
  return Boolean(child && child.exitCode === null && child.signalCode === null);
}

function toTokenInt(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.round(val) : null;
}

/**
 * Normalize token telemetry across Antigravity `stream-json` / JSON envelopes
 * (`input_tokens`, `cached_tokens`, `output_tokens`) and Anthropic-style `usage`
 * envelopes (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`).
 */
export function extractNormalizedTokenTelemetry(sourceObj) {
  const raw =
    sourceObj?.telemetry && typeof sourceObj.telemetry === 'object'
      ? sourceObj.telemetry
      : sourceObj?.usage && typeof sourceObj.usage === 'object'
      ? sourceObj.usage
      : null;
  if (!raw) return null;

  const hasAnthropicCache =
    raw.cache_read_input_tokens !== undefined ||
    raw.cache_creation_input_tokens !== undefined;
  const rawIn = toTokenInt(raw.input_tokens ?? raw.prompt_tokens);
  const rawCached = toTokenInt(
    hasAnthropicCache
      ? raw.cache_read_input_tokens
      : raw.cached_tokens ?? raw.cached_content_token_count
  );
  const rawCacheCreate = toTokenInt(raw.cache_creation_input_tokens);
  const rawOut = toTokenInt(raw.output_tokens ?? raw.completion_tokens);

  if (rawIn === null && rawCached === null && rawOut === null && rawCacheCreate === null) {
    return null;
  }

  const cachedTokens = rawCached ?? 0;
  const outputTokens = rawOut ?? 0;
  let uncachedInputTokens;
  let inputTokens;

  if (hasAnthropicCache) {
    uncachedInputTokens = (rawIn ?? 0) + (rawCacheCreate ?? 0);
    inputTokens = uncachedInputTokens + cachedTokens;
  } else {
    const totalOrUncached = rawIn ?? 0;
    uncachedInputTokens =
      totalOrUncached >= cachedTokens ? totalOrUncached - cachedTokens : totalOrUncached;
    inputTokens = Math.max(totalOrUncached, uncachedInputTokens + cachedTokens);
  }

  return {
    uncachedInputTokens,
    cachedTokens,
    outputTokens,
    inputTokens,
  };
}

/** Kill a child process and its entire descendant tree. */
export function killDaemonProcessTree(child, sig = 'SIGKILL') {
  if (!isChildUnreaped(child)) return;
  const pid = child.pid;
  if (pid) {
    if (process.platform === 'win32') {
      try {
        execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {}
    } else {
      try {
        process.kill(-pid, sig);
      } catch {}
      try {
        const out = execFileSync('pgrep', ['-P', String(pid)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        for (const token of out.split(/\s+/).filter(Boolean)) {
          const subPid = Number(token);
          if (subPid > 0) {
            try {
              process.kill(subPid, sig);
            } catch {}
          }
        }
      } catch {}
    }
  }
  try {
    child.kill(sig);
  } catch {}
}

export const MAX_STREAM_LINE_BYTES = 1024 * 1024; // 1 MB
export const MAX_STREAM_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_CONSECUTIVE_GARBAGE_BYTES = 5 * 1024 * 1024; // 5 MB
// Prompts larger than 24 KiB switch from `--print <prompt>` on argv to
// `--input-format text` over stdin so large diffs/specs never exceed Windows
// CreateProcess (32 KiB) or Linux MAX_ARG_STRLEN (128 KiB -> E2BIG).
export const MAX_ARGV_PROMPT_BYTES = 24 * 1024;

export const ENV_ALLOWLIST = [
  'PATH',
  'USER',
  'HOME',
  'LANG',
  'TERM',
  'NODE_ENV',
  'TMPDIR',
  'GIT_CEILING_DIRECTORIES',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_GLOBAL',
];

export const WIN32_ENV_ALLOWLIST = [
  'PATHEXT',
  'COMSPEC',
  'SYSTEMROOT',
  'WINDIR',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
];

export const SENSITIVE_KEY_PATTERN = /KEY|TOKEN|SECRET|PASSWORD|AUTH|CREDENTIAL|PRIVATE|CERT/i;

export const FORBIDDEN_SECRETS = [
  'ADLC_ADMIN_KEY',
  'ADLC_MANIFEST_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'GEMINI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
];

export const DANGEROUS_RUNTIME_ENV_VARS = [
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PERL5OPT',
  'PYTHONPATH',
  'RUBYOPT',
  'GIT_SSH_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'LESSOPEN',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
];

export function isAllowedEnvVar(key, env = process.env, platform = process.platform) {
  if (typeof key !== 'string') return false;
  const isWin = platform === 'win32';
  const lookupKey = isWin ? key.toUpperCase() : key;
  if (FORBIDDEN_SECRETS.includes(lookupKey) || SENSITIVE_KEY_PATTERN.test(key)) return false;
  if (DANGEROUS_RUNTIME_ENV_VARS.includes(lookupKey)) return false;
  if (lookupKey.toUpperCase() === 'AGB_HOLDOUT_DIR') return false;
  if (lookupKey.startsWith('FAKE_')) {
    return isTestExecution(env);
  }
  return (
    ENV_ALLOWLIST.includes(lookupKey) ||
    (isWin && WIN32_ENV_ALLOWLIST.includes(lookupKey)) ||
    lookupKey.startsWith('AGB_') ||
    lookupKey.startsWith('ADLC_') ||
    lookupKey === 'ANTIGRAVITY_CONVERSATION_ID'
  );
}

export function resolveUserHome({
  env = process.env,
  bundled = typeof __AGB_BUNDLED__ !== 'undefined' && Boolean(__AGB_BUNDLED__),
} = {}) {
  return (bundled ? null : env?.AGB_HOME_DIR) || homedir();
}

export function verifySandboxBypassAttestation(repoPath, platform = process.platform, { consumeNonce = true, env = process.env } = {}) {
  if (platform !== 'win32') {
    return { valid: false, reason: `Sandbox bypass attestation is only supported on Windows (platform is ${platform})` };
  }
  const effectiveEnv = env ? { ...process.env, ...env } : process.env;
  return verifyWindowsSandboxAttestation({ repo: repoPath, platform, consumeNonce, env: effectiveEnv });
}

/**
 * Detect whether the current Linux host is running inside a container runtime
 * (Docker, Podman, Kubernetes, or explicit `container` env marker).
 */
export function isLinuxContainerEnvironment(env = process.env, { probeFs = true, existsFn = existsSync } = {}) {
  if (env?.KUBERNETES_SERVICE_HOST || env?.container) return true;
  if (probeFs && (existsFn('/.dockerenv') || existsFn('/run/.containerenv'))) return true;
  return false;
}

/**
 * Verify an explicitly opted-in, HMAC-SHA256 `ADLC_ADMIN_KEY`-signed Linux
 * container `sandboxBypassAttestation` for restricted Docker/Kubernetes CI
 * runners where unprivileged `userns` (`bwrap`) is disabled.
 *
 * Strictly requires `AGB_LINUX_CONTAINER_ATTESTATION === '1'` and a valid
 * non-expired signature bound to `platform: 'linux'` and the canonical repo path.
 */
export function verifyLinuxContainerAttestation(repoPath, { env = process.env, probeFs = true } = {}) {
  if (env?.AGB_LINUX_CONTAINER_ATTESTATION !== '1') {
    return { valid: false, reason: 'AGB_LINUX_CONTAINER_ATTESTATION=1 is required for Linux container attestation' };
  }
  if (!isLinuxContainerEnvironment(env, { probeFs })) {
    return { valid: false, reason: 'Linux container attestation refused outside a container runtime' };
  }
  const adminKey = typeof env?.ADLC_ADMIN_KEY === 'string' ? env.ADLC_ADMIN_KEY.trim() : '';
  if (!adminKey) {
    return { valid: false, reason: 'ADLC_ADMIN_KEY is required to verify Linux container attestation' };
  }
  if (!repoPath || typeof repoPath !== 'string') {
    return { valid: false, reason: 'missing repository path' };
  }
  const cfgPath = join(repoPath, '.adlc', 'config.json');
  let st;
  try {
    st = lstatSync(cfgPath);
  } catch {
    return { valid: false, reason: 'missing .adlc/config.json' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { valid: false, reason: 'refusing symlinked or non-file .adlc/config.json' };
  }
  let config;
  try {
    config = JSON.parse(readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    return { valid: false, reason: `failed to parse .adlc/config.json: ${err.message}` };
  }
  const att = config?.sandboxBypassAttestation;
  if (!att || typeof att !== 'object' || Array.isArray(att)) {
    return { valid: false, reason: 'missing sandboxBypassAttestation in .adlc/config.json' };
  }
  const required = ['repositoryPath', 'acknowledgedPlatform', 'authorizedBy', 'timestamp', 'expiresAt', 'nonce', 'signature'];
  for (const field of required) {
    if (typeof att[field] !== 'string' || !att[field].trim()) {
      return { valid: false, reason: `missing required field in attestation: ${field}` };
    }
  }
  if (att.acknowledgedPlatform !== 'linux') {
    return { valid: false, reason: `platform mismatch: expected 'linux', got '${att.acknowledgedPlatform}'` };
  }
  const ts = Date.parse(att.timestamp);
  const exp = Date.parse(att.expiresAt);
  if (Number.isNaN(ts) || Number.isNaN(exp)) {
    return { valid: false, reason: 'invalid timestamp or expiresAt date format' };
  }
  if (exp <= Date.now()) {
    return { valid: false, reason: 'attestation expired' };
  }
  let canonRepo;
  let canonAttRepo;
  try {
    canonRepo = realpathSync(repoPath);
    canonAttRepo = realpathSync(att.repositoryPath);
  } catch {
    return { valid: false, reason: 'failed to resolve canonical repository path' };
  }
  if (canonRepo !== canonAttRepo) {
    return { valid: false, reason: `cross_repository_attestation_rejected: ${att.repositoryPath} !== ${canonRepo}` };
  }
  const canonical = [
    att.repositoryPath,
    att.acknowledgedPlatform,
    att.authorizedBy,
    att.timestamp,
    att.expiresAt,
    att.nonce,
  ].join('|');
  const expectedSig = crypto.createHmac('sha256', adminKey).update(canonical).digest('hex');
  const sigBuf = Buffer.from(att.signature, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'invalid attestation signature' };
  }
  return { valid: true, platform: 'linux', authorizedBy: att.authorizedBy, mechanism: 'linux_container_attestation' };
}

export { checkKernelContainment, isTestExecution };

export {
  MODELS,
  ALL_MODELS,
  MODEL_ALIASES,
  RETIRED_35_MAP,
  resolveModelSlug,
};

// agy's print-timeout marker is its entire output on failure. Matching it as
// a bare substring would false-trip when a model legitimately quotes the
// phrase, so require it to be the sole trailing line of short output.
export function isAgyTimeout(out) {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines.at(-1) ?? '';
  return /^Error: (?:timed out waiting for response|MCP (?:tool call|server connection|connection) timed out|timed out waiting for MCP response)\.?$/i.test(last) && out.length < 300;
}

export {
  poolOf,
  familyOf,
  upstreamPoolOf,
};

export const FAILURE_FINISHED_REASONS = new Set(['error', 'failed', 'aborted', 'cancelled', 'canceled', 'max_tokens', 'length', 'safety', 'recitation']);

export const ALL_AGY_ERROR_KINDS = Object.freeze([
  'containment_unavailable',
  'stream_overflow',
  'stream_corruption',
  'timeout',
  'spawn',
  'signal',
  'interrupted',
  'model_unavailable',
  'conversation_not_found',
  'envelope_error',
  'server',
  'server_shutdown_error',
  'cli',
  'missing_terminal_result',
  'missing_structured_output',
  'schema_violation',
  'empty',
  'unclassified',
]);

const AGY_ERROR_LINE_RE = /^AGY_ERROR:\s*(\{[^\r\n]*\})$/;
const MODEL_UNAVAILABLE_MSG_RE = /^unknown model\b|model\s+['"]?[a-z0-9._-]+['"]?\s+not (?:found|available)|\b[a-z0-9._-]+\s+(?:isn't|is\s+not)\s+available\s+for\s+remote\s+conversations\b/i;
const CONVERSATION_NOT_FOUND_MSG_RE = /(?:^|\berror:\s*)conversation\s+['"]?[a-z0-9._-]+['"]?\s+not found\b/i;
const RATE_LIMIT_MSG_RE = /\b429\b|RESOURCE_EXHAUSTED|rate[ _-]?limit(?:ed)?|quota[ _-]exceeded|\busage limit reached\b|prepaid AI credits are empty/i;

/**
 * Pure 14-row classifier mapping the observable facts of one agy print-mode
 * run to `{ ok, kind, rateLimited, error }`. Rows are evaluated in order.
 */
export function classifyAgyOutcome({
  outputFormat,
  killReason = null,
  spawnError = null,
  code,
  signal = null,
  terminalResult = null,
  envelope = null,
  jsonValid = true,
  schemaErrorKind = null,
  schemaErrorMsg = null,
  finishedReason,
  out = '',
  err = '',
  lastErrLine,
  legacyPre150 = false,
  requestedModel = null,
  requestedConversation = null,
  executedTurns = false,
} = {}) {
  const errLines = typeof code === 'number' && code !== 0
    ? (lastErrLine !== undefined
      ? [String(lastErrLine).trim()].filter(Boolean)
      : String(err ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-16).reverse())
    : [];
  let lastAgyErr = null;
  for (const line of errLines) {
    if (line.length > 4096) continue;
    const m = AGY_ERROR_LINE_RE.exec(line);
    if (!m) continue;
    try {
      const parsed = JSON.parse(m[1]);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        lastAgyErr = parsed;
        break;
      }
    } catch {}
  }
  const effFinishedReason = finishedReason ?? terminalResult?.finished_reason ?? envelope?.finished_reason;
  const isPrintTimeout =
    effFinishedReason === 'print_timeout' ||
    (!terminalResult && !envelope && code === 3 && errLines.some((l) => /^\[agy\] print timeout after \d+/.test(l))) ||
    (outputFormat === 'text' && legacyPre150 && isAgyTimeout(String(out ?? '')));

  const modelMsg = lastAgyErr?.message ?? terminalResult?.error ?? envelope?.error;
  const structuredNotFound =
    (lastAgyErr?.code === 404 || lastAgyErr?.httpStatus === 404 || lastAgyErr?.status === 'NOT_FOUND') &&
    (typeof lastAgyErr?.message !== 'string' ||
      !lastAgyErr.message.trim() ||
      (MODEL_UNAVAILABLE_MSG_RE.test(lastAgyErr.message) && !/\.json\b/i.test(lastAgyErr.message)));
  const unstructuredModelMissing =
    typeof modelMsg === 'string' &&
    MODEL_UNAVAILABLE_MSG_RE.test(modelMsg) &&
    !/\.json\b/i.test(modelMsg) &&
    (!requestedModel || modelMsg.toLowerCase().includes(String(requestedModel).toLowerCase()));
  const isModelUnavailable = structuredNotFound || unstructuredModelMissing;
  const normReqConv = typeof requestedConversation === 'string' ? requestedConversation.trim().toLowerCase() : '';
  const noTurnsRan = !executedTurns && (terminalResult?.num_turns ?? 0) === 0 && (envelope?.num_turns ?? 0) === 0;
  const isConversationNotFound =
    normReqConv.length > 0 &&
    noTurnsRan &&
    [
      lastAgyErr?.message,
      terminalResult?.error,
      envelope?.error,
      ...(typeof code === 'number' && code !== 0 ? errLines : []),
    ].some(
      (s) =>
        typeof s === 'string' &&
        CONVERSATION_NOT_FOUND_MSG_RE.test(s) &&
        s.toLowerCase().includes(normReqConv)
    );

  const detectRateLimit = () => {
    if (lastAgyErr && (lastAgyErr.code !== undefined || lastAgyErr.httpStatus !== undefined || lastAgyErr.status !== undefined)) {
      return (
        lastAgyErr.code === 429 ||
        lastAgyErr.httpStatus === 429 ||
        lastAgyErr.status === 'RESOURCE_EXHAUSTED' ||
        lastAgyErr.status === 'NON_RETRYABLE_QUOTA_EXCEEDED'
      );
    }
    const text = terminalResult?.error ?? envelope?.error ?? (code !== 0 ? errLines.join('\n') : '');
    return RATE_LIMIT_MSG_RE.test(String(text ?? ''));
  };

  if (killReason != null) {
    return { ok: false, kind: killReason.kind, rateLimited: false, error: killReason.error };
  } else if (spawnError != null || (code === null && signal === null)) {
    return { ok: false, kind: 'spawn', rateLimited: false, error: spawnError ? `spawn: ${spawnError.message}` : 'spawn: failed to start' };
  } else if (code === null) {
    return { ok: false, kind: 'signal', rateLimited: false, error: `killed by signal ${signal}` };
  } else if (isPrintTimeout) {
    return { ok: false, kind: 'timeout', rateLimited: false, error: 'print-timeout' };
  } else if (effFinishedReason === 'interrupted') {
    return { ok: false, kind: 'interrupted', rateLimited: false, error: 'interrupted' };
  } else if (
    FAILURE_FINISHED_REASONS.has(String(effFinishedReason ?? '').toLowerCase()) ||
    (outputFormat === 'stream-json' && terminalResult != null &&
      (terminalResult.status !== 'SUCCESS' ||
        (terminalResult.exit_code !== 0 && terminalResult.exit_code !== undefined && terminalResult.exit_code !== null))) ||
    (outputFormat === 'json' && envelope != null && ['error', 'failed'].includes(String(envelope.status ?? '').toLowerCase()))
  ) {
    return {
      ok: false,
      kind: isModelUnavailable
        ? 'model_unavailable'
        : isConversationNotFound
          ? 'conversation_not_found'
          : (outputFormat === 'json' ? 'envelope_error' : 'server'),
      rateLimited: detectRateLimit(),
      error: outputFormat === 'json' && envelope != null
        ? `agy returned error status in JSON envelope: ${envelope.status}${envelope.error || envelope.response ? ` (${envelope.error || envelope.response})` : ''}`
        : (terminalResult
          ? (terminalResult.error
              ? `terminal result status ${terminalResult.status}: ${terminalResult.error}`
              : `terminal result status ${terminalResult.status}: exit_code ${terminalResult.exit_code}`)
          : `finished_reason ${effFinishedReason}`),
    };
  } else if (outputFormat === 'stream-json' && terminalResult != null && code !== 0) {
    return { ok: false, kind: 'server_shutdown_error', rateLimited: false, error: `process exited with code ${code} despite terminal result SUCCESS` };
  } else if (outputFormat === 'stream-json' && terminalResult == null && code !== 0) {
    return {
      ok: false,
      kind: isConversationNotFound
        ? 'conversation_not_found'
        : (lastAgyErr ? (isModelUnavailable ? 'model_unavailable' : 'server') : 'cli'),
      rateLimited: detectRateLimit(),
      error: `exit ${code}: ${(err || out).slice(-300)}`,
    };
  } else if (outputFormat === 'stream-json' && terminalResult == null) {
    return { ok: false, kind: 'missing_terminal_result', rateLimited: false, error: 'process exited with 0 without emitting terminal result' };
  } else if (outputFormat !== 'stream-json' && code !== 0) {
    return {
      ok: false,
      kind: isModelUnavailable ? 'model_unavailable' : isConversationNotFound ? 'conversation_not_found' : 'server',
      rateLimited: detectRateLimit(),
      error: `exit ${code}: ${(err || out).slice(-300)}`,
    };
  } else if (outputFormat === 'json' && (!jsonValid || schemaErrorKind != null)) {
    return { ok: false, kind: schemaErrorKind ?? 'schema_violation', rateLimited: false, error: schemaErrorMsg ?? 'Invalid JSON structured output' };
  } else if (outputFormat === 'text' && String(out ?? '').trim().length === 0) {
    return { ok: false, kind: 'empty', rateLimited: false, error: 'exit 0: empty output' };
  } else if (outputFormat === 'stream-json' || outputFormat === 'json' || outputFormat === 'text') {
    return { ok: true, kind: null, rateLimited: false, error: null };
  }
  return { ok: false, kind: 'unclassified', rateLimited: false, error: `unclassified agy outcome for outputFormat=${String(outputFormat)}` };
}

export function parseTimeoutMs(timeout) {
  if (typeof timeout === 'number') return timeout;
  if (!timeout || typeof timeout !== 'string') return 10 * 60 * 1000;
  const match = timeout.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h)?$/i);
  if (!match) return 10 * 60 * 1000;
  const val = parseFloat(match[1]);
  const unit = (match[2] || 'm').toLowerCase();
  if (unit === 's') return val * 1000;
  if (unit === 'm') return val * 60 * 1000;
  if (unit === 'h') return val * 60 * 60 * 1000;
  return 10 * 60 * 1000;
}

/**
 * Run one agy print-mode completion.
 * opts: { model, prompt, cwd, sandbox, timeout ('10m'), logFile, bin, env }
 * `env` is merged ONTO process.env for this spawn only — never mutate
 * process.env itself, which would leak across tickets building concurrently
 * in the same booster process (e.g. ADLC_P4_ENFORCEMENT/ADLC_TICKET must be
 * scoped to one ticket's worktree, not every in-flight build).
 * `worker` marks the spawned session as an agb worker (spec D14): `{ ticket }`
 * sets AGB_WORKER_TICKET, `{ mode: 'readonly' }` sets AGB_WORKER_MODE. Exactly
 * one of the two reaches the child; inherited values are removed. Omitted or
 * malformed => readonly (fail closed).
 * Returns { ok, output, ms, error } — never throws on agent failure;
 * throws only on programmer error (missing model/prompt).
 */
const WRITABLE_GEMINI_RUNTIME_DIRS = new Set(['antigravity-cli', 'antigravity', 'config', 'jetski', 'tmp', 'logs', 'locks']);
const WRITABLE_ANTIGRAVITY_CLI_ENTRIES = new Set([
  'bin', 'brain', 'conversations', 'crashes', 'log', 'logs', 'plugin_data', 'presence',
  'scratch', 'cache', 'cli.log', 'conversation_summaries.db', 'history.jsonl',
  'jetbox_summaries_proto.pb', 'jetski_state.pbtxt', 'last_check.timestamp', 'settings.json.bak',
]);

function unlinkIfSymlink(p) {
  try {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      rmSync(p, { force: true });
    }
  } catch {}
}

function stripJsonc(raw) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  let out = '';
  let inString = false;
  let escape = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i++;
      i--;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function stageGeminiEntry(entry, srcPath, dstPath, platform) {
  if (isGitDirEntryName(basename(dstPath)) || isGitDirEntryName(basename(srcPath))) return;
  if (lstatSync(dstPath, { throwIfNoEntry: false })) return;
  if (platform !== 'win32') {
    try { symlinkSync(srcPath, dstPath); } catch {}
    return;
  }
  let effectiveEntry = entry;
  if (entry?.isSymbolicLink?.()) {
    try { effectiveEntry = statSync(srcPath); } catch { return; }
  }
  if (effectiveEntry?.isFile?.()) {
    try { copyFileSync(srcPath, dstPath); } catch {}
  } else if (effectiveEntry?.isDirectory?.()) {
    try {
      cpSync(srcPath, dstPath, {
        recursive: true,
        force: false,
        errorOnExist: false,
        filter: (src) => !isGitDirEntryName(basename(src)),
      });
    } catch {}
  }
}

/**
 * Stage a hooks-only projection of `antigravity-booster` inside an isolated
 * `.agb_home/.gemini/config/plugins/antigravity-booster/` directory.
 * Retains ONLY `plugin.json`, `hooks.json`, `bin/` (symlink on POSIX so
 * `bin/node-launcher.sh` and `hooks/policy/evaluate.mjs` continue deriving host
 * `USER_HOME`, copy on `win32`), and `dist/hooks/` under a real `dist/` dir so
 * `dist/mcp-server.mjs`, `dist/agb.mjs`, `mcp_config.json`, `mcp.json`,
 * `rules/`, `skills/`, `commands/`, and `agents/` are strictly excluded.
 */
export function stageHooksOnlyBoosterPlugin(srcPluginDir, dstPluginDir, platform = process.platform) {
  if (!srcPluginDir || !existsSync(srcPluginDir)) return false;
  try {
    forceRemoveTree(dstPluginDir);
    mkdirSync(dstPluginDir, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }

  for (const name of ['plugin.json', 'hooks.json', 'bin']) {
    const src = join(srcPluginDir, name);
    if (!existsSync(src)) continue;
    try {
      const st = lstatSync(src);
      stageGeminiEntry(st, src, join(dstPluginDir, name), platform);
      if (!lstatSync(join(dstPluginDir, name), { throwIfNoEntry: false })) {
        return false;
      }
    } catch {
      return false;
    }
  }

  const srcDistHooks = join(srcPluginDir, 'dist', 'hooks');
  if (existsSync(srcDistHooks)) {
    try {
      const dstDist = join(dstPluginDir, 'dist');
      mkdirSync(dstDist, { recursive: true, mode: 0o700 });
      const st = lstatSync(srcDistHooks);
      stageGeminiEntry(st, srcDistHooks, join(dstDist, 'hooks'), platform);
    } catch {}
  }

  for (const hookFile of ['session-start.mjs', 'lifecycle.mjs']) {
    const srcHook = join(srcPluginDir, 'hooks', hookFile);
    if (existsSync(srcHook)) {
      try {
        const dstHooks = join(dstPluginDir, 'hooks');
        mkdirSync(dstHooks, { recursive: true, mode: 0o700 });
        const st = lstatSync(srcHook);
        stageGeminiEntry(st, srcHook, join(dstHooks, hookFile), platform);
      } catch {}
    }
  }
  return true;
}

/**
 * Write an isolated `mcp_config.json` to both `<targetGemini>/mcp_config.json`
 * and `<targetConfig>/mcp_config.json`, first unlinking any pre-existing
 * symlinks so reused worktrees can never clobber host `~/.gemini/`.
 * Defaults to `{"mcpServers":{}}\n`. Extracts ONLY `mcpServers.codegraph` from
 * host config when BOTH `allowCodegraph === true` AND `<repoRoot>/.codegraph` exists.
 */
export function stageFilteredMcpConfig(
  userHome,
  targetGemini,
  targetConfig,
  { allowCodegraph = false, repoRoot = null } = {}
) {
  const dstGeminiMcp = join(targetGemini, 'mcp_config.json');
  const dstConfigMcp = join(targetConfig, 'mcp_config.json');
  unlinkIfSymlink(dstGeminiMcp);
  unlinkIfSymlink(dstConfigMcp);

  let payload = '{"mcpServers":{}}\n';
  if (allowCodegraph === true && repoRoot && existsSync(join(repoRoot, '.codegraph'))) {
    const candidates = [
      join(userHome, '.gemini', 'config', 'mcp_config.json'),
      join(userHome, '.gemini', 'mcp_config.json'),
    ];
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      try {
        const raw = readFileSync(candidate, 'utf8');
        const parsed = JSON.parse(stripJsonc(raw));
        const cg = parsed?.mcpServers?.codegraph;
        if (cg && typeof cg === 'object' && !Array.isArray(cg)) {
          payload = `${JSON.stringify({ mcpServers: { codegraph: cg } }, null, 2)}\n`;
          break;
        }
      } catch {}
    }
  }

  try {
    mkdirSync(targetGemini, { recursive: true, mode: 0o700 });
    mkdirSync(targetConfig, { recursive: true, mode: 0o700 });
    writeFileSync(dstGeminiMcp, payload, { encoding: 'utf8', mode: 0o600 });
    writeFileSync(dstConfigMcp, payload, { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

/**
 * Stage an isolated `.agb_home` directory for either `readonly` probes or
 * `builder` worktrees, unlinking any pre-existing symlinks before creating or
 * writing inside `.gemini/`.
 */
export function stageIsolatedGeminiHome(
  agbHome,
  userHome,
  { mode = 'readonly', platform = process.platform, allowCodegraph = false, repoRoot = null } = {}
) {
  const targetGemini = join(agbHome, '.gemini');
  const targetCli = join(targetGemini, 'antigravity-cli');
  const targetConfig = join(targetGemini, 'config');
  const targetPlugins = join(targetConfig, 'plugins');

  unlinkIfSymlink(agbHome);
  const existingHomeSt = lstatSync(agbHome, { throwIfNoEntry: false });
  if (existingHomeSt) {
    if (!existingHomeSt.isDirectory()) {
      forceRemoveTree(agbHome);
    } else if (mode !== 'builder') {
      try { chmodSync(agbHome, 0o700); } catch {}
      for (const name of readdirSync(agbHome)) {
        forceRemoveTree(join(agbHome, name));
      }
    } else {
      // Reused builder `.agb_home`: strip EVERY pre-existing entry (even `0o500`/`0o000`
      // directories or replaced settings/rules/plugins) except verified regular
      // `.gemini/antigravity-cli/conversations`.
      try { chmodSync(agbHome, 0o700); } catch {}
      for (const name of readdirSync(agbHome)) {
        if (name !== '.gemini') forceRemoveTree(join(agbHome, name));
      }
      unlinkIfSymlink(targetGemini);
      const gemSt = lstatSync(targetGemini, { throwIfNoEntry: false });
      if (gemSt && gemSt.isDirectory()) {
        try { chmodSync(targetGemini, 0o700); } catch {}
        for (const name of readdirSync(targetGemini)) {
          if (name !== 'antigravity-cli') forceRemoveTree(join(targetGemini, name));
        }
        unlinkIfSymlink(targetCli);
        const cliSt = lstatSync(targetCli, { throwIfNoEntry: false });
        if (cliSt && cliSt.isDirectory()) {
          try { chmodSync(targetCli, 0o700); } catch {}
          for (const name of readdirSync(targetCli)) {
            if (name !== 'conversations') forceRemoveTree(join(targetCli, name));
          }
          const convPath = join(targetCli, 'conversations');
          unlinkIfSymlink(convPath);
          const convSt = lstatSync(convPath, { throwIfNoEntry: false });
          if (convSt) {
            if (convSt.isDirectory()) {
              try { chmodSync(convPath, 0o700); } catch {}
            } else {
              forceRemoveTree(convPath);
            }
          }
        } else if (cliSt) {
          forceRemoveTree(targetCli);
        }
      } else if (gemSt) {
        forceRemoveTree(targetGemini);
      }
    }
  }
  unlinkIfSymlink(targetGemini);
  unlinkIfSymlink(targetCli);
  unlinkIfSymlink(targetConfig);
  unlinkIfSymlink(targetPlugins);
  unlinkIfSymlink(join(targetConfig, 'projects'));
  unlinkIfSymlink(join(targetCli, 'plugin_data'));
  unlinkIfSymlink(join(targetCli, 'plugin_data', 'antigravity-booster'));
  unlinkIfSymlink(join(targetCli, 'plugin_data', 'antigravity-booster', 'logs'));
  for (const sub of ['bin', 'brain', 'conversations', 'crashes', 'log', 'presence', 'scratch', 'cache']) {
    unlinkIfSymlink(join(targetCli, sub));
  }
  unlinkIfSymlink(join(targetGemini, 'mcp_config.json'));
  unlinkIfSymlink(join(targetConfig, 'mcp_config.json'));
  unlinkIfSymlink(join(targetGemini, 'extensions'));

  // Clear any non-symlink plugins directory on reused worktrees so stale
  // plugins (e.g. agb-dynamic-sidecar or a full antigravity-booster copy) cannot persist.
  if (lstatSync(targetPlugins, { throwIfNoEntry: false })) {
    forceRemoveTree(targetPlugins);
  }

  mkdirSync(join(targetCli, 'plugin_data', 'antigravity-booster', 'logs'), { recursive: true, mode: 0o700 });
  mkdirSync(join(targetConfig, 'projects'), { recursive: true, mode: 0o700 });
  mkdirSync(targetPlugins, { recursive: true, mode: 0o700 });
  for (const sub of ['bin', 'brain', 'conversations', 'crashes', 'log', 'presence', 'scratch', 'cache']) {
    mkdirSync(join(targetCli, sub), { recursive: true, mode: 0o700 });
  }

  const realGemini = join(userHome, '.gemini');
  if (existsSync(realGemini)) {
    try {
      for (const entry of readdirSync(realGemini, { withFileTypes: true })) {
        if (
          WRITABLE_GEMINI_RUNTIME_DIRS.has(entry.name) ||
          entry.name === 'mcp_config.json' ||
          entry.name === 'extensions' ||
          entry.name.startsWith('agb-sidecar-plugin-')
        ) {
          continue;
        }
        stageGeminiEntry(entry, join(realGemini, entry.name), join(targetGemini, entry.name), platform);
      }
    } catch {}

    const realConfig = join(realGemini, 'config');
    if (existsSync(realConfig)) {
      try {
        for (const entry of readdirSync(realConfig, { withFileTypes: true })) {
          if (entry.name === 'projects' || entry.name === 'plugins' || entry.name === 'mcp_config.json') continue;
          stageGeminiEntry(entry, join(realConfig, entry.name), join(targetConfig, entry.name), platform);
        }
      } catch {}

      const realPlugins = join(realConfig, 'plugins');
      if (existsSync(realPlugins)) {
        const srcBooster = join(realPlugins, 'antigravity-booster');
        if (existsSync(srcBooster)) {
          const okBooster = stageHooksOnlyBoosterPlugin(srcBooster, join(targetPlugins, 'antigravity-booster'), platform);
          if (mode === 'builder' && !okBooster) {
            throw new Error('Failed to stage hooks-only antigravity-booster plugin in builder home');
          }
        }
        if (mode === 'builder') {
          for (const pluginName of ['adlc-antigravity', 'adlc-gemini']) {
            const srcPlugin = join(realPlugins, pluginName);
            if (!existsSync(srcPlugin)) continue;
            try {
              const st = lstatSync(srcPlugin);
              stageGeminiEntry(st, srcPlugin, join(targetPlugins, pluginName), platform);
            } catch {}
          }
        }
      }
    }

    const realCli = join(realGemini, 'antigravity-cli');
    if (existsSync(realCli)) {
      try {
        for (const entry of readdirSync(realCli, { withFileTypes: true })) {
          if (WRITABLE_ANTIGRAVITY_CLI_ENTRIES.has(entry.name)) continue;
          stageGeminiEntry(entry, join(realCli, entry.name), join(targetCli, entry.name), platform);
        }
      } catch {}
    }
  }

  stageFilteredMcpConfig(userHome, targetGemini, targetConfig, { allowCodegraph, repoRoot });
  // On macOS, agy (>= 1.5.17) reads OAuth tokens from $HOME/Library/Keychains.
  // Stage ONLY Library/Keychains (never broader ~/Library) so isolated workers
  // authenticate silently without exposing unrelated macOS user data.
  if (platform === 'darwin' && userHome) {
    const srcKeychains = join(userHome, 'Library', 'Keychains');
    if (existsSync(srcKeychains)) {
      const targetLibrary = join(agbHome, 'Library');
      const targetKeychains = join(targetLibrary, 'Keychains');
      unlinkIfSymlink(targetLibrary);
      unlinkIfSymlink(targetKeychains);
      try {
        mkdirSync(targetLibrary, { recursive: true, mode: 0o700 });
        const st = lstatSync(srcKeychains);
        stageGeminiEntry(st, srcKeychains, targetKeychains, platform);
      } catch {}
    }
  }
  return agbHome;
}

export function stageBuilderGeminiHome(cwd, userHome, platform = process.platform, opts = {}) {
  let worktreeDir = cwd;
  try { worktreeDir = realpathSync(cwd); } catch {}
  const agbHome = join(worktreeDir, '.agb_home');
  return stageIsolatedGeminiHome(agbHome, userHome, {
    mode: 'builder',
    platform,
    allowCodegraph: Boolean(opts?.allowCodegraph),
    repoRoot: opts?.repoRoot ?? worktreeDir,
  });
}

export function resolveWithExistingAncestorRealpath(p) {
  const abs = resolve(p);
  try {
    if (existsSync(abs)) return realpathSync(abs);
  } catch {}
  const suffix = [];
  let cur = abs;
  while (cur && cur !== dirname(cur)) {
    suffix.unshift(basename(cur));
    cur = dirname(cur);
    try {
      if (existsSync(cur)) {
        return join(realpathSync(cur), ...suffix);
      }
    } catch {}
  }
  return abs;
}

export function createReadonlyRuntimeScratch(prefix = 'agb-ro-', userHome = resolveUserHome()) {
  const baseHome = typeof userHome === 'string' && userHome.trim() ? resolve(userHome.trim()) : homedir();
  const homePreSt = lstatSync(baseHome, { throwIfNoEntry: false });
  if (homePreSt && (homePreSt.isSymbolicLink() || !homePreSt.isDirectory())) {
    throw new Error(`Unsafe user home for readonly runtime scratch: ${baseHome}`);
  }
  if (!homePreSt) {
    mkdirSync(baseHome, { recursive: true, mode: 0o700 });
  }
  const realHome = realpathSync(baseHome);
  const adlcDir = join(realHome, '.adlc');
  const adlcPreSt = lstatSync(adlcDir, { throwIfNoEntry: false });
  if (adlcPreSt && (adlcPreSt.isSymbolicLink() || !adlcPreSt.isDirectory())) {
    throw new Error(`Refusing symbolic link or non-directory at ${adlcDir}`);
  }
  mkdirSync(adlcDir, { recursive: true, mode: 0o700 });
  const adlcPostSt = lstatSync(adlcDir, { throwIfNoEntry: false });
  if (!adlcPostSt || adlcPostSt.isSymbolicLink() || !adlcPostSt.isDirectory() || realpathSync(adlcDir) !== adlcDir) {
    throw new Error(`Refusing unsafe .adlc directory at ${adlcDir}`);
  }
  const runtimeParent = join(adlcDir, 'readonly-runtime');
  const rtPreSt = lstatSync(runtimeParent, { throwIfNoEntry: false });
  if (rtPreSt && (rtPreSt.isSymbolicLink() || !rtPreSt.isDirectory())) {
    throw new Error(`Refusing symbolic link or non-directory at ${runtimeParent}`);
  }
  mkdirSync(runtimeParent, { recursive: true, mode: 0o700 });
  const rtPostSt = lstatSync(runtimeParent, { throwIfNoEntry: false });
  if (!rtPostSt || rtPostSt.isSymbolicLink() || !rtPostSt.isDirectory() || realpathSync(runtimeParent) !== runtimeParent) {
    throw new Error(`Refusing unsafe readonly-runtime directory at ${runtimeParent}`);
  }
  try { chmodSync(runtimeParent, 0o700); } catch {}
  const dir = mkdtempSync(join(runtimeParent, prefix));
  try { chmodSync(dir, 0o700); } catch {}
  return dir;
}

export function stageReadonlyGeminiHome(
  userHome,
  { platform = process.platform, allowCodegraph = false, repoRoot = null } = {}
) {
  const root = createReadonlyRuntimeScratch('agb-ro-', userHome);
  const agbHome = join(root, '.agb_home');
  try {
    mkdirSync(agbHome, { recursive: true, mode: 0o700 });
  } catch {}
  stageIsolatedGeminiHome(agbHome, userHome, {
    mode: 'readonly',
    platform,
    allowCodegraph: Boolean(allowCodegraph),
    repoRoot,
  });
  return {
    agbHome,
    cleanup: () => {
      try { forceRemoveTree(root); } catch {}
    },
  };
}

function assignSanitizedEnv(target, key, val, isWin, isOverride = false) {
  if (!isWin) {
    target[key] = val;
    return;
  }
  const upper = key.toUpperCase();
  if (upper === 'PATH') {
    let existing = '';
    for (const k of Object.keys(target)) {
      if (k.toUpperCase() === 'PATH') {
        if (!existing && typeof target[k] === 'string') existing = target[k];
        delete target[k];
      }
    }
    if (isOverride) {
      if (val !== undefined) target.PATH = val;
    } else if (existing && typeof val === 'string' && val) {
      const existingParts = existing.split(';').filter(Boolean);
      const existingLower = new Set(existingParts.map((p) => p.toLowerCase()));
      const extraParts = val.split(';').filter((p) => p && !existingLower.has(p.toLowerCase()));
      target.PATH = extraParts.length > 0 ? `${existing};${extraParts.join(';')}` : existing;
    } else if (val !== undefined) {
      target.PATH = val;
    } else if (existing) {
      target.PATH = existing;
    }
    return;
  }
  for (const k of Object.keys(target)) {
    if (k.toUpperCase() === upper) delete target[k];
  }
  target[key] = val;
}

/**
 * Determine whether a read-only CodeGraph MCP server should be projected into a
 * child `agy` process: requires a physical (non-symlink) `<repo>/.codegraph`
 * directory and either explicit `AGB_ALLOW_CODEGRAPH_MCP=1` or an opt-in
 * `accelerators.codegraph: true` declaration in `.adlc/config.json`.
 */
export function shouldProjectCodegraphMcp(repoRoot, env = process.env) {
  if (!repoRoot || typeof repoRoot !== 'string') return false;
  if (env?.AGB_ALLOW_CODEGRAPH_MCP === '0' || env?.AGB_CODEGRAPH === '0') return false;
  const cgDir = join(repoRoot, '.codegraph');
  let cgStat;
  try {
    cgStat = lstatSync(cgDir);
  } catch {
    return false;
  }
  if (cgStat.isSymbolicLink() || !cgStat.isDirectory()) return false;
  if (env?.AGB_ALLOW_CODEGRAPH_MCP === '1') return true;
  const cfgPath = join(repoRoot, '.adlc', 'config.json');
  try {
    const cfgStat = lstatSync(cfgPath);
    if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) return false;
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    return parsed?.accelerators?.codegraph === true;
  } catch {
    return false;
  }
}

export function buildSpawnEnv({
  processEnv = process.env,
  env,
  cwd,
  repo,
  repoRoot,
  role,
  isBuilder = false,
  sanitizeEnv = false,
  worker,
  userHome,
  readonlyHome,
  builderHome,
  platform = process.platform,
} = {}) {
  const isWin = platform === 'win32';
  const effectiveIsBuilder = Boolean(isBuilder || role === 'builder');
  const effectiveEnv = env ? { ...processEnv, ...env } : processEnv;
  const resolvedUserHome = userHome ?? resolveUserHome({ env: effectiveEnv });
  const effectiveRepoRoot = repoRoot ?? repo ?? cwd ?? null;
  const allowCodegraph = shouldProjectCodegraphMcp(effectiveRepoRoot, effectiveEnv);
  let spawnEnv = {};
  const shouldSanitize = sanitizeEnv || effectiveIsBuilder;
  if (shouldSanitize) {
    for (const [key, val] of Object.entries(processEnv)) {
      if (isAllowedEnvVar(key, effectiveEnv, platform)) {
        assignSanitizedEnv(spawnEnv, key, val, isWin, false);
      }
    }
    if (processEnv.ANTIGRAVITY_CONVERSATION_ID && isAllowedEnvVar('ANTIGRAVITY_CONVERSATION_ID', effectiveEnv, platform)) {
      assignSanitizedEnv(spawnEnv, 'ANTIGRAVITY_CONVERSATION_ID', processEnv.ANTIGRAVITY_CONVERSATION_ID, isWin, true);
    }
    if (processEnv.AGB_SESSION_ID && isAllowedEnvVar('AGB_SESSION_ID', effectiveEnv, platform)) {
      assignSanitizedEnv(spawnEnv, 'AGB_SESSION_ID', processEnv.AGB_SESSION_ID, isWin, true);
    }
    if (env) {
      for (const [k, v] of Object.entries(env)) {
        if (isAllowedEnvVar(k, effectiveEnv, platform)) {
          assignSanitizedEnv(spawnEnv, k, v, isWin, true);
        }
      }
    }
  } else {
    spawnEnv = { ...processEnv, ...(env || {}) };
  }
  for (const k of Object.keys(spawnEnv)) {
    if (/^(?:agb_worker_ticket|agb_worker_mode|agb_worker_build_cmd|agb_holdout_dir|init_cwd)$/i.test(k)) delete spawnEnv[k];
  }
  if (cwd) {
    spawnEnv.PWD = cwd;
  }
  const workerTicket = typeof worker?.ticket === 'string' ? worker.ticket.trim() : '';
  const workerBuildCmd = typeof worker?.buildCmd === 'string' ? worker.buildCmd.trim() : '';
  if (workerTicket) {
    spawnEnv.AGB_WORKER_TICKET = workerTicket;
    if (/^npm run [a-zA-Z0-9_.:-]+$/.test(workerBuildCmd)) {
      spawnEnv.AGB_WORKER_BUILD_CMD = workerBuildCmd;
    }
  } else {
    spawnEnv.AGB_WORKER_MODE = 'readonly';
  }
  if (!isTestExecution(effectiveEnv)) {
    for (const k of Object.keys(spawnEnv)) {
      if (k.startsWith('FAKE_') || (isWin && k.toUpperCase().startsWith('FAKE_'))) delete spawnEnv[k];
    }
  }
  if (effectiveIsBuilder) {
    delete spawnEnv.XDG_RUNTIME_DIR;
    delete spawnEnv.DBUS_SESSION_BUS_ADDRESS;
    for (const k of Object.keys(spawnEnv)) {
      if (/^(?:git_|agy_workspace$|antigravity_workspace$|userprofile$|home$|xdg_config_home$|agb_user_home$|xdg_runtime_dir$|dbus_session_bus_address$)/i.test(k)) {
        delete spawnEnv[k];
      }
    }
    const agbHome = builderHome ?? stageBuilderGeminiHome(cwd, resolvedUserHome, platform, {
      allowCodegraph,
      repoRoot: effectiveRepoRoot,
    });
    assignSanitizedEnv(spawnEnv, 'HOME', agbHome, isWin, true);
    assignSanitizedEnv(spawnEnv, 'USERPROFILE', agbHome, isWin, true);
    assignSanitizedEnv(spawnEnv, 'XDG_CONFIG_HOME', agbHome, isWin, true);
    assignSanitizedEnv(spawnEnv, 'AGB_USER_HOME', resolvedUserHome, isWin, true);
    spawnEnv.AGY_WORKSPACE = cwd;
    spawnEnv.ANTIGRAVITY_WORKSPACE = cwd;
    if (repo || cwd) {
      const rootDir = repo ?? dirname(cwd);
      spawnEnv.GIT_CEILING_DIRECTORIES = join(rootDir, '.worktrees');
    }
    spawnEnv.GIT_CONFIG_NOSYSTEM = '1';
    spawnEnv.GIT_CONFIG_GLOBAL = isWin ? 'NUL' : '/dev/null';
    try {
      const realNodeDir = dirname(realpathSync(process.execPath));
      const sep = process.platform === 'win32' ? ';' : ':';
      const effectiveSep = platform === process.platform ? sep : (isWin ? ';' : ':');
      if (isWin) {
        let mergedPath = '';
        for (const k of Object.keys(spawnEnv)) {
          if (k.toUpperCase() === 'PATH') {
            const val = spawnEnv[k];
            if (typeof val === 'string' && val) {
              mergedPath = mergedPath ? `${mergedPath}${effectiveSep}${val}` : val;
            }
            delete spawnEnv[k];
          }
        }
        if (mergedPath) spawnEnv.PATH = mergedPath;
      }
      const curPath = spawnEnv.PATH || '';
      const parts = curPath.split(effectiveSep).filter(Boolean);
      const hasNodeDir = isWin
        ? parts.some((p) => p.toLowerCase() === realNodeDir.toLowerCase())
        : parts.includes(realNodeDir);
      if (realNodeDir && !hasNodeDir) {
        spawnEnv.PATH = parts.length > 0 ? `${curPath}${effectiveSep}${realNodeDir}` : realNodeDir;
      }
    } catch {}
  } else if (spawnEnv.AGB_WORKER_MODE === 'readonly') {
    for (const k of Object.keys(spawnEnv)) {
      if (/^(?:home|userprofile|xdg_config_home|agb_user_home)$/i.test(k)) {
        delete spawnEnv[k];
      }
    }
    const roHome =
      readonlyHome ??
      stageReadonlyGeminiHome(resolvedUserHome, {
        platform,
        allowCodegraph,
        repoRoot: effectiveRepoRoot,
      }).agbHome;
    assignSanitizedEnv(spawnEnv, 'HOME', roHome, isWin, true);
    assignSanitizedEnv(spawnEnv, 'USERPROFILE', roHome, isWin, true);
    assignSanitizedEnv(spawnEnv, 'XDG_CONFIG_HOME', join(roHome, '.config'), isWin, true);
    assignSanitizedEnv(spawnEnv, 'AGB_USER_HOME', resolvedUserHome, isWin, true);
  }
  return spawnEnv;
}

export async function prepareBuilderContainment({
  agyBin,
  args,
  cwd,
  repo,
  sandbox = true,
  containment = true,
  env = process.env,
  userHome = resolveUserHome(),
  allowCodegraph = false,
  platform = process.platform,
  verifiedBypass = null,
}) {
  let cleanup = () => {};
  const fail = (error) => {
    try { cleanup(); } catch {}
    return { ok: false, kind: 'containment_unavailable', error };
  };
  const effectiveEnv = env ? { ...process.env, ...env } : process.env;
  const effectiveRepoRoot = repo ?? cwd ?? null;
  args = sandbox ? [...args, '--sandbox'] : [...args];
  if (!sandbox) {
    if (platform !== 'win32') {
      return fail(`Builder sandbox is mandatory on ${platform} and cannot be disabled or bypassed.`);
    }
    if (!verifiedBypass?.valid) {
      verifiedBypass = verifySandboxBypassAttestation(repo ?? cwd, platform, { env: effectiveEnv });
    }
    if (!verifiedBypass.valid) {
      return fail(`Sandbox bypass denied: ${verifiedBypass.reason}`);
    }
  }

function resolveCanonicalBuilderRepo(worktreeDir, repo) {
  let realWt = null;
  if (worktreeDir && typeof worktreeDir === 'string') {
    try { realWt = realpathSync(worktreeDir); } catch { realWt = resolve(worktreeDir); }
  }
  if (repo && typeof repo === 'string') {
    let realRepo;
    try { realRepo = realpathSync(repo); } catch { realRepo = resolve(repo); }
    if (!realWt || realRepo !== realWt) return realRepo;
  }
  if (!realWt) return null;
  const parent = dirname(realWt);
  if (basename(parent) !== '.worktrees') {
    return repo && typeof repo === 'string' ? realWt : null;
  }
  const parentSt = lstatSync(parent, { throwIfNoEntry: false });
  if (!parentSt || parentSt.isSymbolicLink() || !parentSt.isDirectory()) return null;
  return dirname(parent);
}

function isSafeWorktreeExternalGitDir(worktreeDir, realTargetGitDir, repo) {
  if (!worktreeDir || !realTargetGitDir || typeof realTargetGitDir !== 'string') return false;
  const headSt = lstatSync(join(realTargetGitDir, 'HEAD'), { throwIfNoEntry: false });
  if (!headSt || headSt.isSymbolicLink() || !headSt.isFile()) return false;
  const realRepo = resolveCanonicalBuilderRepo(worktreeDir, repo);
  if (!realRepo) return false;
  let realWt;
  try { realWt = realpathSync(worktreeDir); } catch { realWt = resolve(worktreeDir); }
  const wtName = basename(realWt);
  if (!wtName || wtName === '.' || wtName === '..') return false;
  const repoRel = relative(realRepo, realTargetGitDir);
  if (!repoRel || repoRel === '.' || repoRel.startsWith('..') || isAbsolute(repoRel)) return false;
  for (const [mid, leaf] of [['.worktrees', '.attempt_git'], ['.git', 'worktrees']]) {
    const midDir = join(realRepo, mid);
    const midSt = lstatSync(midDir, { throwIfNoEntry: false });
    if (!midSt || midSt.isSymbolicLink() || !midSt.isDirectory()) continue;
    const baseDir = join(midDir, leaf);
    const baseSt = lstatSync(baseDir, { throwIfNoEntry: false });
    if (!baseSt || baseSt.isSymbolicLink() || !baseSt.isDirectory()) continue;
    let realBase;
    try { realBase = realpathSync(baseDir); } catch { continue; }
    if (realTargetGitDir === join(realBase, wtName)) return true;
  }
  return false;
}

function resolveSafeGitAlternatesDir(worktreeDir, realTargetGitDir, rawAltLine, repo) {
  const trimmed = String(rawAltLine ?? '').trim();
  if (!trimmed || trimmed.startsWith('#') || /[\r\n\0]/.test(trimmed)) return null;
  const candidate = resolve(join(realTargetGitDir, 'objects'), trimmed);
  if (!existsSync(candidate)) return null;
  let realAlt;
  try { realAlt = realpathSync(candidate); } catch { return null; }
  const realRepo = resolveCanonicalBuilderRepo(worktreeDir, repo);
  if (!realRepo) return null;
  const allowedObjectsDirs = new Set();
  const dotGit = join(realRepo, '.git');
  const dotGitSt = lstatSync(dotGit, { throwIfNoEntry: false });
  if (dotGitSt && !dotGitSt.isSymbolicLink()) {
    if (dotGitSt.isDirectory()) {
      const objPath = join(dotGit, 'objects');
      const objSt = lstatSync(objPath, { throwIfNoEntry: false });
      if (objSt && !objSt.isSymbolicLink() && objSt.isDirectory()) {
        try { allowedObjectsDirs.add(realpathSync(objPath)); } catch {}
      }
    } else if (dotGitSt.isFile()) {
      try {
        const m = readFileSync(dotGit, 'utf8').trim().match(/^gitdir:\s*(.+)$/);
        if (m) {
          const wtGitDir = realpathSync(resolve(realRepo, m[1].trim()));
          const commondirPath = join(wtGitDir, 'commondir');
          const commonRoot = existsSync(commondirPath)
            ? realpathSync(resolve(wtGitDir, readFileSync(commondirPath, 'utf8').trim()))
            : wtGitDir;
          if (existsSync(join(commonRoot, 'HEAD'))) {
            const objPath = join(commonRoot, 'objects');
            if (lstatSync(objPath, { throwIfNoEntry: false })?.isDirectory()) {
              allowedObjectsDirs.add(realpathSync(objPath));
            }
          }
        }
      } catch {}
    }
  }
  return allowedObjectsDirs.has(realAlt) ? realAlt : null;
}

  let launchBin = agyBin;
  let launchArgs = args;
  let stagedBuilderHome = null;
  let argsTempDir = null;
  let bwrapTempDir = null;
  let bwrapCreatedLocalNm = null;
  let bwrapCreatedAdlc = null;
  let bwrapCreatedBooster = null;
  cleanup = () => {
    if (argsTempDir) {
      try { forceRemoveTree(argsTempDir); } catch {}
      argsTempDir = null;
    }
    if (bwrapTempDir) {
      try { forceRemoveTree(bwrapTempDir); } catch {}
      bwrapTempDir = null;
    }
    if (bwrapCreatedLocalNm) {
      try { rmdirSync(bwrapCreatedLocalNm); } catch {}
      bwrapCreatedLocalNm = null;
    }
    if (bwrapCreatedAdlc) {
      try { rmdirSync(bwrapCreatedAdlc); } catch {}
      bwrapCreatedAdlc = null;
    }
    if (bwrapCreatedBooster) {
      try { rmdirSync(bwrapCreatedBooster); } catch {}
      bwrapCreatedBooster = null;
    }
  };

  {
    if (!containment) {
      if (platform !== 'win32') {
        return fail(`Builder containment is mandatory on ${platform} and cannot be disabled or bypassed.`);
      }
      const bypass = verifiedBypass ?? verifySandboxBypassAttestation(repo ?? cwd, platform, { env: effectiveEnv });
      if (!bypass.valid) {
        return fail(`Builder containment cannot be disabled without an authenticated bypass attestation: ${bypass.reason}`);
      }
    }
    let validBuilderCwd = false;
    if (cwd) {
      try {
        validBuilderCwd = statSync(cwd).isDirectory();
      } catch {
        validBuilderCwd = false;
      }
    }
    if (!validBuilderCwd) {
      return fail('Builder containment requires an existing directory worktree cwd');
    }
    if (containment) {
      const containmentCheck = checkKernelContainment(platform, { env: effectiveEnv });
      const unbundledOuterBwrapTestFixture =
        platform === 'linux' &&
        (typeof __AGB_BUNDLED__ === 'undefined' || !__AGB_BUNDLED__) &&
        isTestExecution(effectiveEnv) &&
        containmentCheck.kind === 'bwrap_unusable' &&
        effectiveEnv.AGB_MOCK_CONTAINMENT_UNAVAILABLE !== '1' &&
        Boolean(agyBin && agyBin !== 'agy' && !/[\\/](?:\.local[\\/]bin|usr[\\/]local[\\/]bin|usr[\\/]bin|opt[\\/]homebrew[\\/]bin)[\\/]agy$/.test(String(agyBin)));
      if (!containmentCheck.supported) {
        if (unbundledOuterBwrapTestFixture) {
          // Unbundled test runner is already confined inside an outer Linux bwrap
          // container where nested user-namespace creation is denied by the kernel;
          // launch the verified test fixture directly inside the outer container.
        } else if (platform === 'linux' && effectiveEnv.AGB_LINUX_CONTAINER_ATTESTATION === '1') {
          const containerBypass = verifyLinuxContainerAttestation(repo ?? cwd, { env: effectiveEnv });
          if (!containerBypass.valid) {
            return fail(`Kernel containment floor unavailable on linux: ${containmentCheck.detail}. Container attestation rejected: ${containerBypass.reason}`);
          }
        } else if (platform !== 'win32') {
          return fail(`Kernel containment floor unavailable on ${platform}: ${containmentCheck.detail}. Attestation bypass is restricted to Windows.`);
        } else {
          const bypass = verifiedBypass ?? verifySandboxBypassAttestation(repo ?? cwd, platform, { env: effectiveEnv });
          if (!bypass.valid) {
            return fail(`Kernel containment floor unavailable: ${containmentCheck.detail}. Authenticated bypass attestation required: ${bypass.reason}`);
          }
        }
      } else if (containmentCheck.mechanism === 'cgroups_v2_scope' || containmentCheck.mechanism === 'pid_namespace') {
        return fail(`Kernel containment floor unavailable: mechanism '${containmentCheck.mechanism}' provides insufficient filesystem isolation (bwrap required on Linux)`);
      } else if (containmentCheck.mechanism === 'bwrap_pid') {
        const allowedDir = cwd ?? repo ?? process.cwd();
        let realAllowedDir;
        try { realAllowedDir = realpathSync(allowedDir); } catch { realAllowedDir = resolve(allowedDir); }
        bwrapTempDir = mkdtempSync(join(tmpdir(), 'agb-bwrap-tmp-'));
        launchBin = 'bwrap';
        launchArgs = [
          '--dev', '/dev',
          '--proc', '/proc',
          '--unshare-pid',
          '--die-with-parent',
          '--bind', bwrapTempDir, '/tmp',
        ];

        // Mount standard system runtime directories read-only
        const standardRoDirs = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt'];
        for (const d of standardRoDirs) {
          if (existsSync(d)) {
            launchArgs.push('--ro-bind', d, d);
          }
        }

        // Support DNS resolution on Linux hosts using systemd-resolved or resolvconf
        if (existsSync('/run/systemd/resolve')) {
          launchArgs.push('--ro-bind', '/run/systemd/resolve', '/run/systemd/resolve');
        }
        if (existsSync('/run/resolvconf')) {
          launchArgs.push('--ro-bind', '/run/resolvconf', '/run/resolvconf');
        }

        // Mount explicit worktree directory read-write
        if (existsSync(realAllowedDir)) {
          launchArgs.push('--bind', realAllowedDir, realAllowedDir);

          const adlcDir = join(realAllowedDir, '.adlc');
          if (!lstatSync(adlcDir, { throwIfNoEntry: false })) {
            try {
              mkdirSync(adlcDir, { mode: 0o700 });
              bwrapCreatedAdlc = adlcDir;
            } catch {}
          }
          if (existsSync(adlcDir)) {
            try {
              const adlcStat = lstatSync(adlcDir);
              if (!adlcStat.isSymbolicLink() && adlcStat.isDirectory()) {
                launchArgs.push('--ro-bind', adlcDir, adlcDir);
                const leasesDir = join(adlcDir, 'leases');
                if (existsSync(leasesDir)) {
                  try {
                    const leaseStat = lstatSync(leasesDir);
                    if (!leaseStat.isSymbolicLink() && leaseStat.isDirectory()) {
                      launchArgs.push('--tmpfs', leasesDir);
                    }
                  } catch {}
                }
              }
            } catch {}
          }

          const boosterDir = join(realAllowedDir, '.booster');
          if (!lstatSync(boosterDir, { throwIfNoEntry: false })) {
            try {
              mkdirSync(boosterDir, { mode: 0o700 });
              bwrapCreatedBooster = boosterDir;
            } catch {}
          }
          if (existsSync(boosterDir)) {
            try {
              if (lstatSync(boosterDir).isDirectory()) {
                launchArgs.push('--tmpfs', boosterDir);
              }
            } catch {}
          }

          let targetGitDir = null;
          const altDirs = [];

          // If worktree uses an external gitdir (e.g. per-attempt Git database), mount it read-write
          // only when it resolves inside the repository's `.worktrees/.attempt_git` or `.git/worktrees`
          // and contains a valid Git `HEAD` file (prevents a tampered `.git` file from mounting host paths).
          const gitFile = join(realAllowedDir, '.git');
          if (existsSync(gitFile)) {
            try {
              const stat = lstatSync(gitFile);
              if (stat.isFile()) {
                const gitContent = readFileSync(gitFile, 'utf8').trim();
                const match = gitContent.match(/^gitdir:\s*(.+)$/);
                if (match) {
                  const resolvedTarget = resolve(realAllowedDir, match[1]);
                  if (existsSync(resolvedTarget)) {
                    let realTargetGitDir;
                    try { realTargetGitDir = realpathSync(resolvedTarget); } catch { realTargetGitDir = resolvedTarget; }
                    if (isSafeWorktreeExternalGitDir(realAllowedDir, realTargetGitDir, repo)) {
                      try {
                        const commonDirFile = join(realTargetGitDir, 'commondir');
                        const commonDirSt = lstatSync(commonDirFile, { throwIfNoEntry: false });
                        const checkDirs = ['hooks', 'info', 'objects', join('objects', 'info')];
                        const hasUnsafeGitDirEntry =
                          Boolean(commonDirSt && (commonDirSt.isSymbolicLink() || !commonDirSt.isFile())) ||
                          checkDirs.some((relSub) => {
                            const stSub = lstatSync(join(realTargetGitDir, relSub), { throwIfNoEntry: false });
                            return Boolean(stSub && (stSub.isSymbolicLink() || !stSub.isDirectory()));
                          });
                        if (!hasUnsafeGitDirEntry) {
                          for (const ensureSub of checkDirs) {
                            const ensurePath = join(realTargetGitDir, ensureSub);
                            if (!lstatSync(ensurePath, { throwIfNoEntry: false })) {
                              try { mkdirSync(ensurePath); } catch {}
                            }
                          }
                          const requiredRoSubs = ['hooks', 'info', join('objects', 'info')];
                          const resolvedRoSubs = [];
                          for (const roSubDir of requiredRoSubs) {
                            const subPath = join(realTargetGitDir, roSubDir);
                            const subSt = lstatSync(subPath, { throwIfNoEntry: false });
                            if (subSt && !subSt.isSymbolicLink() && subSt.isDirectory()) {
                              resolvedRoSubs.push(realpathSync(subPath));
                            }
                          }

                          // Fail closed: stage gitdir mounts atomically only if all 3 read-only overlays exist
                          if (resolvedRoSubs.length === requiredRoSubs.length) {
                            const stagedGitArgs = ['--bind', realTargetGitDir, realTargetGitDir];
                            const stagedAltDirs = [];
                            for (const realSub of resolvedRoSubs) {
                              stagedGitArgs.push('--ro-bind', realSub, realSub);
                            }
                            if (commonDirSt) {
                              stagedGitArgs.push('--ro-bind', commonDirFile, commonDirFile);
                            }
                            const altFile = join(realTargetGitDir, 'objects', 'info', 'alternates');
                            const altFileSt = lstatSync(altFile, { throwIfNoEntry: false });
                            if (altFileSt && !altFileSt.isSymbolicLink() && altFileSt.isFile()) {
                              const realAltFile = realpathSync(altFile);
                              stagedGitArgs.push('--ro-bind', realAltFile, realAltFile);
                              const altLines = readFileSync(altFile, 'utf8').split('\n');
                              for (const altLine of altLines) {
                                const realAlt = resolveSafeGitAlternatesDir(realAllowedDir, realTargetGitDir, altLine, repo);
                                if (realAlt) {
                                  stagedAltDirs.push(realAlt);
                                  stagedGitArgs.push('--ro-bind', realAlt, realAlt);
                                }
                              }
                            }
                            targetGitDir = resolvedTarget;
                            altDirs.push(...stagedAltDirs);
                            launchArgs.push(...stagedGitArgs);
                          }
                        }
                      } catch {}
                    }
                  }
                }
              }
            } catch {}
          }

          // Mount project dependencies (node_modules) read-only so tests and tools resolve
          const findRepoRoot = (startDir) => {
            let cur = resolve(startDir);
            let root = null;
            while (cur && cur !== dirname(cur)) {
              if (existsSync(join(cur, '.git')) || existsSync(join(cur, 'package.json'))) {
                root = cur;
              }
              cur = dirname(cur);
            }
            return root;
          };
          const wtRepo = findRepoRoot(dirname(realAllowedDir));

          let candidateNm = null;
          const searchNodeModules = (startDir, stopDir = null) => {
            let cur = startDir;
            while (cur && cur !== dirname(cur)) {
              const nm = join(cur, 'node_modules');
              if (existsSync(nm)) return nm;
              if (stopDir && cur === stopDir) break;
              cur = dirname(cur);
            }
            return null;
          };

          candidateNm = searchNodeModules(dirname(realAllowedDir), wtRepo);
          if (!candidateNm && targetGitDir) {
            candidateNm = searchNodeModules(dirname(targetGitDir));
          }
          if (!candidateNm && altDirs.length > 0) {
            for (const alt of altDirs) {
              candidateNm = searchNodeModules(alt);
              if (candidateNm) break;
            }
          }

          const canonicalNm = candidateNm && existsSync(candidateNm) ? (() => {
            try { return realpathSync(candidateNm); } catch { return candidateNm; }
          })() : null;

          const localNm = join(realAllowedDir, 'node_modules');
          if (existsSync(localNm)) {
            try {
              let isSymlink = false;
              try { isSymlink = lstatSync(localNm).isSymbolicLink(); } catch {}

              let realLocalNm;
              try { realLocalNm = realpathSync(localNm); } catch { realLocalNm = localNm; }

              if (!isSymlink) {
                // Physical worktree directory: mount read-only submount over worktree
                launchArgs.push('--ro-bind', realLocalNm, localNm);
              } else {
                // Symlinked dependency path: only permit canonical project dependencies or targets strictly inside worktree
                const isApprovedCanonical = canonicalNm && realLocalNm === canonicalNm;
                const isInsideWorktree = (() => {
                  const rel = relative(realAllowedDir, realLocalNm);
                  return !rel.startsWith('..') && !isAbsolute(rel);
                })();

                if (isApprovedCanonical || isInsideWorktree) {
                  if (realLocalNm !== localNm) {
                    launchArgs.push('--ro-bind', realLocalNm, realLocalNm);
                  }
                  launchArgs.push('--ro-bind', realLocalNm, localNm);
                } else if (canonicalNm) {
                  // Symlink points to unapproved target (e.g. host files or repo secrets).
                  // Reject unapproved target and mount canonical dependencies instead.
                  launchArgs.push('--ro-bind', canonicalNm, canonicalNm);
                  launchArgs.push('--ro-bind', canonicalNm, localNm);
                }
              }
            } catch {}
          } else if (canonicalNm) {
            try {
              mkdirSync(localNm);
              bwrapCreatedLocalNm = localNm;
            } catch {}
            launchArgs.push('--ro-bind', canonicalNm, canonicalNm);
            launchArgs.push('--ro-bind', canonicalNm, localNm);
          }
        }

        // Support test harness state recording in offline tests
        const testStateDir = env?.FAKE_STATE_DIR || process.env.FAKE_STATE_DIR;
        if (testStateDir && isTestExecution(effectiveEnv) && existsSync(testStateDir)) {
          try {
            const realTestStateDir = realpathSync(testStateDir);
            const realTmp = realpathSync(tmpdir());
            const rel = relative(realTmp, realTestStateDir);
            const isInsideTmp = !rel.startsWith('..') && !isAbsolute(rel);
            if (isInsideTmp) {
              launchArgs.push('--bind', realTestStateDir, realTestStateDir);
              if (realTestStateDir !== testStateDir) {
                launchArgs.push('--bind', realTestStateDir, testStateDir);
              }
            }
          } catch {}
        }

        // Mask sensitive credentials if they exist within the worktree or home directory
        const sensitiveCandidates = [
          join(realAllowedDir, '.npmrc'),
          join(realAllowedDir, '.pypirc'),
          join(realAllowedDir, '.netrc'),
          join(realAllowedDir, '.git-credentials'),
          join(realAllowedDir, '.ssh'),
          join(realAllowedDir, '.aws'),
          join(realAllowedDir, '.gnupg'),
          join(userHome, '.ssh'),
          join(userHome, '.aws'),
          join(userHome, '.gnupg'),
          join(userHome, '.netrc'),
          join(userHome, '.git-credentials'),
          join(userHome, '.npmrc'),
          join(userHome, '.pypirc'),
          ...(userHome !== homedir() ? [
            join(homedir(), '.ssh'),
            join(homedir(), '.aws'),
            join(homedir(), '.gnupg'),
            join(homedir(), '.netrc'),
            join(homedir(), '.git-credentials'),
            join(homedir(), '.npmrc'),
            join(homedir(), '.pypirc'),
          ] : []),
        ];
        const sensitiveFiles = Array.from(new Set(sensitiveCandidates));
        for (const sFile of sensitiveFiles) {
          if (existsSync(sFile)) {
            try {
              const lst = lstatSync(sFile);
              // Security: lstatSync returns isDirectory()/isFile() === false for symlinks;
              // resolve symlink target type via statSync so symlinked credentials are also masked.
              const st = lst.isSymbolicLink() ? statSync(sFile) : lst;
              if (st.isDirectory()) {
                launchArgs.push('--tmpfs', sFile);
              } else if (st.isFile()) {
                launchArgs.push('--ro-bind', '/dev/null', sFile);
              }
              if (lst.isSymbolicLink()) {
                const realSFile = realpathSync(sFile);
                if (
                  realSFile !== sFile &&
                  (realSFile.startsWith(realAllowedDir + '/') ||
                   realSFile.startsWith(userHome + '/') ||
                   realSFile.startsWith(homedir() + '/'))
                ) {
                  if (st.isDirectory()) {
                    launchArgs.push('--tmpfs', realSFile);
                  } else if (st.isFile()) {
                    launchArgs.push('--ro-bind', '/dev/null', realSFile);
                  }
                }
              }
            } catch (err) {
              if (err && err.code !== 'ENOENT') {
                process.stderr.write(`[agb] warning: failed to mask sensitive path ${sFile}: ${err.message}\n`);
              }
            }
          }
        }

        // Preserve agy binary and its runtime directory inside bwrap namespace
        let resolvedAgy = null;
        let entrypointAgy = null;
        if (agyBin.includes('/') || agyBin.includes('\\')) {
          entrypointAgy = resolve(agyBin);
          try { resolvedAgy = realpathSync(entrypointAgy); } catch { resolvedAgy = entrypointAgy; }
        } else {
          const pathEnv = effectiveEnv.PATH || process.env.PATH || '';
          for (const entry of pathEnv.split(':')) {
            if (!entry) continue;
            const candidate = join(entry, agyBin);
            if (existsSync(candidate)) {
              entrypointAgy = candidate;
              try { resolvedAgy = realpathSync(candidate); } catch { resolvedAgy = candidate; }
              break;
            }
          }
        }
        if (resolvedAgy && existsSync(resolvedAgy)) {
          launchArgs.push('--ro-bind', resolvedAgy, resolvedAgy);
          const agyDir = dirname(resolvedAgy);
          if (existsSync(agyDir)) {
            launchArgs.push('--ro-bind', agyDir, agyDir);
          }
        }
        if (entrypointAgy && entrypointAgy !== resolvedAgy && existsSync(entrypointAgy)) {
          launchArgs.push('--ro-bind', entrypointAgy, entrypointAgy);
          const entryDir = dirname(entrypointAgy);
          if (existsSync(entryDir)) {
            launchArgs.push('--ro-bind', entryDir, entryDir);
          }
        }

        // Preserve node binary, its bin directory, and adjacent prefix lib/share
        // directories (e.g. fnm/nvm/volta/mise ../lib/node_modules/npm for npm/npx symlinks)
        // inside bwrap namespace without mounting broad user home directories.
        let resolvedNode = null;
        try { resolvedNode = realpathSync(process.execPath); } catch { resolvedNode = process.execPath; }
        if (resolvedNode && existsSync(resolvedNode)) {
          launchArgs.push('--ro-bind', resolvedNode, resolvedNode);
          const nodeDir = dirname(resolvedNode);
          if (existsSync(nodeDir)) {
            launchArgs.push('--ro-bind', nodeDir, nodeDir);
          }
          if (basename(nodeDir) === 'bin') {
            const nodePrefix = dirname(nodeDir);
            const broadPrefixes = new Set(['/', userHome, homedir(), join(userHome, '.local'), join(homedir(), '.local')]);
            if (!broadPrefixes.has(nodePrefix)) {
              for (const subDir of ['lib', 'share']) {
                const candidate = join(nodePrefix, subDir);
                if (existsSync(candidate)) {
                  launchArgs.push('--ro-bind', candidate, candidate);
                }
              }
            }
          }
        }

        const bwrapAgyBin = resolvedAgy || entrypointAgy || agyBin;

        // Preserve agy user configuration and authentication inside bwrap namespace
        const geminiDir = join(userHome, '.gemini');
        if (existsSync(geminiDir)) {
          let realGeminiDir;
          try { realGeminiDir = realpathSync(geminiDir); } catch { realGeminiDir = geminiDir; }
          launchArgs.push('--ro-bind', realGeminiDir, geminiDir);
          if (realGeminiDir !== geminiDir) {
            launchArgs.push('--ro-bind', realGeminiDir, realGeminiDir);
          }
          try {
            stagedBuilderHome = stageBuilderGeminiHome(cwd, userHome, platform, {
              allowCodegraph,
              repoRoot: effectiveRepoRoot,
            });
          } catch (err) {
            return fail(`Builder Gemini home staging failed: ${err?.message ?? err}`);
          }
          // Mask sealed Dark-Factory holdouts inside headless worker bwrap namespaces so
          // builder-authored test scripts cannot inspect holdout files via AGB_USER_HOME.
          // Pre-create the holdouts mountpoint when absent so parallel builders never suffer a TOCTOU gap.
          const holdoutSubpath = join('antigravity-cli', 'plugin_data', 'antigravity-booster', 'holdouts');
          for (const gRoot of new Set([realGeminiDir, geminiDir])) {
            const hDir = join(gRoot, holdoutSubpath);
            try {
              if (!lstatSync(gRoot).isSymbolicLink() && !existsSync(hDir)) {
                mkdirSync(hDir, { recursive: true, mode: 0o700 });
              }
            } catch {}
            if (existsSync(hDir)) {
              launchArgs.push('--tmpfs', hDir);
            }
          }
        }
        const unbundledRun = typeof __AGB_BUNDLED__ === 'undefined' || !__AGB_BUNDLED__;
        if (unbundledRun) {
          for (const rawCustomHoldout of [effectiveEnv?.AGB_HOLDOUT_DIR, process.env?.AGB_HOLDOUT_DIR]) {
            if (typeof rawCustomHoldout === 'string' && rawCustomHoldout.trim() && !/[\r\n\0]/.test(rawCustomHoldout)) {
              const customHoldout = resolve(rawCustomHoldout.trim());
              const parentDir = dirname(customHoldout);
              try {
                if (statSync(parentDir).isDirectory() && !lstatSync(customHoldout, { throwIfNoEntry: false })?.isSymbolicLink()) {
                  const candidateReal = join(realpathSync(parentDir), basename(customHoldout));
                  if (candidateReal !== realAllowedDir && !candidateReal.startsWith(realAllowedDir + sep)) {
                    mkdirSync(customHoldout, { recursive: true, mode: 0o700 });
                  }
                }
              } catch {}
              const holdoutTargets = new Set([customHoldout, resolveWithExistingAncestorRealpath(customHoldout)]);
              for (const hTarget of holdoutTargets) {
                if (existsSync(hTarget)) {
                  launchArgs.push('--tmpfs', hTarget);
                }
              }
            }
          }
        }

        // Outer bwrap already provides mount + PID namespace isolation + credential
        // masking (note: agy is a cloud-connected LLM CLI requiring outbound HTTPS/gRPC,
        // so --unshare-net cannot be set on the outer agy wrapper; offline test gates use
        // lib/gates.mjs --unshare-net). Omit nested `--sandbox` on the inner agy binary
        // so agy 1.5.9 does not attempt a nested CLONE_NEWUSER fork/exec (blocked with
        // EPERM under Linux kernel.apparmor_restrict_unprivileged_userns=1).
        const innerBwrapArgs = args.filter((a) => a !== '--sandbox');
        launchArgs.push('--', bwrapAgyBin, ...innerBwrapArgs);
    } else if (containmentCheck.mechanism === 'job_object') {
      let bypass = verifiedBypass;
      if (!bypass?.valid) {
        const activeRes = await verifyWindowsSandboxActive({ cwd: cwd ?? repo, env: effectiveEnv });
        if (activeRes.level !== 'pass') {
          bypass = verifySandboxBypassAttestation(repo ?? cwd, platform, { consumeNonce: true, env: effectiveEnv });
          if (!bypass.valid) {
            return fail(`Kernel containment floor unavailable on Windows: Job Object provides process lifetime containment but not filesystem/network isolation. Active Windows AppContainer sandbox verification failed: ${activeRes.detail}. ${activeRes.fix || ''}`.trim());
          }
        }
      }
      const wrapperScript = fileURLToPath(new URL('../lib/job-object-wrapper.ps1', import.meta.url));
      const argsJson = JSON.stringify(args);
      if (argsJson.length < 8192) {
        const argsBase64 = Buffer.from(argsJson, 'utf8').toString('base64');
        launchBin = 'powershell.exe';
        launchArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapperScript, '-TargetBin', agyBin, '-ArgsBase64', argsBase64];
      } else {
        const secureBase = join(homedir(), '.adlc', 'tmp');
        mkdirSync(secureBase, { recursive: true, mode: 0o700 });
        argsTempDir = mkdtempSync(join(secureBase, 'agb-args-'));
        try {
          if (process.platform === 'win32') {
            execFileSync('icacls.exe', [argsTempDir, '/inheritance:r', '/grant:r', `${process.env.USERNAME || 'CURRENT_USER'}:(OI)(CI)F`], { stdio: 'ignore' });
          }
        } catch {}
        const argsTempFile = join(argsTempDir, `args-${crypto.randomUUID().slice(0, 8)}.json`);
        const fd = openSync(argsTempFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        writeSync(fd, argsJson, 0, 'utf8');
        closeSync(fd);
        launchBin = 'powershell.exe';
        launchArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapperScript, '-TargetBin', agyBin, '-ArgsFile', argsTempFile];
      }
    } else if (containmentCheck.mechanism === 'seatbelt') {
      const allowedDir = cwd ?? process.cwd();
      if (/[\r\n\0]/.test(allowedDir)) {
        return fail('Unsafe worktree path for seatbelt containment: path contains invalid characters');
      }
      const homeDir = homedir();
      const escapedAllowedDir = allowedDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const escapedHome = homeDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      let resolvedAgyCandidate = agyBin;
      if (!resolvedAgyCandidate.includes('/') && !resolvedAgyCandidate.includes('\\')) {
        const pathEnv = effectiveEnv.PATH || process.env.PATH || '';
        for (const entry of pathEnv.split(':')) {
          if (!entry) continue;
          const candidate = join(entry, resolvedAgyCandidate);
          if (existsSync(candidate)) {
            resolvedAgyCandidate = candidate;
            break;
          }
        }
      }
      let extraReadPaths = '';
      try {
        const agyRealDir = dirname(realpathSync(resolvedAgyCandidate)).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        extraReadPaths += `\n(allow file-read* (subpath "${agyRealDir}"))`;
      } catch {}
      try {
        const nodeRealPath = realpathSync(process.execPath);
        const nodeBinDir = dirname(nodeRealPath);
        const escapedBin = nodeBinDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        extraReadPaths += `\n(allow file-read* (subpath "${escapedBin}"))`;
        if (basename(nodeBinDir) === 'bin') {
          const nodePrefix = dirname(nodeBinDir);
          if (nodePrefix !== '/' && nodePrefix !== homeDir && nodePrefix !== join(homeDir, '.local')) {
            const nodeLibDir = join(nodePrefix, 'lib');
            if (existsSync(nodeLibDir)) {
              const escapedLib = nodeLibDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
              extraReadPaths += `\n(allow file-read* (subpath "${escapedLib}"))`;
            }
          }
        }
      } catch {}

      let extraGitPaths = '';
      const gitFile = join(allowedDir, '.git');
      if (existsSync(gitFile)) {
        try {
          const stat = lstatSync(gitFile);
          if (stat.isFile()) {
            const gitContent = readFileSync(gitFile, 'utf8').trim();
            const match = gitContent.match(/^gitdir:\s*(.+)$/);
            if (match) {
              const targetGitDir = resolve(allowedDir, match[1]);
              if (existsSync(targetGitDir)) {
                let realTargetGitDir;
                try { realTargetGitDir = realpathSync(targetGitDir); } catch { realTargetGitDir = targetGitDir; }
                if (!/[\r\n\0]/.test(realTargetGitDir) && isSafeWorktreeExternalGitDir(allowedDir, realTargetGitDir, repo)) {
                  const escapedTarget = realTargetGitDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                  for (const roSubDir of ['hooks', 'info']) {
                    const subPath = join(realTargetGitDir, roSubDir);
                    if (!lstatSync(subPath, { throwIfNoEntry: false })) {
                      try { mkdirSync(subPath); } catch {}
                    }
                  }
                  let realHooksDir;
                  try { realHooksDir = realpathSync(join(realTargetGitDir, 'hooks')); } catch { realHooksDir = join(realTargetGitDir, 'hooks'); }
                  let realInfoDir;
                  try { realInfoDir = realpathSync(join(realTargetGitDir, 'info')); } catch { realInfoDir = join(realTargetGitDir, 'info'); }
                  const escapedHooks = realHooksDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                  const escapedInfo = realInfoDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                  extraGitPaths += `\n(allow file-read* (subpath "${escapedTarget}"))\n(allow file-write* (subpath "${escapedTarget}"))\n(deny file-write* (subpath "${escapedHooks}"))\n(deny file-write* (subpath "${escapedInfo}"))\n(deny file-write* (subpath "${escapedTarget}/commondir"))\n(deny file-write* (subpath "${escapedTarget}/objects/info"))`;

                  const altFile = join(realTargetGitDir, 'objects', 'info', 'alternates');
                  if (existsSync(altFile)) {
                    let realAltFile;
                    try { realAltFile = realpathSync(altFile); } catch { realAltFile = altFile; }
                    if (!/[\r\n\0]/.test(realAltFile)) {
                      const escapedAltFile = realAltFile.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                      extraGitPaths += `\n(deny file-write* (subpath "${escapedAltFile}"))`;
                    }
                    const altLines = readFileSync(altFile, 'utf8').split('\n');
                    for (const altLine of altLines) {
                      const realAlt = resolveSafeGitAlternatesDir(allowedDir, realTargetGitDir, altLine, repo);
                      if (realAlt && !/[\r\n\0]/.test(realAlt)) {
                        const escapedAlt = realAlt.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                        extraGitPaths += `\n(allow file-read* (subpath "${escapedAlt}"))`;
                      }
                    }
                  }
                }
              }
            }
          }
        } catch {}
      }

      let realAllowedDir;
      try { realAllowedDir = realpathSync(allowedDir); } catch { realAllowedDir = allowedDir; }
      const escapedRealAllowedDir = realAllowedDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const canonicalTmp = (() => {
        try { return realpathSync(tmpdir()); } catch { return tmpdir(); }
      })();
      const escapedCanonicalTmp = canonicalTmp.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

      const unbundledSeatbelt = typeof __AGB_BUNDLED__ === 'undefined' || !__AGB_BUNDLED__;
      const escSbpl = (p) => p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const holdoutHomes = new Set([homeDir, userHome]);
      for (const h of [...holdoutHomes]) {
        try { if (existsSync(h)) holdoutHomes.add(realpathSync(h)); } catch {}
      }
      const seatbeltHoldoutDenyPaths = new Set();
      const addSeatbeltDeny = (p) => {
        if (!p || typeof p !== 'string' || /[\r\n\0]/.test(p)) return;
        const abs = resolve(p);
        seatbeltHoldoutDenyPaths.add(abs);
        seatbeltHoldoutDenyPaths.add(resolveWithExistingAncestorRealpath(abs));
      };
      for (const h of holdoutHomes) {
        if (h && !/[\r\n\0]/.test(h)) {
          addSeatbeltDeny(join(h, '.gemini', 'antigravity-cli', 'plugin_data', 'antigravity-booster', 'holdouts'));
          addSeatbeltDeny(join(h, '.adlc', 'live-diff-tmp'));
          addSeatbeltDeny(join(h, '.adlc', 'readonly-runtime'));
        }
      }
      addSeatbeltDeny(join(allowedDir, '.booster'));
      addSeatbeltDeny(join(realAllowedDir, '.booster'));
      const inferredEnclosingRepo = resolveCanonicalBuilderRepo(allowedDir, repo);
      const enclosingRepoCandidates = new Set();
      for (const rRoot of [effectiveRepoRoot, inferredEnclosingRepo]) {
        if (rRoot && !/[\r\n\0]/.test(rRoot)) {
          const absRepo = resolve(rRoot);
          const realOrAncRepo = resolveWithExistingAncestorRealpath(absRepo);
          addSeatbeltDeny(join(absRepo, '.booster'));
          addSeatbeltDeny(join(absRepo, '.worktrees', '.agb_home_stash'));
          addSeatbeltDeny(join(realOrAncRepo, '.booster'));
          addSeatbeltDeny(join(realOrAncRepo, '.worktrees', '.agb_home_stash'));
          for (const candRepo of [absRepo, realOrAncRepo]) {
            if (
              candRepo !== allowedDir &&
              candRepo !== realAllowedDir &&
              (allowedDir.startsWith(candRepo + sep) || realAllowedDir.startsWith(candRepo + sep))
            ) {
              enclosingRepoCandidates.add(candRepo);
            }
          }
        }
      }
      if (unbundledSeatbelt) {
        for (const rawCustomHoldout of [effectiveEnv?.AGB_HOLDOUT_DIR, process.env?.AGB_HOLDOUT_DIR]) {
          if (typeof rawCustomHoldout === 'string' && rawCustomHoldout.trim() && !/[\r\n\0]/.test(rawCustomHoldout)) {
            addSeatbeltDeny(rawCustomHoldout.trim());
          }
        }
      }
      const seatbeltUnlinkAncestors = new Set();
      for (const pRoot of [allowedDir, realAllowedDir, ...enclosingRepoCandidates, ...seatbeltHoldoutDenyPaths]) {
        if (!pRoot || /[\r\n\0]/.test(pRoot)) continue;
        let curAnc = dirname(pRoot);
        while (curAnc && curAnc !== '/' && curAnc !== dirname(curAnc)) {
          seatbeltUnlinkAncestors.add(curAnc);
          curAnc = dirname(curAnc);
        }
      }
      const extraAncestorUnlinkDenies = [...seatbeltUnlinkAncestors]
        .filter((p) => !/[\r\n\0]/.test(p))
        .map((p) => `\n(deny file-write-unlink (literal "${escSbpl(p)}"))`)
        .join('');
      const extraHoldoutDenies =
        extraAncestorUnlinkDenies +
        [...seatbeltHoldoutDenyPaths]
          .filter((p) => !/[\r\n\0]/.test(p))
          .map((p) => `\n(deny file-read* (subpath "${escSbpl(p)}"))\n(deny file-write* (subpath "${escSbpl(p)}"))`)
          .join('');

      let seatbeltEnclosingRepoGuard = '';
      if (enclosingRepoCandidates.size > 0) {
        for (const encRepoPath of enclosingRepoCandidates) {
          seatbeltEnclosingRepoGuard += `\n(deny file-write* (subpath "${escSbpl(encRepoPath)}"))`;
        }
        seatbeltEnclosingRepoGuard += `\n(allow file-write* (subpath "${escapedAllowedDir}"))\n(allow file-write* (subpath "${escapedRealAllowedDir}"))`;
        const testStateDir = env?.FAKE_STATE_DIR || process.env.FAKE_STATE_DIR;
        if (testStateDir && isTestExecution(effectiveEnv) && existsSync(testStateDir) && !/[\r\n\0]/.test(testStateDir)) {
          try {
            const realTestStateDir = realpathSync(testStateDir);
            const rel = relative(canonicalTmp, realTestStateDir);
            if (!rel.startsWith('..') && !isAbsolute(rel)) {
              seatbeltEnclosingRepoGuard += `\n(allow file-write* (subpath "${escSbpl(realTestStateDir)}"))`;
            }
          } catch {}
        }
      }

      const seatbeltProfile = `(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (subpath "${escapedAllowedDir}"))\n(allow file-write* (subpath "${escapedRealAllowedDir}"))\n(allow file-write* (subpath "/private/tmp"))\n(allow file-write* (subpath "/tmp"))\n(allow file-write* (subpath "/private/var/folders"))\n(allow file-write* (subpath "${escapedCanonicalTmp}"))${seatbeltEnclosingRepoGuard}\n(allow file-write* (regex #"^/dev/(null|zero|dtracehelper|tty|ptmx|ttys[0-9]+)"))${extraReadPaths}${extraGitPaths}\n(deny file-write* (subpath "${escapedAllowedDir}/node_modules"))\n(deny file-write* (subpath "${escapedRealAllowedDir}/node_modules"))\n(deny file-write* (subpath "${escapedAllowedDir}/.adlc"))\n(deny file-write* (subpath "${escapedRealAllowedDir}/.adlc"))\n(allow file-write* (subpath "${escapedAllowedDir}/.adlc/leases"))\n(allow file-write* (subpath "${escapedRealAllowedDir}/.adlc/leases"))\n(deny file-read* (subpath "${escapedHome}/.ssh"))\n(deny file-read* (subpath "${escapedHome}/.aws"))\n(deny file-read* (subpath "${escapedHome}/.gnupg"))\n(deny file-read* (subpath "${escapedHome}/.npmrc"))\n(deny file-read* (subpath "${escapedHome}/.pypirc"))\n(deny file-read* (subpath "${escapedHome}/.netrc"))\n(deny file-read* (subpath "${escapedHome}/.git-credentials"))\n(deny file-read* (subpath "${escapedAllowedDir}/.npmrc"))\n(deny file-read* (subpath "${escapedAllowedDir}/.pypirc"))\n(deny file-read* (subpath "${escapedAllowedDir}/.netrc"))\n(deny file-read* (subpath "${escapedAllowedDir}/.git-credentials"))\n(deny file-read* (subpath "${escapedAllowedDir}/.ssh"))\n(deny file-read* (subpath "${escapedAllowedDir}/.aws"))\n(deny file-read* (subpath "${escapedAllowedDir}/.gnupg"))\n(deny file-read* (subpath "${escapedRealAllowedDir}/.npmrc"))\n(deny file-read* (subpath "${escapedRealAllowedDir}/.pypirc"))\n(deny file-read* (subpath "${escapedRealAllowedDir}/.netrc"))\n(deny file-read* (subpath "${escapedRealAllowedDir}/.git-credentials"))\n(deny file-read* (subpath "${escapedRealAllowedDir}/.ssh"))\n(deny file-read* (subpath "${escapedRealAllowedDir}/.aws"))\n(deny file-read* (subpath "${escapedRealAllowedDir}/.gnupg"))${extraHoldoutDenies}`;
      // Outer sandbox-exec already enforces the Seatbelt SBPL profile (including
      // worktree-only write confinement and credential read denials; outbound network
      // remains enabled so agy can reach its LLM backend). Omit nested `--sandbox`
      // because Darwin sandbox_init() rejects nested Seatbelt profiles with EPERM.
      const innerSeatbeltArgs = args.filter((a) => a !== '--sandbox');
      launchBin = 'sandbox-exec';
      launchArgs = ['-p', seatbeltProfile, resolvedAgyCandidate, ...innerSeatbeltArgs];
    } else {
      return fail(`Kernel containment floor unavailable: mechanism '${containmentCheck.mechanism}' cannot be attached to subprocess directly`);
    }
  }
}

  return { ok: true, launchBin, launchArgs, stagedBuilderHome, verifiedBypass, cleanup };
}

export async function runAgy({
  model,
  prompt,
  cwd,
  sandbox = false,
  timeout = '10m',
  maxTimeout,
  eventProgressTimeout,
  logFile,
  bin,
  env,
  project,
  conversation,
  strike = 0,
  role,
  outputFormat,
  jsonSchema,
  repo,
  rails,
  ticketId,
  token,
  containment = true,
  sanitizeEnv = false,
  onSpawn,
  onStep,
  worker,
  disableSlashCommands,
  settings,
  useRoleSettings = false,
  allowReadTools = false,
  effort,
  platform = process.platform,
}) {
  if (!model || !prompt) throw new Error('runAgy: model and prompt are required');
  cwd = typeof cwd === 'string' && Boolean(cwd.trim()) ? cwd : undefined;
  const resolvedModel = resolveModelSlug(model);
  const isBundled = typeof __AGB_BUNDLED__ !== 'undefined' && Boolean(__AGB_BUNDLED__);
  const effectiveCallEnv = env ? { ...process.env, ...env } : process.env;
  const userHome = resolveUserHome({ env: effectiveCallEnv, bundled: isBundled });
  // Bundled CLI builds ignore per-call opts.env.AGB_AGY_BIN overrides while honoring host process.env.AGB_AGY_BIN
  // (matching lib/pools.mjs; effectiveCallEnv already inherits process.env unless explicitly overridden).
  const envAgyBin = isBundled ? process.env.AGB_AGY_BIN : effectiveCallEnv.AGB_AGY_BIN;
  const agyBin = bin ?? (envAgyBin || resolveAgyBinary(userHome) || 'agy');
  const effectiveTimeout = outputFormat === 'stream-json' && (!timeout || timeout === '0') ? '0' : timeout;
  // Probed `agy 1.5.9 --help`:
  //   --input-format  Input format for print mode (text, stream-json) (default text)
  // Passing `--input-format text` without inline `--print <arg>` runs `agy` in headless
  // print mode reading the full prompt from stdin, avoiding Linux MAX_ARG_STRLEN (131 KiB) E2BIG.
  const pipePromptViaStdin = Buffer.byteLength(prompt, 'utf8') > MAX_ARGV_PROMPT_BYTES;
  const args = pipePromptViaStdin
    ? ['--input-format', 'text', '--print-timeout', effectiveTimeout, '--model', resolvedModel]
    : ['--print', prompt, '--print-timeout', effectiveTimeout, '--model', resolvedModel];
  if (disableSlashCommands !== false) {
    args.push('--disable-slash-commands');
  }
  if (typeof conversation === 'string' && conversation.trim()) {
    args.push('--conversation', conversation.trim());
  }
  if (outputFormat) {
    args.push('--output-format', outputFormat);
  }
  if (jsonSchema) {
    args.push('--json-schema', typeof jsonSchema === 'string' ? jsonSchema : JSON.stringify(jsonSchema));
  }
  if (project) {
    args.push('--project', project);
    args.push('--add-dir', cwd ?? '.');
  }
  if (typeof effort === 'string' && effort.trim()) {
    args.push('--effort', effort.trim());
  }
  const isBuilder = role === 'builder';
  const effectiveRepoRoot = repo ?? cwd ?? null;
  const hasCodegraph = shouldProjectCodegraphMcp(effectiveRepoRoot, env ? { ...process.env, ...env } : process.env);
  const allowCodegraph = hasCodegraph;
  const effectiveSettings =
    settings !== undefined
      ? settings
      : useRoleSettings
      ? buildRoleSettingsProfile(role, { hasCodegraph, rails, allowReadTools })
      : null;
  if (effectiveSettings) {
    args.push(
      '--settings',
      typeof effectiveSettings === 'string'
        ? effectiveSettings
        : JSON.stringify(effectiveSettings)
    );
  }

  let stagedBuilderHome = null;
  let launchBin = agyBin;
  let launchArgs = args;
  let cleanupContainment = null;
  const systemdUnit = null;
  if (isBuilder) {
    const prepared = await prepareBuilderContainment({
      agyBin,
      args,
      cwd,
      repo,
      sandbox,
      containment,
      env,
      userHome,
      allowCodegraph,
      platform,
    });
    if (!prepared.ok) {
      return { ok: false, output: '', ms: 0, error: prepared.error, kind: prepared.kind };
    }
    ({ launchBin, launchArgs, stagedBuilderHome } = prepared);
    cleanupContainment = prepared.cleanup;
  } else if (sandbox) {
    launchArgs = [...args, '--sandbox'];
  }

  const workerTicket = typeof worker?.ticket === 'string' ? worker.ticket.trim() : '';
  let readonlyHome = null;
  let readonlyCleanup = null;
  if (!isBuilder && !workerTicket) {
    try {
      const stagedRo = stageReadonlyGeminiHome(userHome, {
        platform,
        allowCodegraph,
        repoRoot: effectiveRepoRoot,
      });
      readonlyHome = stagedRo.agbHome;
      readonlyCleanup = stagedRo.cleanup;
    } catch (err) {
      return {
        ok: false,
        output: '',
        ms: 0,
        error: `Readonly Gemini home staging failed: ${err?.message ?? err}`,
        kind: 'containment_unavailable',
      };
    }
  }

  try {
  return await new Promise((resolve) => {
    const t0 = Date.now();
    let spawnEnv;
    try {
      spawnEnv = buildSpawnEnv({
        processEnv: process.env,
        env,
        cwd,
        repo,
        repoRoot: effectiveRepoRoot,
        role,
        isBuilder,
        sanitizeEnv,
        worker,
        userHome,
        readonlyHome,
        builderHome: stagedBuilderHome,
        platform,
      });
    } catch (envErr) {
      resolve({
        ok: false,
        output: '',
        ms: 0,
        error: String(envErr?.message ?? envErr),
        kind: 'containment_unavailable',
      });
      return;
    }

    const spawnOpts = { cwd, stdio: [pipePromptViaStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], env: spawnEnv };
    if (process.platform !== 'win32') {
      spawnOpts.detached = true;
    }
    let p = null;
    let syncSpawnErr = null;
    try {
      p = spawn(launchBin, launchArgs, spawnOpts);
    } catch (spawnErr) {
      syncSpawnErr = spawnErr;
    }
    if (p?.stdin) {
      p.stdin.on('error', () => {});
      p.stdin.end(prompt, 'utf8');
    }
    const originalPid = p?.pid ?? null;
    const originalStartTime = originalPid ? getProcessStartTime(originalPid) : null;
    if (typeof onSpawn === 'function' && p) {
      try { onSpawn(p); } catch {}
    }
    let out = '';
    let err = '';
    let resolved = false;

    // Streaming state
    let currentLineBuffer = Buffer.alloc(0);
    let totalBytes = 0;
    let consecutiveGarbageBytes = 0;
    const events = [];
    let terminalResult = null;
    let extractedConversationId = null;
    let killReason = null;
    let childKilled = false;
    const recordKillReason = (reason) => {
      if (!killReason) {
        killReason = reason;
      }
    };

    const killProcessTree = (sig = 'SIGTERM') => {
      try {
        if (systemdUnit) {
          try {
            execFileSync('systemctl', ['--user', 'stop', systemdUnit], { stdio: 'ignore', timeout: 5000 });
          } catch {}
        }
        if (!isChildUnreaped(p)) return;
        if (originalPid && isProcessAlive(originalPid, originalStartTime)) {
          if (process.platform === 'win32') {
            try { execFileSync('taskkill', ['/pid', String(originalPid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
          } else {
            try { process.kill(-originalPid, sig); } catch {}
            try {
              const pids = execFileSync('pgrep', ['-P', String(originalPid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/);
              for (const pidStr of pids) {
                const subPid = Number(pidStr);
                if (subPid) {
                  try { process.kill(subPid, sig); } catch {}
                }
              }
            } catch {}
          }
        }
        p.kill(sig);
      } catch {}
    };

    let delayedKillTimer = null;
    const terminateTree = () => {
      if (childKilled) return;
      childKilled = true;
      killProcessTree('SIGTERM');
      delayedKillTimer = setTimeout(() => {
        killProcessTree('SIGKILL');
      }, 10_000);
      delayedKillTimer.unref?.();
    };

    const maxTimeoutMs = parseTimeoutMs(maxTimeout ?? process.env.AGB_BUILD_MAX_TIMEOUT ?? '30m');
    const eventProgressTimeoutMs = parseTimeoutMs(eventProgressTimeout ?? process.env.AGB_EVENT_PROGRESS_TIMEOUT ?? '5m');

    let eventProgressTimer = null;
    const resetEventProgressTimer = () => {
      if (eventProgressTimer) clearTimeout(eventProgressTimer);
      eventProgressTimer = setTimeout(() => {
        if (resolved) return;
        recordKillReason({ kind: 'timeout', error: 'event progress watchdog timed out' });
        terminateTree();
      }, eventProgressTimeoutMs);
      eventProgressTimer.unref?.();
    };

    let maxWallClockTimer = null;
    maxWallClockTimer = setTimeout(() => {
      if (resolved) return;
      recordKillReason({ kind: 'timeout', error: 'orchestrator wall-clock ceiling exceeded' });
      terminateTree();
      if (!out.includes('Error: timed out waiting for response')) {
        out = (out ? out + '\n' : '') + 'Error: timed out waiting for response.';
      }
    }, maxTimeoutMs);
    maxWallClockTimer.unref?.();

    const timeoutMs = parseTimeoutMs(timeout);
    let timer = null;
    if (timeoutMs > 0) {
      const killGraceMs = process.env.AGB_KILL_GRACE_MS ? parseInt(process.env.AGB_KILL_GRACE_MS, 10) : 15_000;
      timer = setTimeout(() => {
        if (resolved) return;
        recordKillReason({ kind: 'timeout', error: outputFormat === 'stream-json' ? 'stream-timeout' : 'print-timeout' });
        terminateTree();
        if (!out.includes('Error: timed out waiting for response')) {
          out = (out ? out + '\n' : '') + 'Error: timed out waiting for response.';
        }
      }, timeoutMs + killGraceMs);
      timer.unref?.();
    }

    if (outputFormat === 'stream-json') {
      resetEventProgressTimer();
    }

    const captureEventConversationId = (ev) => {
      const candidateConvId =
        (typeof ev.conversation_id === 'string' && ev.conversation_id.trim()) ||
        (typeof ev.init?.conversation_id === 'string' && ev.init.conversation_id.trim()) ||
        (typeof ev.step_update?.conversation_id === 'string' && ev.step_update.conversation_id.trim()) ||
        (typeof ev.result?.conversation_id === 'string' && ev.result.conversation_id.trim()) ||
        null;
      if (candidateConvId) {
        extractedConversationId = candidateConvId;
      }
    };

    const emitStepUpdate = (parsed) => {
      if (typeof onStep !== 'function' || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      const su =
        parsed.event === 'step_update' && parsed.step_update && typeof parsed.step_update === 'object'
          ? parsed.step_update
          : parsed.type === 'step_update'
          ? parsed
          : parsed.step && typeof parsed.step === 'object'
          ? parsed.step
          : null;
      if (!su) return;
      const toolName = String(su.tool_name ?? su.tool_info?.name ?? su.name ?? su.step_type ?? 'step');
      const summary = String(
        su.summary ??
          su.tool_summary ??
          su.tool_info?.parameters?.toolSummary ??
          su.tool_info?.parameters?.CommandLine ??
          su.tool_info?.parameters?.Path ??
          su.tool_info?.parameters?.TargetFile ??
          su.message ??
          su.status ??
          su.state ??
          su.action ??
          ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240);
      try {
        onStep({ ts: new Date().toISOString(), toolName, summary, raw: parsed });
      } catch {}
    };

    const normalizeNestedStreamEvent = (ev) => {
      if (ev.event === 'init') {
        events.push(ev);
        return true;
      }
      if (ev.event === 'step_update') {
        const normStep = {
          ...(ev.step_update && typeof ev.step_update === 'object' ? ev.step_update : {}),
          ...ev,
          type: 'step_update',
        };
        events.push(normStep);
        return true;
      }
      if (ev.event === 'result' && ev.result && (ev.result.status === 'SUCCESS' || ev.result.status === 'ERROR')) {
        const normResult = {
          ...ev.result,
          type: 'result',
          exit_code: typeof ev.result.exit_code === 'number' ? ev.result.exit_code : (ev.result.status === 'SUCCESS' ? 0 : 1),
        };
        if (!terminalResult) {
          terminalResult = normResult;
          events.push(normResult);
        } else {
          console.warn('[agb] Warning: duplicate terminal result event received; first result wins');
        }
        return true;
      }
      return false;
    };

    const flushStreamBuffer = () => {
      if (killReason) return;
      if (outputFormat === 'stream-json' && currentLineBuffer.length > 0) {
        if (currentLineBuffer.length > MAX_STREAM_LINE_BYTES) {
          recordKillReason({ kind: 'stream_overflow', error: 'stream line exceeded 1MB limit' });
          terminateTree();
          return;
        }
        const lineStr = currentLineBuffer.toString('utf8').trim();
        currentLineBuffer = Buffer.alloc(0);
        if (lineStr) {
          let validEvent = false;
          try {
            const ev = JSON.parse(lineStr);
            if (ev && typeof ev === 'object' && ev.type) {
              if (ev.type === 'step_update' && typeof ev.step === 'number' && typeof ev.action === 'string') {
                validEvent = true;
                events.push(ev);
              } else if (ev.type === 'heartbeat' && typeof ev.timestamp === 'number') {
                validEvent = true;
                events.push(ev);
              } else if (ev.type === 'result' && (ev.status === 'SUCCESS' || ev.status === 'ERROR') && typeof ev.exit_code === 'number') {
                validEvent = true;
                if (!terminalResult) {
                  terminalResult = ev;
                  events.push(ev);
                }
              }
            } else if (ev && typeof ev === 'object' && ev.event) {
              validEvent = normalizeNestedStreamEvent(ev);
            }
            emitStepUpdate(ev);
            if (validEvent) captureEventConversationId(ev);
          } catch {}

          if (validEvent) {
            consecutiveGarbageBytes = 0;
            resetEventProgressTimer();
          } else {
            consecutiveGarbageBytes += Buffer.byteLength(lineStr);
            if (consecutiveGarbageBytes > MAX_CONSECUTIVE_GARBAGE_BYTES) {
              recordKillReason({ kind: 'stream_corruption', error: 'exceeded 5MB consecutive garbage without valid stream event' });
              terminateTree();
            }
          }
        }
      }
    };

    const finish = async (code, signal, spawnError) => {
      if (resolved) return;
      resolved = true;
      flushStreamBuffer();
      if (timer) clearTimeout(timer);
      if (eventProgressTimer) clearTimeout(eventProgressTimer);
      if (maxWallClockTimer) clearTimeout(maxWallClockTimer);
      if (delayedKillTimer) {
        clearTimeout(delayedKillTimer);
        delayedKillTimer = null;
      }
      if (cleanupContainment) {
        cleanupContainment();
        cleanupContainment = null;
      }
      const ms = Date.now() - t0;
      let envelope = null;
      let jsonValid = true;
      let jsonParseMsg = null;
      if (outputFormat === 'json') {
        try {
          const parsedEnvelope = JSON.parse(out);
          if (parsedEnvelope && typeof parsedEnvelope === 'object') envelope = parsedEnvelope;
        } catch (e) {
          jsonValid = false;
          jsonParseMsg = `Invalid JSON structured output: ${e.message}`;
        }
      }
      // agy < 1.5.0 reports a print timeout only as a sentinel line on stdout
      // (exit 0); keep honoring it for the json format as well as text.
      const legacyJsonTimeout = outputFormat === 'json' && isAgyTimeout(out);
      const hasStepActivity = events.some((e) => e?.type === 'step_update' || e?.event === 'step_update');
      const classified = classifyAgyOutcome({
        outputFormat: outputFormat ?? 'text',
        killReason,
        spawnError,
        code,
        signal,
        terminalResult,
        envelope,
        jsonValid,
        schemaErrorMsg: jsonParseMsg,
        finishedReason: legacyJsonTimeout ? 'print_timeout' : undefined,
        out,
        err,
        legacyPre150: true,
        requestedModel: resolvedModel,
        requestedConversation: conversation ? String(conversation).trim() : null,
        executedTurns: hasStepActivity,
      });
      let kind = classified.kind;
      let errorMsg = classified.error;

      let ok = kind === null;
      let result = { ok, output: out, ms, error: errorMsg, kind, conversationId: extractedConversationId, rateLimited: Boolean(classified.rateLimited) };
      if (envelope && (ok || kind === 'envelope_error')) {
        result.envelope = envelope;
      }
      if (outputFormat === 'stream-json') {
        result.events = events;
        result.terminalResult = terminalResult;
      }
      if (ok && outputFormat === 'json') {
        try {
          const parsed = JSON.parse(out);
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed?.conversation_id === 'string' && parsed.conversation_id.trim()) {
              extractedConversationId = parsed.conversation_id.trim();
            }
            result.envelope = parsed;
            const statusStr = typeof parsed.status === 'string' ? parsed.status.toLowerCase() : '';
            if (statusStr === 'error' || statusStr === 'failed') {
              ok = false;
              kind = 'envelope_error';
              errorMsg = `agy returned error status in JSON envelope: ${parsed.status}${parsed.error || parsed.response ? ` (${parsed.error || parsed.response})` : ''}`;
              result = { ok, output: out, ms, error: errorMsg, kind, envelope: parsed, conversationId: extractedConversationId };
            } else if (jsonSchema) {
              const schemaObj = typeof jsonSchema === 'string' ? JSON.parse(jsonSchema) : jsonSchema;
              let structured = parsed.structured_output;
              if (structured === undefined || structured === null) {
                if (
                  parsed.status !== undefined ||
                  parsed.type === 'result' ||
                  parsed.response !== undefined ||
                  parsed.error !== undefined
                ) {
                  ok = false;
                  kind = 'missing_structured_output';
                  errorMsg = 'agy JSON response envelope missing required structured_output';
                  result = { ok, output: out, ms, error: errorMsg, kind, envelope: parsed, conversationId: extractedConversationId };
                } else {
                  structured = parsed;
                }
              }
              if (ok) {
                if (typeof structured === 'string') {
                  try {
                    structured = JSON.parse(structured);
                  } catch (e) {
                    ok = false;
                    kind = 'schema_violation';
                    errorMsg = `structured_output is invalid JSON: ${e.message}`;
                    result = { ok, output: out, ms, error: errorMsg, kind, envelope: parsed, conversationId: extractedConversationId };
                  }
                }
                if (ok) {
                  const validation = validateJsonSchema(structured, schemaObj);
                  if (!validation.valid) {
                    ok = false;
                    kind = 'schema_violation';
                    errorMsg = `structured output violates schema: ${validation.errors.join('; ')}`;
                    result = { ok, output: out, ms, error: errorMsg, kind, envelope: parsed, conversationId: extractedConversationId };
                  } else {
                    result.data = structured;
                  }
                }
              }
            } else {
              let structured = parsed.structured_output !== undefined
                ? parsed.structured_output
                : (parsed.response !== undefined ? parsed.response : parsed);
              if (typeof structured === 'string') {
                try { structured = JSON.parse(structured); } catch {}
              }
              result.data = structured;
            }
          } else {
            // Primitive parsed JSON (number, boolean, string, etc.)
            if (jsonSchema) {
              const schemaObj = typeof jsonSchema === 'string' ? JSON.parse(jsonSchema) : jsonSchema;
              const validation = validateJsonSchema(parsed, schemaObj);
              if (!validation.valid) {
                ok = false;
                kind = 'schema_violation';
                errorMsg = `structured output violates schema: ${validation.errors.join('; ')}`;
                result = { ok, output: out, ms, error: errorMsg, kind, conversationId: extractedConversationId };
              } else {
                result.data = parsed;
              }
            } else {
              result.data = parsed;
            }
          }
        } catch (e) {
          ok = false;
          kind = 'schema_violation';
          errorMsg = `Invalid JSON structured output: ${e.message}`;
          result = { ok, output: out, ms, error: errorMsg, kind, conversationId: extractedConversationId };
        }
      }

      const extractedTelemetry = extractNormalizedTokenTelemetry(
        terminalResult ?? result.envelope ?? envelope
      );
      if (extractedTelemetry) {
        result.telemetry = extractedTelemetry;
      }
      result.conversationId = extractedConversationId;
      result.rateLimited = Boolean(classified.rateLimited);
      if (logFile) {
        mkdirSync(dirname(logFile), { recursive: true, mode: 0o700 });
        const record = {
          ts: new Date().toISOString(), model, cwd, strike, ms, prompt, output: out, ok, role,
        };
        if (extractedConversationId !== null) {
          record.conversationId = extractedConversationId;
        }
        if (!ok) {
          record.kind = kind;
          record.error = result.error;
        }
        await appendFile(logFile, JSON.stringify(record) + '\n', { mode: 0o600 });
      }
      resolve(result);
    };

    if (syncSpawnErr) {
      void finish(null, null, syncSpawnErr);
      return;
    }

    p.stdout.on('data', (d) => {
      if (killReason) return;
      const chunk = Buffer.isBuffer(d) ? d : Buffer.from(d);
      out += d;

      if (outputFormat === 'stream-json') {
        totalBytes += chunk.length;
        if (totalBytes > MAX_STREAM_TOTAL_BYTES) {
          recordKillReason({ kind: 'stream_overflow', error: 'total stream size exceeded 50MB limit' });
          terminateTree();
          return;
        }

        currentLineBuffer = Buffer.concat([currentLineBuffer, chunk]);

        let newlineIndex;
        while ((newlineIndex = currentLineBuffer.indexOf(0x0a)) !== -1) {
          const lineBuf = currentLineBuffer.subarray(0, newlineIndex);
          currentLineBuffer = currentLineBuffer.subarray(newlineIndex + 1);

          if (lineBuf.length > MAX_STREAM_LINE_BYTES) {
            recordKillReason({ kind: 'stream_overflow', error: 'stream line exceeded 1MB limit' });
            terminateTree();
            return;
          }

          const lineStr = lineBuf.toString('utf8').trim();
          if (!lineStr) continue;

          let validEvent = false;
          try {
            const ev = JSON.parse(lineStr);
            if (ev && typeof ev === 'object' && ev.type) {
              if (ev.type === 'step_update' && typeof ev.step === 'number' && typeof ev.action === 'string') {
                validEvent = true;
                events.push(ev);
              } else if (ev.type === 'heartbeat' && typeof ev.timestamp === 'number') {
                validEvent = true;
                events.push(ev);
              } else if (ev.type === 'result' && (ev.status === 'SUCCESS' || ev.status === 'ERROR') && typeof ev.exit_code === 'number') {
                validEvent = true;
                if (!terminalResult) {
                  terminalResult = ev;
                  events.push(ev);
                } else {
                  console.warn('[agb] Warning: duplicate terminal result event received; first result wins');
                }
              }
            } else if (ev && typeof ev === 'object' && ev.event) {
              validEvent = normalizeNestedStreamEvent(ev);
            }
            emitStepUpdate(ev);
            if (validEvent) captureEventConversationId(ev);
          } catch {}

          if (validEvent) {
            consecutiveGarbageBytes = 0;
            resetEventProgressTimer();
          } else {
            consecutiveGarbageBytes += Buffer.byteLength(lineStr);
            if (consecutiveGarbageBytes > MAX_CONSECUTIVE_GARBAGE_BYTES) {
              recordKillReason({ kind: 'stream_corruption', error: 'exceeded 5MB consecutive garbage without valid stream event' });
              terminateTree();
              return;
            }
          }
        }

        if (currentLineBuffer.length > MAX_STREAM_LINE_BYTES) {
          recordKillReason({ kind: 'stream_overflow', error: 'stream line exceeded 1MB limit' });
          terminateTree();
          return;
        }
      }
    });

    let stdoutEnded = false;
    let pendingExit = null;

    const maybeFinish = () => {
      if (pendingExit && stdoutEnded) {
        finish(pendingExit.code, pendingExit.signal, pendingExit.err);
      }
    };

    p.stdout.on('end', () => {
      stdoutEnded = true;
      flushStreamBuffer();
      maybeFinish();
    });

    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => {
      pendingExit = { code: null, signal: null, err: e };
      stdoutEnded = true;
      maybeFinish();
    });
    p.on('close', (code, signal) => {
      pendingExit = { code, signal, err: null };
      flushStreamBuffer();
      if (stdoutEnded) {
        maybeFinish();
      } else {
        setTimeout(() => {
          if (!stdoutEnded) {
            stdoutEnded = true;
            flushStreamBuffer();
            maybeFinish();
          }
        }, 1000).unref?.();
      }
    });
  });
  } finally {
    if (cleanupContainment) {
      try { cleanupContainment(); } catch {}
      cleanupContainment = null;
    }
    if (readonlyCleanup) {
      try { readonlyCleanup(); } catch {}
      readonlyCleanup = null;
    }
  }
}
