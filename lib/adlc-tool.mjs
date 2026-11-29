// Shared executor for ADLC CLI tools across call sites (#20).
// Encapsulates authenticated binary invocation, timeout/buffer configuration,
// and exit-2 gate-failure JSON recovery.

import { execFileAuthenticatedAdlc } from './adlc-bridge.mjs';

const SENSITIVE_ADLC_ENV_RE =
  /(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PRIVATE_KEY|^AWS_SECRET_ACCESS_KEY$|^AWS_SESSION_TOKEN$|^GITHUB_TOKEN$|^GH_TOKEN$|^NPM_TOKEN$|^ANTHROPIC_API_KEY$|^OPENAI_API_KEY$|^GEMINI_API_KEY$|^GOOGLE_API_KEY$)/i;

/**
 * Scrub credential/API keys from deterministic 0-LLM ADLC tool invocations while
 * pinning `GIT_NO_REPLACE_OBJECTS=yes`.
 */
export function scrubDeterministicAdlcEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (!SENSITIVE_ADLC_ENV_RE.test(k)) {
      out[k] = v;
    }
  }
  out.GIT_NO_REPLACE_OBJECTS = 'yes';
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
} = {}) {
  const childEnv =
    tool === 'consensus-fix' || tool === 'review-calibration'
      ? { ...process.env, GIT_NO_REPLACE_OBJECTS: 'yes' }
      : scrubDeterministicAdlcEnv(process.env);
  let res;
  try {
    res = await execFileAuthenticatedAdlc(
      adlcBin,
      [tool, ...args],
      { cwd, timeout: timeoutMs, maxBuffer, env: childEnv },
      { repo: repo ?? cwd, wrapCommand },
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
