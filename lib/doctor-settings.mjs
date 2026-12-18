import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isValidPermissionRule } from './role-settings.mjs';

export function stripJsonc(raw) {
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

const MAX_JSON_CONFIG_BYTES = 1024 * 1024;
const INLINE_NONZERO_EXIT_RE = /\bexit\s+[1-9]\d*\b/;

export function readSafeJsonConfigFile(filePath, label, ancestorDirs = [], fsConstants = constants) {
  for (const anc of ancestorDirs) {
    try {
      if (lstatSync(anc.path).isSymbolicLink()) {
        return { status: 'error', code: 'dir_symlink', detail: `${anc.label} is a symbolic link` };
      }
    } catch (err) {
      if (err.code === 'ENOENT') return { status: 'absent' };
      return { status: 'error', code: 'unreadable', message: err.message, detail: `unreadable ${label}: ${err.message}` };
    }
  }

  let fd;
  try {
    if (!fsConstants.O_NOFOLLOW && lstatSync(filePath).isSymbolicLink()) {
      return { status: 'error', code: 'symlink', detail: `${label} is a symbolic link` };
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { status: 'error', code: 'not_regular', detail: `${label} is not a regular file` };
    }
    if (st.size > MAX_JSON_CONFIG_BYTES) {
      return { status: 'error', code: 'too_large', detail: `${label} exceeds 1MB limit` };
    }
    const buf = Buffer.allocUnsafe(MAX_JSON_CONFIG_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, total);
      if (n === 0) break;
      total += n;
    }
    if (total > MAX_JSON_CONFIG_BYTES) {
      return { status: 'error', code: 'too_large', detail: `${label} exceeds 1MB limit` };
    }
    return { status: 'ok', raw: buf.subarray(0, total).toString('utf8') };
  } catch (err) {
    if (err.code === 'ENOENT') return { status: 'absent' };
    if (err.code === 'ELOOP' || err.code === 'EMLINK') {
      return { status: 'error', code: 'symlink', detail: `${label} is a symbolic link` };
    }
    return { status: 'error', code: 'unreadable', message: err.message, detail: `unreadable ${label}: ${err.message}` };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function inspectSingleHooksFile(hooksPath, label, ancestorDirs) {
  const readRes = readSafeJsonConfigFile(hooksPath, label, ancestorDirs);
  if (readRes.status === 'absent') return [];
  if (readRes.status === 'error') return [readRes.detail];

  let parsed;
  try {
    parsed = JSON.parse(stripJsonc(readRes.raw));
  } catch (err) {
    return [`invalid JSON in ${label}: ${err.message}`];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return [`${label} must contain a JSON object`];
  }

  const rules = [];
  if (Array.isArray(parsed.PreToolUse)) rules.push(...parsed.PreToolUse);
  for (const val of Object.values(parsed)) {
    if (Array.isArray(val?.PreToolUse)) {
      rules.push(...val.PreToolUse);
    }
  }

  const fileWarnings = [];
  for (const rule of rules) {
    const hooks = Array.isArray(rule?.hooks) ? rule.hooks : [rule];
    for (const h of hooks) {
      if (!h || typeof h !== 'object') continue;
      if (typeof h.command !== 'string' || !h.command.trim()) {
        fileWarnings.push(`${label} PreToolUse hook is missing a valid command string (fails open on agy >= 1.5.25)`);
        continue;
      }
      if (typeof h.timeout === 'number' && h.timeout > 60) {
        fileWarnings.push(
          `${label} PreToolUse hook timeout (${h.timeout}s) exceeds 60s (timeouts fail open on agy >= 1.5.25)`
        );
      }
      if (INLINE_NONZERO_EXIT_RE.test(h.command) && !h.command.includes('decision')) {
        fileWarnings.push(
          `${label} PreToolUse hook relies on non-zero exit (fails open on agy >= 1.5.25; exit 0 with {"decision":"deny"})`
        );
      }
    }
  }
  return fileWarnings;
}

export function checkHooksConfig({ home, repo = null, env = process.env } = {}) {
  const resolvedHome = home || env.HOME || homedir();
  const candidates = [
    {
      path: join(resolvedHome, '.gemini', 'antigravity-cli', 'hooks.json'),
      label: 'user hooks.json',
      ancestors: [],
    },
  ];
  if (repo) {
    const wsGeminiDir = join(repo, '.gemini');
    candidates.push({
      path: join(wsGeminiDir, 'hooks.json'),
      label: 'workspace .gemini/hooks.json',
      ancestors: [{ path: wsGeminiDir, label: 'workspace .gemini directory' }],
    });
  }
  const warnings = [];
  for (const c of candidates) {
    warnings.push(...inspectSingleHooksFile(c.path, c.label, c.ancestors));
  }
  return { ok: warnings.length === 0, warnings };
}

function validateSettingsFile(resolvedHome) {
  const settingsPath = join(resolvedHome, '.gemini', 'antigravity-cli', 'settings.json');
  const readRes = readSafeJsonConfigFile(settingsPath, 'settings.json', []);
  if (readRes.status === 'absent') {
    return { absent: true, warn: null };
  }
  if (readRes.status === 'error') {
    switch (readRes.code) {
      case 'symlink':
        return {
          absent: false,
          warn: { detail: 'settings.json is a symbolic link', fix: 'Replace symbolic link with a regular file.' },
        };
      case 'not_regular':
        return {
          absent: false,
          warn: { detail: 'settings.json is not a regular file', fix: 'Ensure settings.json is a regular file.' },
        };
      case 'too_large':
        return {
          absent: false,
          warn: { detail: 'settings.json exceeds 1MB limit', fix: 'Reduce settings.json size below 1MB.' },
        };
      default:
        return {
          absent: false,
          warn: {
            detail: `unreadable settings: ${readRes.message}`,
            fix: 'Inspect permissions and path to ~/.gemini/antigravity-cli/settings.json.',
          },
        };
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(stripJsonc(readRes.raw));
  } catch (err) {
    return {
      absent: false,
      warn: {
        detail: `invalid JSON: ${err.message}`,
        fix: 'Fix JSON syntax in ~/.gemini/antigravity-cli/settings.json.',
      },
    };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      absent: false,
      warn: {
        detail: 'settings must be a JSON object',
        fix: 'Ensure settings.json contains a JSON object.',
      },
    };
  }

  if (parsed.toolPermission === 'always-proceed') {
    return {
      absent: false,
      warn: {
        detail: "toolPermission is 'always-proceed' (unsafe)",
        fix: 'Remove or change toolPermission in ~/.gemini/antigravity-cli/settings.json.',
      },
    };
  }

  if (parsed.allowNonWorkspaceAccess === true) {
    return {
      absent: false,
      warn: {
        detail: 'allowNonWorkspaceAccess is enabled (unsafe)',
        fix: 'Set allowNonWorkspaceAccess to false in ~/.gemini/antigravity-cli/settings.json.',
      },
    };
  }

  if (parsed.permissions !== undefined) {
    if (typeof parsed.permissions !== 'object' || parsed.permissions === null || Array.isArray(parsed.permissions)) {
      return {
        absent: false,
        warn: {
          detail: 'permissions must be an object',
          fix: 'Ensure permissions is an object in ~/.gemini/antigravity-cli/settings.json.',
        },
      };
    }
    for (const key of ['allow', 'ask', 'deny']) {
      if (parsed.permissions[key] !== undefined) {
        if (!Array.isArray(parsed.permissions[key])) {
          return {
            absent: false,
            warn: {
              detail: `permissions.${key} must be an array`,
              fix: `Ensure permissions.${key} is an array in ~/.gemini/antigravity-cli/settings.json.`,
            },
          };
        }
        for (const rule of parsed.permissions[key]) {
          if (!isValidPermissionRule(rule)) {
            return {
              absent: false,
              warn: {
                detail: `invalid permission rule in permissions.${key}: ${rule}`,
                fix: 'Ensure all permission rules match action(target) grammar in ~/.gemini/antigravity-cli/settings.json.',
              },
            };
          }
        }
      }
    }
  }

  if (parsed.usageIndicators !== undefined && parsed.usageIndicators !== 'off' && parsed.usageIndicators !== false) {
    const VALID_USAGE_INDICATORS = new Set(['context', 'quota', 'reset']);
    if (
      !Array.isArray(parsed.usageIndicators) ||
      parsed.usageIndicators.some((item) => !VALID_USAGE_INDICATORS.has(item))
    ) {
      return {
        absent: false,
        warn: {
          detail: 'usageIndicators must be "off", false, or an array of "context", "quota", "reset"',
          fix: 'Set usageIndicators to "off" or a subset of ["context", "quota", "reset"] in ~/.gemini/antigravity-cli/settings.json.',
        },
      };
    }
  }

  return { absent: false, warn: null };
}

export function checkCliSettings({ home, repo = null, env = process.env } = {}) {
  const name = 'CLI settings';
  const resolvedHome = home || env.HOME || homedir();
  const settingsRes = validateSettingsFile(resolvedHome);
  const hooksRes = checkHooksConfig({ home: resolvedHome, repo, env });

  if (settingsRes.warn || !hooksRes.ok) {
    const details = [];
    const fixes = [];
    if (settingsRes.warn) {
      details.push(settingsRes.warn.detail);
      fixes.push(settingsRes.warn.fix);
    }
    if (!hooksRes.ok) {
      details.push(...hooksRes.warnings);
      fixes.push(
        'Ensure PreToolUse hooks in hooks.json exit 0 with {"decision":"deny"} within a bounded timeout (agy >= 1.5.25 fails open on PreToolUse errors).'
      );
    }
    return {
      name,
      level: 'warn',
      detail: details.join('; '),
      fix: fixes.join(' '),
    };
  }

  return {
    name,
    level: 'pass',
    detail: settingsRes.absent ? 'defaults (no settings.json)' : 'guardrails intact',
    fix: null,
  };
}
