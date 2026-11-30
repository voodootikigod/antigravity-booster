// Shared executor for ADLC CLI tools across call sites (#20).
// Encapsulates authenticated binary invocation, timeout/buffer configuration,
// and exit-2 gate-failure JSON recovery.

import { execFileAuthenticatedAdlc } from './adlc-bridge.mjs';

const SAFE_ADLC_ENV_ALLOWLIST = new Set([
  'AGB_ALLOW_CUSTOM_ADLC_CLI',
  'AGB_ALLOW_SYSTEM_ADLC',
  'AGB_DEV_ALLOW_UNVERIFIED_PLUGIN',
  'ADLC_P4_ENFORCEMENT',
]);

const SENSITIVE_ADLC_ENV_RE =
  /KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE|CERT|(?:_URL|_URI|_DSN)$|^(?:NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|AGB_HOLDOUT_DIR)$/i;

const ALLOWED_LLM_TOOL_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
];

export function isSensitiveGateEnvKey(key) {
  return typeof key === 'string' && !SAFE_ADLC_ENV_ALLOWLIST.has(key) && SENSITIVE_ADLC_ENV_RE.test(key);
}

/**
 * Scrub credential/API/signing keys from deterministic 0-LLM ADLC tool invocations while
 * pinning `GIT_NO_REPLACE_OBJECTS=yes`.
 */
export function scrubDeterministicAdlcEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (!isSensitiveGateEnvKey(k)) {
      out[k] = v;
    }
  }
  out.GIT_NO_REPLACE_OBJECTS = 'yes';
  return out;
}

/**
 * Scrub non-LLM host secrets (`ADLC_ADMIN_KEY`, `ADLC_MANIFEST_KEY`, `GITHUB_TOKEN`, AWS keys, DB URLs)
 * while preserving only LLM provider keys required by `consensus-fix` / `review-calibration`.
 */
export function scrubLlmAdlcEnv(baseEnv = process.env) {
  const out = scrubDeterministicAdlcEnv(baseEnv);
  for (const k of ALLOWED_LLM_TOOL_ENV_KEYS) {
    if (baseEnv[k] !== undefined) {
      out[k] = baseEnv[k];
    }
  }
  return out;
}

/**
 * Execute an adlc tool subcommand with authenticated binary verification and JSON parsing.
 *
 * @param {object} options
 * @param {string} options.tool - The adlc subcommand to invoke (e.g. 'model-router', 'merge-forecast')
 * @param {string[]} [options.args=[]] - Additional CLI arguments
 * @param {string} [options.cwd] - Working directory for the child process
 * @param {number} [options.timeoutMs=30000] - Execution timeout in milliseconds
 * @param {number} [options.maxBuffer=10485760] - Max stdout/stderr buffer (defaults to 10MB)
 * @param {string} [options.adlcBin] - Explicit adlc binary path candidate
 * @param {string} [options.repo] - Target repository root for authentication (defaults to cwd)
 * @param {Function|null} [options.wrapCommand=null] - Optional command wrapper (e.g. OS sandbox)
 * @returns {Promise<{ ok: boolean, exitCode: number, parsed?: any, stdout: string, error?: string, unparseable?: boolean }>}
 */
export async function runAdlcTool({
  tool,
  args = [],
  cwd,
  timeoutMs = 30_000,
  maxBuffer = 10 * 1024 * 1024,
  adlcBin,
  repo,
  wrapCommand = null,
  env = process.env,
} = {}) {
  const effectiveEnv = env ? { ...process.env, ...env } : process.env;
  const childEnv =
    tool === 'consensus-fix' || tool === 'review-calibration'
      ? scrubLlmAdlcEnv(effectiveEnv)
      : scrubDeterministicAdlcEnv(effectiveEnv);
  let res;
  try {
    res = await execFileAuthenticatedAdlc(
      adlcBin,
      [tool, ...args],
      { cwd, timeout: timeoutMs, maxBuffer, env: childEnv },
      { repo: repo ?? cwd, env: effectiveEnv, wrapCommand },
    );
  } catch (err) {
    if (err?.stdout && !err.killed && !err.signal && Number.isInteger(err.code)) {
      try {
        const parsed = JSON.parse(err.stdout);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return {
            ok: true,
            exitCode: err.code ?? 2,
            parsed,
            stdout: err.stdout,
          };
        }
      } catch {
        // err.stdout is present but unparseable JSON — fall through to operational failure
      }
    }
    return {
      ok: false,
      exitCode: err?.code ?? 1,
      error: err?.message ?? String(err),
      unparseable: Boolean(err?.stdout),
      stdout: err?.stdout ?? '',
    };
  }

  const stdout = res?.stdout ?? '';
  try {
    const parsed = JSON.parse(stdout);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected JSON object');
    }
    return {
      ok: true,
      exitCode: 0,
      parsed,
      stdout,
    };
  } catch (parseErr) {
    return {
      ok: false,
      exitCode: 0,
      error: 'unparseable ' + tool + ' output: ' + parseErr.message,
      unparseable: true,
      stdout,
    };
  }
}
