// Scheduler verification helpers: flail detection, consensus-fix fanout,
// gate-manifest recording, post-hoc rails-guard, live-enforcement handshake,
// and authoritative scope & anti-no-op verification.

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { homedir, platform, tmpdir } from 'node:os';
import path, { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { globMatch } from '@adlc/core/tickets';
import { isSensitiveGateEnvKey, runAdlcTool, scrubLlmAdlcEnv } from './adlc-tool.mjs';
import { createReadonlyRuntimeScratch } from './agy.mjs';
import { gateSandboxAvailable, sandboxProfile, linuxBwrapArgs } from './gates.mjs';
import { sanitizedGitEnv } from './run-integrity.mjs';
import { findNestedWorktreeGitEntry, forceRemoveTree, isEphemeralAgbWorktree, isNodeModulesEntryName, purgeNestedGitAndRestoreWritePerms } from './worktrees.mjs';
import {
  IS_BUNDLED,
  pluginManifestDir,
  readPluginContract,
  SUPPORTED_PLUGIN_CONTRACT,
  execFileAuthenticatedAdlc,
} from './adlc-bridge.mjs';
import {
  ADLC_ANTIGRAVITY_PLUGIN_NAME,
  ADLC_GEMINI_PLUGIN_NAME,
  pluginsDirFor,
} from './plugin-paths.mjs';

const RAILS_GUARD_TIMEOUT_MS = 30_000;
const FLAIL_DETECTOR_TIMEOUT_MS = 15_000;
const CONSENSUS_FIX_TIMEOUT_MS = 300_000;
const GATE_MANIFEST_TIMEOUT_MS = 15_000;
const NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * Authoritative candidate scope, symlink containment, and anti-no-op verification.
 */
export function verifyScopeAndAntiNoOp(repo, worktreePath, baseRefSha, ticket, { commitUnstaged = true } = {}) {
  let isRootRepo = false;
  if (repo && worktreePath) {
    try {
      isRootRepo = realpathSync(worktreePath) === realpathSync(repo);
    } catch {
      isRootRepo = resolve(worktreePath) === resolve(repo);
    }
  }
  const isEphemeralWt = isEphemeralAgbWorktree(worktreePath);
  const nestedGit = findNestedWorktreeGitEntry(worktreePath, { skipRootWorktreesDir: isRootRepo });
  if (nestedGit) {
    return { ok: false, kind: 'scope_violation', error: `Physical containment escape (nested .git repository rejected): ${nestedGit}` };
  }
  const gitEnv = { ...sanitizedGitEnv(), GIT_NO_REPLACE_OBJECTS: 'yes' };
  const g = (cwd, ...args) => execFileSync('git', ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', '-c', 'submodule.recurse=no', ...args], { cwd, encoding: 'utf8', env: gitEnv }).trim();

  // 1. Stage and commit uncommitted changes if any
  if (commitUnstaged) {
    const statusOut = execFileSync('git', ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'status', '--porcelain=v1', '--ignore-submodules=all', '-z'], { cwd: worktreePath, env: gitEnv });
    if (statusOut.length > 0) {
      const addExcludes = [
        ...(isEphemeralWt ? [':(exclude)AGENTS.md'] : []),
        ':(exclude).adlc/tickets',
        ':(exclude).agb_home',
        ':(exclude).agb_home/**',
        ...(isRootRepo
          ? [':(exclude).worktrees', ':(exclude).worktrees/**', ':(exclude).booster', ':(exclude).booster/**']
          : []),
      ];
      execFileSync('git', ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'add', '-A', '--', ...addExcludes], { cwd: worktreePath, env: gitEnv });
      const stagedOut = g(worktreePath, 'diff', '--cached', '--name-only');
      if (stagedOut) {
        try {
          execFileSync('git', ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', '-c', 'user.name=agb-builder', '-c', 'user.email=agb@local', 'commit', '--no-verify', '--no-gpg-sign', '--no-status', '-q', '-m', 'agb: candidate attempt commit'], { cwd: worktreePath, env: gitEnv });
        } catch {}
      }
    }
  }

  const headSha = g(worktreePath, 'rev-parse', 'HEAD');
  if (headSha === baseRefSha) {
    return { ok: false, kind: 'empty_diff', error: 'zero changes against baseline commit' };
  }

  // 2. Authoritative candidate comparison against baseRefSha (both rename-aware and raw tree modes)
  const diffTreeBuf = execFileSync(
    'git',
    ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'diff-tree', '-r', '--name-status', '-M', '-C', '-z', baseRefSha, 'HEAD'],
    { cwd: worktreePath, env: gitEnv }
  );
  const rawModeBuf = execFileSync(
    'git',
    ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'diff-tree', '-r', '--no-renames', '-z', baseRefSha, 'HEAD'],
    { cwd: worktreePath, env: gitEnv }
  );
  const committedTreeModes = new Map();
  const modeTokens = rawModeBuf.toString('utf8').split('\0');
  for (let mIdx = 0; mIdx + 1 < modeTokens.length; mIdx += 2) {
    const meta = modeTokens[mIdx];
    const entryPath = modeTokens[mIdx + 1];
    if (!meta || !meta.startsWith(':') || !entryPath) continue;
    const parts = meta.slice(1).trim().split(/\s+/);
    if (parts.length >= 5) {
      committedTreeModes.set(entryPath, {
        oldMode: parts[0],
        newMode: parts[1],
        oldSha: parts[2],
        newSha: parts[3],
        status: parts[4][0],
      });
    }
  }

  const tokens = diffTreeBuf.toString('utf8').split('\0');
  const records = [];
  let idx = 0;
  while (idx < tokens.length && tokens[idx]) {
    const status = tokens[idx];
    if (status.startsWith('R') || status.startsWith('C')) {
      const src = tokens[idx + 1];
      const dest = tokens[idx + 2];
      records.push({ status: status[0], src, dest });
      idx += 3;
    } else {
      const filePath = tokens[idx + 1];
      records.push({ status: status[0], path: filePath });
      idx += 2;
    }
  }

  if (records.length === 0) {
    return { ok: false, kind: 'empty_diff', error: 'diff-tree against baseRefSha contains 0 records' };
  }

  let realWorktree;
  try {
    realWorktree = realpathSync(worktreePath);
  } catch {
    realWorktree = worktreePath;
  }

  let headSymlinks = null;
  let headAllPaths = null;
  const symlinkBlobCache = new Map();
  const isDisallowedSymlinkSyntax = (t) =>
    path.isAbsolute(t) || t.startsWith('/') || t.includes('\\') || /^[a-zA-Z]:/.test(t);
  const readHeadSymlinkBlob = (sha) => {
    if (symlinkBlobCache.has(sha)) return symlinkBlobCache.get(sha);
    const target = execFileSync(
      'git',
      ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'cat-file', 'blob', sha],
      { cwd: worktreePath, encoding: 'utf8', env: gitEnv }
    );
    symlinkBlobCache.set(sha, target);
    return target;
  };
  const ensureHeadTreeState = () => {
    if (headSymlinks && headAllPaths) return;
    headSymlinks = new Map();
    headAllPaths = new Set();
    const lsOut = execFileSync(
      'git',
      ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'ls-tree', '-r', '-t', '-z', 'HEAD'],
      { cwd: worktreePath, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: gitEnv }
    );
    for (const lRec of lsOut.split('\0')) {
      if (!lRec) continue;
      const tab = lRec.indexOf('\t');
      if (tab === -1) continue;
      const entryRel = lRec.slice(tab + 1);
      headAllPaths.add(entryRel);
      if (lRec.startsWith('120000 ')) {
        const parts = lRec.slice(0, tab).trim().split(/\s+/);
        headSymlinks.set(entryRel, parts[2] || '');
      }
    }
  };
  const resolveCommittedSymlinkTarget = (entryPath, initialTarget) => {
    if (!initialTarget || initialTarget.includes('\0')) {
      return { ok: false, error: `Invalid committed symlink target: ${entryPath}` };
    }
    if (isDisallowedSymlinkSyntax(initialTarget)) {
      return { ok: false, error: `Physical containment escape (symlink target): ${entryPath} -> ${initialTarget}` };
    }
    ensureHeadTreeState();
    const curSegments = entryPath.split('/').slice(0, -1).filter(Boolean);
    const pending = initialTarget.split('/');
    let hops = 1;
    while (pending.length > 0) {
      const seg = pending.shift();
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (curSegments.length === 0) {
          return { ok: false, error: `Physical containment escape (symlink target): ${entryPath} -> ${initialTarget}` };
        }
        curSegments.pop();
        continue;
      }
      curSegments.push(seg);
      const candidateRel = curSegments.join('/');
      if (headSymlinks.has(candidateRel)) {
        hops += 1;
        if (hops > 40) {
          return { ok: false, error: `Dangling symlink rejected (symlink loop): ${entryPath} -> ${initialTarget}` };
        }
        let nextTarget = '';
        try {
          nextTarget = readHeadSymlinkBlob(headSymlinks.get(candidateRel));
        } catch (err) {
          return { ok: false, error: `Cannot inspect committed symlink blob ${candidateRel}: ${err.message}` };
        }
        if (!nextTarget || nextTarget.includes('\0')) {
          return { ok: false, error: `Invalid committed symlink target: ${candidateRel}` };
        }
        if (isDisallowedSymlinkSyntax(nextTarget)) {
          return { ok: false, error: `Physical containment escape (symlink target): ${entryPath} -> ${initialTarget}` };
        }
        curSegments.pop();
        pending.unshift(...nextTarget.split('/'));
      }
    }
    const finalRel = curSegments.join('/');
    if (finalRel && !headAllPaths.has(finalRel)) {
      return { ok: false, error: `Dangling symlink rejected: ${entryPath} -> ${initialTarget}` };
    }
    const finalDiskPath = finalRel ? join(realWorktree, ...curSegments) : realWorktree;
    let realFinalDisk;
    try {
      realFinalDisk = realpathSync(finalDiskPath);
    } catch {
      return { ok: false, error: `Dangling symlink rejected: ${entryPath} -> ${initialTarget}` };
    }
    if (!realFinalDisk.startsWith(realWorktree + path.sep) && realFinalDisk !== realWorktree) {
      return { ok: false, error: `Physical containment escape (symlink target): ${entryPath} -> ${initialTarget}` };
    }
    return { ok: true };
  };

  const changedPaths = [];
  for (const rec of records) {
    const pathsToCheck = rec.status === 'R' || rec.status === 'C' ? [rec.src, rec.dest] : [rec.path];
    for (const p of pathsToCheck) {
      if (!p) continue;

      changedPaths.push(p);

      if (p === '.adlc/tickets.json') {
        return { ok: false, kind: 'scope_violation', error: 'LEGACY_TICKET_STORE: a builder may not touch the retired .adlc/tickets.json; run `adlc ticket store migrate` outside the build' };
      }
      if (p === '.adlc/learned-checks.json' && !(ticket.scope?.some((g) => globMatch(g, p)))) {
        return { ok: false, kind: 'rail_violation', error: 'rail violation (read-only learned checks modified): .adlc/learned-checks.json' };
      }

      const norm = path.posix.normalize(p);
      if (norm !== p || p.startsWith('/') || p.startsWith('\\') || p.split('/').some((s) => s === '.' || s === '..')) {
        return { ok: false, kind: 'scope_violation', error: `Unnormalized or traversal path: ${p}` };
      }

      const isDeletedOrSrc = rec.status === 'D' || ((rec.status === 'R' || rec.status === 'C') && p === rec.src);
      if (isDeletedOrSrc) {
        try {
          g(repo, 'cat-file', '-e', `${baseRefSha}:${p}`);
        } catch {
          return { ok: false, kind: 'scope_violation', error: `Deleted path did not exist in baseline: ${p}` };
        }
      } else {
        const treeEntry = committedTreeModes.get(p);
        if (p.split('/').some(isNodeModulesEntryName)) {
          return { ok: false, kind: 'scope_violation', error: `Physical containment escape (committed node_modules rejected): ${p}` };
        }
        if (treeEntry?.newMode === '160000') {
          return { ok: false, kind: 'scope_violation', error: `Physical containment escape (submodule gitlink rejected): ${p}` };
        }
        if (treeEntry?.newMode === '120000') {
          let committedTarget = '';
          try {
            committedTarget = readHeadSymlinkBlob(treeEntry.newSha);
          } catch (err) {
            return { ok: false, kind: 'scope_violation', error: `Cannot inspect committed symlink blob ${p}: ${err.message}` };
          }
          const symCheck = resolveCommittedSymlinkTarget(p, committedTarget);
          if (!symCheck.ok) {
            return { ok: false, kind: 'scope_violation', error: symCheck.error };
          }
        }
        const fullPath = join(worktreePath, p);
        try {
          const st = lstatSync(fullPath);
          if (st.isSymbolicLink()) {
            const rawTarget = readlinkSync(fullPath);
            let finalReal;
            try {
              finalReal = realpathSync(fullPath);
            } catch {
              return { ok: false, kind: 'scope_violation', error: `Dangling symlink rejected: ${p} -> ${rawTarget}` };
            }
            if (!finalReal.startsWith(realWorktree + path.sep) && finalReal !== realWorktree) {
              return { ok: false, kind: 'scope_violation', error: `Physical containment escape (symlink target): ${p} -> ${rawTarget}` };
            }
          } else {
            const real = realpathSync(fullPath);
            if (!real.startsWith(realWorktree + path.sep) && real !== realWorktree) {
              return { ok: false, kind: 'scope_violation', error: `Physical containment escape: ${p}` };
            }
          }
        } catch (err) {
          return { ok: false, kind: 'scope_violation', error: `Cannot inspect path ${p}: ${err.message}` };
        }
      }

      if (ticket.rails?.some((r) => globMatch(r, p))) {
        return { ok: false, kind: 'rail_violation', error: `rail violation (read-only paths edited, per adlc rails-guard): ${p}` };
      }

      if (ticket.scope?.length && !ticket.scope.some((g) => globMatch(g, p))) {
        return { ok: false, kind: 'scope_violation', error: `Out-of-scope change: ${p}` };
      }
    }
  }

  if (changedPaths.length === 0) {
    return { ok: false, kind: 'empty_diff', error: 'zero changes against baseline commit' };
  }

  // Reject --skip-worktree / --assume-unchanged index flags or working-tree desynchronization from HEAD
  const indexFlagsOut = execFileSync(
    'git',
    ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'ls-files', '-v', '-z'],
    { cwd: worktreePath, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: gitEnv }
  );
  for (const fRec of indexFlagsOut.split('\0')) {
    if (!fRec) continue;
    const tag = fRec[0];
    const flaggedPath = fRec.slice(2);
    if (tag === 'S' || (tag >= 'a' && tag <= 'z')) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Working tree desynchronized from committed HEAD (skip-worktree or assume-unchanged index flag): ${flaggedPath}`,
      };
    }
  }
  const wtDriftOut = execFileSync(
    'git',
    [
      '--no-replace-objects',
      '-c', `core.hooksPath=${NULL_HOOKS_PATH}`,
      '-c', 'core.fsmonitor=',
      '-c', 'diff.external=',
      '-c', 'submodule.recurse=no',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=all',
      '--name-only',
      '-z',
      'HEAD',
      '--',
      '.',
      ...(isEphemeralWt ? [':(exclude)AGENTS.md'] : []),
      ':(exclude).adlc/tickets',
      ':(exclude).agb_home',
      ':(exclude).agb_home/**',
      ':(exclude)node_modules',
      ':(exclude)node_modules/**',
      ...(isRootRepo
        ? [':(exclude).worktrees', ':(exclude).worktrees/**', ':(exclude).booster', ':(exclude).booster/**']
        : []),
    ],
    { cwd: worktreePath, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: gitEnv }
  );
  const driftedPaths = wtDriftOut.split('\0').filter(Boolean);
  if (driftedPaths.length > 0) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Working tree desynchronized from committed HEAD: ${driftedPaths.join(', ')}`,
    };
  }

  return { ok: true, changedFiles: [...new Set(changedPaths)] };
}

/**
 * Sanitize raw `o.output` from a builder `.jsonl` log before passing to `adlc flail-detector`.
 * When `o.output` contains NDJSON `stream-json` lines:
 *   - Discards `init` and normal `agent_response` `text_delta` token chunks (so source code
 *     or test names containing the word "error" or "fail" never false-positive as error lines).
 *   - Discards passing `run_command` tool outputs (`Command exited with code 0` / `ℹ fail 0`).
 *   - Preserves non-JSON plain-text lines (e.g. `fake-agy` test fixtures) and genuine failed
 *     tool steps.
 */
export function sanitizeBuilderStreamOutputForFlail(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) return '';
  const outLines = [];
  for (const line of rawOutput.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const evt = JSON.parse(trimmed);
        if (evt && typeof evt === 'object' && typeof evt.event === 'string') {
          if (evt.event === 'init') continue;
          if (evt.event === 'step_update' && evt.step_update) {
            const su = evt.step_update;
            const st = String(su.step_type || '').toLowerCase();
            const state = String(su.state || '').toUpperCase();
            if (st === 'agent_response' || st === 'user_input' || st === 'system_message') {
              continue;
            }
            if (st === 'tool') {
              if (state !== 'ERROR' && state !== 'FAILED') {
                // Keep only path-bearing parameters for scope/churn checks; strip passing stdout
                const params = su.tool_info?.parameters ?? su.tool_info?.args ?? {};
                const targetPath = params.Path || params.TargetFile || params.filePath || '';
                if (targetPath) {
                  outLines.push(`tool:${su.tool_name || 'tool'} path:${targetPath}`);
                }
                continue;
              }
              const params = su.tool_info?.parameters ?? su.tool_info?.args ?? {};
              const cmdOrPath = String(
                params.CommandLine || params.Path || params.TargetFile || params.query || ''
              )
                .replace(/["']/g, '')
                .replace(/\s+/g, '_')
                .slice(0, 80);
              const errMsg = String(
                su.tool_info?.error?.message || su.tool_info?.error || su.error || su.content || 'tool_error'
              );
              // Skip one-off PreToolUse headless policy denials from counting as identical runtime errors
              // unless the exact same command was retried
              outLines.push(`error [${su.tool_name || 'tool'}:${cmdOrPath}] ${errMsg}`);
              continue;
            }
          }
          if (evt.event === 'result' && evt.result) {
            if (evt.result.status === 'ERROR' && evt.result.error) {
              outLines.push(`Error: ${evt.result.error}`);
            }
            continue;
          }
        }
      } catch {
        // Not valid JSON; fall through and keep raw line
      }
    }
    outLines.push(
      line.replace(/\b(Created|Completed) At:(\s*\d{4}-\d{2}-\d{2}T)/g, '$1_At:$2')
    );
  }
  return outLines.join('\n');
}

/**
 * ADLC C6: after a strike fails, check the ACCUMULATED builder log for a
 * genuine flail pattern. Fails OPEN.
 */
export async function checkFlailDetector({ logFile, scope, adlcBin, cwd }) {
  if (!existsSync(logFile)) return { detected: false, signals: [] };
  let tmpDirToClean = null;
  let targetFile = logFile;

  if (logFile.endsWith('.jsonl')) {
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { randomUUID } = await import('node:crypto');

    try {
      const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
      targetFile = join(tmpdir(), `flail-${randomUUID()}.log`);
      tmpDirToClean = targetFile;
      let legacyContent = '';

      for (const line of lines) {
        try {
          const o = JSON.parse(line);
          if (o.role !== 'builder') continue;
          const header = { ts: o.ts, model: o.model, cwd: o.cwd, ms: o.ms, ok: o.ok, error: o.error, kind: o.kind };
          for (const k of Object.keys(header)) if (header[k] === undefined) delete header[k];

          const safePrompt = String(o.prompt || '')
            .replace(/(^|\r\n|\r|\n)===(?=\r\n|\r|\n|$)/g, '$1_=_')
            .replace(/(^|\r\n|\r|\n)---PROMPT---(?=\r\n|\r|\n|$)/g, '$1_-_PROMPT_-_')
            .replace(/(^|\r\n|\r|\n)---OUTPUT---(?=\r\n|\r|\n|$)/g, '$1_-_OUTPUT_-_');
          const cleanedOutput = sanitizeBuilderStreamOutputForFlail(String(o.output || ''));
          const safeOut = cleanedOutput
            .replace(/(^|\r\n|\r|\n)===(?=\r\n|\r|\n|$)/g, '$1_=_')
            .replace(/(^|\r\n|\r|\n)---PROMPT---(?=\r\n|\r|\n|$)/g, '$1_-_PROMPT_-_')
            .replace(/(^|\r\n|\r|\n)---OUTPUT---(?=\r\n|\r|\n|$)/g, '$1_-_OUTPUT_-_')
            .replace(/\b(Created|Completed) At:(\s*\d{4}-\d{2}-\d{2}T)/g, '$1_At:$2');
          legacyContent += JSON.stringify(header) + '\n---PROMPT---\n' + safePrompt + '\n---OUTPUT---\n' + safeOut + '\n===\n';
        } catch {}
      }
      writeFileSync(targetFile, legacyContent, { mode: 0o600 });
    } catch {}
  }

  const repo = cwd ?? process.cwd();
  const args = [targetFile, '--json'];
  for (const g of scope ?? []) args.push('--scope', g);
  try {
    const res = await runAdlcTool({
      tool: 'flail-detector',
      args,
      cwd: repo,
      timeoutMs: FLAIL_DETECTOR_TIMEOUT_MS,
      adlcBin,
      repo,
    });
    if (!res.ok) {
      return { detected: false, signals: [], error: res.error };
    }
    const parsed = res.parsed;
    return { detected: parsed.verdict === 'flail', signals: parsed.signals ?? [] };
  } finally {
    if (tmpDirToClean) {
      const { rmSync } = await import('node:fs');
      try { rmSync(tmpDirToClean, { recursive: true, force: true }); } catch {}
    }
  }
}

const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/**
 * Wrap a gate command in the platform OS sandbox (macOS Seatbelt / Linux bwrap)
 * before handing it to `adlc consensus-fix` (which executes `--test-cmd` and
 * `--rails` via `/bin/sh -c`). Fails closed when sandboxing is enabled
 * (`AGB_SANDBOX_GATES !== '0'`) and no OS sandbox is available.
 */
const POST_HOLLOW_TRIAL_PURGE_SCRIPT = [
  'const fs=require("node:fs"),path=require("node:path");',
  'const root=process.argv[1],argRepo=process.argv[2]||"",argPathsRaw=process.argv[3]||"";if(!root)process.exit(0);',
  'const resRoot=path.resolve(root);let realRoot=resRoot;try{realRoot=fs.realpathSync(resRoot);}catch{}',
  'const isEph=path.basename(path.dirname(resRoot))===".worktrees"&&/^agb-/i.test(path.basename(resRoot));',
  'const resArgRepo=argRepo?path.resolve(argRepo):"";let realArgRepo=resArgRepo;if(resArgRepo){try{realArgRepo=fs.realpathSync(resArgRepo);}catch{}}',
  'const ign=/[\\u200c-\\u200f\\u202a-\\u202e\\u206a-\\u206f\\ufeff]/g;',
  'const norm=(n)=>n.replace(ign,"").replace(/[ .]+$/,"");',
  'const isGit=(n)=>/^(?:\\.git|git~\\d+)$/i.test(norm(n));',
  'const isNm=(n)=>/^(?:node_modules|node_m~\\d+)$/i.test(norm(n));',
  'const rmTree=(t)=>{const st=fs.lstatSync(t,{bigint:true,throwIfNoEntry:false});if(!st)return;',
  'if(!st.isSymbolicLink()&&st.isDirectory()){const sn=new Set(),sq=[{d:t,s:st}];',
  'while(sq.length){const{d,s}=sq.pop();if(s.ino>0n){const k=s.dev+":"+s.ino;if(sn.has(k))continue;sn.add(k);}',
  'try{fs.chmodSync(d,0o700);}catch{}let ch;try{ch=fs.readdirSync(d);}catch{continue;}',
  'for(const c of ch){if(!c||c==="."||c==="..")continue;const cp=path.join(d,c);',
  'const cs=fs.lstatSync(cp,{bigint:true,throwIfNoEntry:false});if(cs&&!cs.isSymbolicLink()&&cs.isDirectory())sq.push({d:cp,s:cs});}}}',
  'try{fs.rmSync(t,{recursive:true,force:true});}catch{}if(fs.lstatSync(t,{throwIfNoEntry:false}))process.exit(126);};',
  'if(!isEph){',
  'try{const rnm=path.join(realRoot,"node_modules");const nst=fs.lstatSync(rnm,{throwIfNoEntry:false});if(nst&&!nst.isSymbolicLink()&&nst.isDirectory()&&fs.readdirSync(rnm).length===0)fs.rmdirSync(rnm);}catch{}',
  'let rels=[];if(argPathsRaw){try{const p=JSON.parse(argPathsRaw);if(Array.isArray(p))rels=p;}catch{}}',
  'const seenDirs=new Set();',
  'for(const rel of rels){if(typeof rel!=="string"||!rel)continue;let cur=path.dirname(path.join(realRoot,rel));',
  'while(cur&&cur!==realRoot&&cur.startsWith(realRoot+path.sep)){if(seenDirs.has(cur))break;seenDirs.add(cur);',
  'let ns=[];try{ns=fs.readdirSync(cur);}catch{}for(const n of ns){if(isGit(n)||isNm(n))rmTree(path.join(cur,n));}cur=path.dirname(cur);}}',
  'process.exit(0);}',
  'const trustedRepo=realArgRepo||path.dirname(path.dirname(resRoot));',
  'let realTrustedNm="";if(trustedRepo){try{realTrustedNm=fs.realpathSync(path.join(trustedRepo,"node_modules"));}catch{}}',
  'const realTrustedParent=realTrustedNm?path.dirname(realTrustedNm):"";',
  'const wtRootDir=realTrustedParent?path.join(realTrustedParent,".worktrees"):"";',
  'const badWsSegs=new Set([".worktrees",".git",".adlc",".booster",".agb_home","node_modules"]);',
  'const dotGitSt=fs.lstatSync(path.join(resRoot,".git"),{throwIfNoEntry:false});',
  'const isHostInteg=!realArgRepo&&!realTrustedNm&&/^agb-integration-[0-9a-f]{8}$/i.test(path.basename(resRoot))&&Boolean(dotGitSt&&!dotGitSt.isSymbolicLink()&&dotGitSt.isDirectory());',
  'const isValidNmLink=(lp,rel)=>{if(!realTrustedNm)return false;const lst=fs.lstatSync(lp,{throwIfNoEntry:false});if(!lst||!lst.isSymbolicLink())return false;const src=path.join(realTrustedNm,rel);const sst=fs.lstatSync(src,{throwIfNoEntry:false});if(!sst)return false;let rp,srp;try{rp=fs.realpathSync(lp);srp=fs.realpathSync(src);}catch{return false;}const inWts=Boolean(wtRootDir&&(rp===wtRootDir||rp.startsWith(wtRootDir+path.sep)));if(rp===srp&&!inWts&&rp!==realRoot&&!rp.startsWith(realRoot+path.sep))return true;if(sst.isSymbolicLink()&&srp.startsWith(realTrustedParent+path.sep)){let rl,rs;try{rl=fs.readlinkSync(lp);rs=fs.readlinkSync(src);}catch{return false;}if(rl!==rs)return false;const wsRel=path.relative(realTrustedParent,srp);const seg0=wsRel.split(path.sep)[0];if(!wsRel||wsRel==="."||wsRel.startsWith("..")||path.isAbsolute(wsRel)||badWsSegs.has(seg0))return false;try{const exp=fs.realpathSync(path.join(realRoot,wsRel));return rp===exp&&(rp===realRoot||rp.startsWith(realRoot+path.sep));}catch{return false;}}return false;};',
  'const isVerifiedRootNm=(np)=>{const nst=fs.lstatSync(np,{throwIfNoEntry:false});if(!nst)return false;if(isHostInteg&&!nst.isSymbolicLink()&&nst.isDirectory()){const mst0=fs.lstatSync(path.join(np,".agb-materialized"),{throwIfNoEntry:false});if(mst0&&!mst0.isSymbolicLink()&&mst0.isFile()&&mst0.size===0)return true;}if(!realTrustedNm)return false;if(nst.isSymbolicLink()){try{return fs.realpathSync(np)===realTrustedNm;}catch{return false;}}if(!nst.isDirectory())return false;const mst=fs.lstatSync(path.join(np,".agb-materialized"),{throwIfNoEntry:false});if(!mst||mst.isSymbolicLink()||!mst.isFile()||mst.size!==0)return false;let te;try{te=fs.readdirSync(np);}catch{return false;}for(const t of te){if(t===".agb-materialized")continue;const tp=path.join(np,t);const tst=fs.lstatSync(tp,{throwIfNoEntry:false});if(!tst)return false;if((t===".bin"||t.startsWith("@"))&&!tst.isSymbolicLink()&&tst.isDirectory()){let se;try{se=fs.readdirSync(tp);}catch{return false;}for(const s of se){if(!isValidNmLink(path.join(tp,s),path.join(t,s)))return false;}}else if(!isValidNmLink(tp,t)){return false;}}return true;};',
  'const st0=fs.lstatSync(resRoot,{bigint:true,throwIfNoEntry:false});if(!st0||st0.isSymbolicLink()||!st0.isDirectory())process.exit(0);',
  'const vis=new Set(),q=[{d:resRoot,r:"",st:st0}];',
  'while(q.length){const{d,r,st}=q.pop();if(st.ino>0n){const k=st.dev+":"+st.ino;if(vis.has(k))continue;vis.add(k);}',
  'try{fs.chmodSync(d,(Number(st.mode)&0o777)|0o700);}catch{}',
  'let es;try{es=fs.readdirSync(d);}catch{continue;}',
  'for(const n of es){if(!n||n==="."||n===".."||(!r&&n===".git"))continue;const p=path.join(d,n);',
  'if(isGit(n)){rmTree(p);continue;}',
  'if(isNm(n)){const keepNm=!r&&n==="node_modules"&&isVerifiedRootNm(p);if(!keepNm){rmTree(p);}continue;}',
  'const s=fs.lstatSync(p,{bigint:true,throwIfNoEntry:false});if(!s)continue;',
  'if(s.isSymbolicLink()){let ok=false;try{const raw=fs.readlinkSync(p);if(raw&&!path.isAbsolute(raw)&&!raw.includes("\\\\")&&!/^[A-Za-z]:/.test(raw)){const rp=fs.realpathSync(p);ok=rp===realRoot||rp.startsWith(realRoot+path.sep);}}catch{}',
  'if(!ok){try{fs.unlinkSync(p);}catch{}if(fs.lstatSync(p,{throwIfNoEntry:false}))process.exit(126);}continue;}',
  'if(s.isDirectory())q.push({d:p,r:r?r+"/"+n:n,st:s});}}',
].join('');

function isGateSandboxAvailableForPlatform(env, plat) {
  if (plat === 'darwin') return true;
  if (plat === 'linux') {
    try {
      if (platform() === 'linux') {
        return spawnSync('bwrap', ['--ro-bind', '/', '/', '--', 'true'], { env, stdio: 'ignore', timeout: 5000 }).status === 0;
      }
      return spawnSync('which', ['bwrap'], { env }).status === 0;
    } catch {
      return false;
    }
  }
  return false;
}

function escapeSbplRegex(str) {
  return String(str).replace(/[\\^$.|?*+()[\]{}]/g, '\\$&');
}

function isTrackedBuildArtifactRelPath(rel) {
  const norm = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  return /^(?:dist|build|out)\//.test(norm) || norm.includes('/dist/');
}

const CONSENSUS_EXCLUDED_ROOTS = new Set(['AGENTS.md', '.git', '.adlc', '.booster', '.agb_home', 'node_modules']);

function isRegularNonSymlinkRelFile(realWorktree, rel) {
  if (
    !rel ||
    typeof rel !== 'string' ||
    rel.trim() !== rel ||
    isAbsolute(rel) ||
    /[,\\\0\r\n]/.test(rel)
  ) {
    return false;
  }
  const parts = rel.split('/');
  if (
    parts.length === 0 ||
    CONSENSUS_EXCLUDED_ROOTS.has(parts[0]) ||
    parts.some((p) => !p || p === '.' || p === '..' || p.trim() !== p || isNodeModulesEntryName(p))
  ) {
    return false;
  }
  try {
    let cur = realWorktree;
    for (let i = 0; i < parts.length; i += 1) {
      cur = join(cur, parts[i]);
      if (cur === realWorktree || !cur.startsWith(realWorktree + sep)) return false;
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) return false;
      if (i < parts.length - 1 && !st.isDirectory()) return false;
      if (i === parts.length - 1 && (!st.isFile() || (st.nlink ?? 1) > 1)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readGitTrackedRelFiles(realWorktree) {
  if (!existsSync(join(realWorktree, '.git'))) return [];
  try {
    const buf = execFileSync(
      'git',
      [
        '--no-replace-objects',
        '-c', `core.hooksPath=${NULL_HOOKS_PATH}`,
        '-c', 'core.fsmonitor=',
        '-c', 'submodule.recurse=no',
        'ls-files',
        '-z',
      ],
      {
        cwd: realWorktree,
        env: { ...sanitizedGitEnv(), GIT_NO_REPLACE_OBJECTS: 'yes' },
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    return buf.toString('utf8').split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function listProtectedWorktreeFiles(
  realWorktree,
  extraRelFiles = [],
  { includeTracked = true, includeSymlinks = false, railGlobs = [], filterRel = null } = {},
) {
  const out = new Set();
  const addRel = (rel) => {
    if (!rel || typeof rel !== 'string' || isAbsolute(rel) || rel.includes('\\')) return;
    if (typeof filterRel === 'function' && !filterRel(rel)) return;
    const candidate = resolve(realWorktree, rel);
    if (candidate === realWorktree || !candidate.startsWith(realWorktree + sep)) return;
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink()) {
        if (!includeSymlinks) return;
        const realParent = realpathSync(dirname(candidate));
        if (realParent === realWorktree || realParent.startsWith(realWorktree + sep)) {
          out.add(join(realParent, basename(candidate)));
        }
        try {
          const realTarget = realpathSync(candidate);
          if (realTarget.startsWith(realWorktree + sep) && lstatSync(realTarget).isFile()) {
            out.add(realTarget);
          }
        } catch {}
        return;
      }
      if (!st.isFile()) return;
      const realCand = realpathSync(candidate);
      if (realCand.startsWith(realWorktree + sep)) out.add(realCand);
    } catch {}
  };
  for (const f of extraRelFiles) addRel(f);
  if (includeTracked || (Array.isArray(railGlobs) && railGlobs.length > 0)) {
    for (const rel of readGitTrackedRelFiles(realWorktree)) {
      if (includeTracked || railGlobs.some((g) => globMatch(g, rel))) {
        addRel(rel);
      }
    }
  }
  return [...out];
}

function collectStrictWorktreeAncestors(realWorktree, absFiles) {
  const dirs = new Set();
  for (const f of absFiles) {
    let cur = dirname(f);
    while (cur && cur !== realWorktree && cur.startsWith(realWorktree + sep)) {
      dirs.add(cur);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  return [...dirs].sort((a, b) => a.length - b.length);
}

function resolveEnclosingWorktreeRepoRoot(realWorktree) {
  if (basename(dirname(realWorktree)) !== '.worktrees') return null;
  const repoRoot = dirname(dirname(realWorktree));
  try {
    const rp = realpathSync(repoRoot);
    if (lstatSync(rp).isDirectory() && realWorktree.startsWith(rp + sep)) return rp;
  } catch {}
  return null;
}

export function resolveExternalWorktreeReadOnlyDirs(realWorktree) {
  const dirs = new Set();
  const isForbiddenBroadRoot = (rp) => {
    if (!rp || rp === sep) return true;
    if (rp === realWorktree || rp.startsWith(realWorktree + sep) || realWorktree.startsWith(rp + sep)) {
      return true;
    }
    for (const tmpCand of [tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']) {
      if (!tmpCand) continue;
      let rt = resolve(tmpCand);
      try {
        if (existsSync(rt)) rt = realpathSync(rt);
      } catch {}
      if (rp === rt || rt.startsWith(rp + sep)) return true;
    }
    return false;
  };
  const addExternalDir = (p) => {
    if (!p) return false;
    try {
      const rp = realpathSync(p);
      if (isForbiddenBroadRoot(rp)) return false;
      if (lstatSync(rp).isDirectory()) {
        dirs.add(rp);
        return true;
      }
    } catch {}
    return false;
  };
  const dotGit = join(realWorktree, '.git');
  try {
    const gst = lstatSync(dotGit, { throwIfNoEntry: false });
    let gitDir = null;
    if (gst?.isFile()) {
      const m = readFileSync(dotGit, 'utf8').trim().match(/^gitdir:\s*(.+)$/);
      if (m) {
        gitDir = resolve(realWorktree, m[1].trim());
        addExternalDir(gitDir);
      }
    } else if (gst?.isDirectory() && !gst.isSymbolicLink()) {
      gitDir = dotGit;
    }
    if (gitDir) {
      const commonFile = join(gitDir, 'commondir');
      if (lstatSync(commonFile, { throwIfNoEntry: false })?.isFile()) {
        addExternalDir(resolve(gitDir, readFileSync(commonFile, 'utf8').trim()));
      }
      const altFile = join(gitDir, 'objects', 'info', 'alternates');
      if (lstatSync(altFile, { throwIfNoEntry: false })?.isFile()) {
        for (const rawLine of readFileSync(altFile, 'utf8').split('\n')) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const altObj = resolve(join(gitDir, 'objects'), line);
          addExternalDir(altObj);
          if (basename(altObj) === 'objects') {
            addExternalDir(dirname(altObj));
          }
        }
      }
    }
  } catch {}
  const addNmSymlinkTarget = (linkPath, scopeDepth) => {
    try {
      const rawTarget = resolve(dirname(linkPath), readlinkSync(linkPath));
      const realTarget = realpathSync(linkPath);
      for (const cand of [rawTarget, realTarget]) {
        const nmParent = scopeDepth === 2 ? dirname(dirname(cand)) : dirname(cand);
        if (isNodeModulesEntryName(basename(nmParent)) && addExternalDir(nmParent)) continue;
        const cst = lstatSync(cand, { throwIfNoEntry: false });
        if (cst?.isDirectory()) addExternalDir(cand);
        else if (cst?.isFile()) addExternalDir(dirname(cand));
      }
    } catch {}
  };
  const nm = join(realWorktree, 'node_modules');
  try {
    const nst = lstatSync(nm, { throwIfNoEntry: false });
    if (nst?.isSymbolicLink()) {
      addExternalDir(nm);
    } else if (nst?.isDirectory()) {
      for (const entry of readdirSync(nm)) {
        if (entry === '.agb-materialized') continue;
        const ep = join(nm, entry);
        const est = lstatSync(ep, { throwIfNoEntry: false });
        if (!est) continue;
        if (est.isSymbolicLink()) {
          addNmSymlinkTarget(ep, 1);
          continue;
        }
        if ((entry === '.bin' || entry.startsWith('@')) && est.isDirectory()) {
          for (const sub of readdirSync(ep)) {
            const subEp = join(ep, sub);
            const sst = lstatSync(subEp, { throwIfNoEntry: false });
            if (sst?.isSymbolicLink()) {
              addNmSymlinkTarget(subEp, 2);
            }
          }
        }
      }
    }
  } catch {}
  return [...dirs];
}

function buildDetachedAdlcTmpfsArgs(realWorktree) {
  const srcAdlc = join(realWorktree, '.adlc');
  let st = lstatSync(srcAdlc, { throwIfNoEntry: false });
  if (!st) {
    try {
      mkdirSync(srcAdlc, { recursive: true, mode: 0o700 });
      st = lstatSync(srcAdlc, { throwIfNoEntry: false });
    } catch {}
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return [];
  const args = ['--tmpfs', srcAdlc];
  try {
    const adlcChildren = readdirSync(srcAdlc)
      .filter((ent) => ent && ent !== '.' && ent !== '..' && !ent.startsWith('tmp-'))
      .slice(0, 32);
    for (const ent of adlcChildren) {
      const childPath = join(srcAdlc, ent);
      const cst = lstatSync(childPath, { throwIfNoEntry: false });
      if (!cst || cst.isSymbolicLink() || (!cst.isFile() && !cst.isDirectory())) continue;
      args.push('--ro-bind', childPath, childPath);
    }
  } catch {}
  return args;
}

function bwrapSupportsArgsFd(env) {
  try {
    const helpRes = spawnSync('bwrap', ['--help'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return helpRes.status === 0 && String(helpRes.stdout || '').includes('--args');
  } catch {
    return false;
  }
}

export function bwrapSupportsTmpOverlay(env, realWorktree) {
  if (!realWorktree || !existsSync(realWorktree)) return false;
  try {
    const helpRes = spawnSync('bwrap', ['--help'], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    if (helpRes.status !== 0 || !String(helpRes.stdout || '').includes('--tmp-overlay')) {
      return false;
    }
    const probeRes = spawnSync(
      'bwrap',
      [
        '--unshare-net',
        '--unshare-user-try',
        '--ro-bind', '/', '/',
        '--dev', '/dev',
        '--proc', '/proc',
        '--overlay-src', realWorktree,
        '--tmp-overlay', realWorktree,
        '--', '/bin/sh', '-c', ':',
      ],
      { env, stdio: 'ignore', timeout: 5000 },
    );
    return probeRes.status === 0;
  } catch {
    return false;
  }
}

export function wrapConsensusGateCommand(
  cmd,
  worktree,
  {
    repo = null,
    env = process.env,
    plat = platform(),
    sandboxTmpDir,
    sanitizePostRunWorktree = false,
    purgeNestedAlongPaths = [],
    isolateWorktreeWrites = false,
    allowTrackedBuildOutputs = false,
    protectFiles = [],
    railGlobs = [],
  } = {}
) {
  let realWorktree = resolve(worktree);
  try {
    realWorktree = realpathSync(worktree);
  } catch {}
  const unsetKeys = Object.keys(env).filter((k) => k.length > 0 && !/[\0=]/.test(k) && isSensitiveGateEnvKey(k));
  const envScrubArgs =
    unsetKeys.length > 0
      ? ['/usr/bin/env', ...unsetKeys.flatMap((k) => (k.startsWith('-') ? [`-u${k}`] : ['-u', k]))]
      : [];
  const realTrustedRepoArg = (() => {
    if (!repo) return '';
    try { return realpathSync(repo); } catch { return resolve(repo); }
  })();
  const purgePathsArg =
    Array.isArray(purgeNestedAlongPaths) && purgeNestedAlongPaths.length > 0
      ? JSON.stringify(purgeNestedAlongPaths)
      : '';
  const extraPurgeArgs =
    realTrustedRepoArg || purgePathsArg
      ? ` ${shellQuote(realTrustedRepoArg)}${purgePathsArg ? ` ${shellQuote(purgePathsArg)}` : ''}`
      : '';
  const withPostSanitize = (sandboxCmd) =>
    sanitizePostRunWorktree
      ? `${sandboxCmd}; __agb_rc=$?; ${shellQuote(process.execPath)} -e ${shellQuote(POST_HOLLOW_TRIAL_PURGE_SCRIPT)} ${shellQuote(realWorktree)}${extraPurgeArgs} || exit 126; exit $__agb_rc`
      : sandboxCmd;
  if (env.AGB_SANDBOX_GATES === '0') {
    const unsandboxedCmd =
      plat !== 'win32' && envScrubArgs.length > 0
        ? [...envScrubArgs, '/bin/sh', '-c', cmd].map(shellQuote).join(' ')
        : cmd;
    return { ok: true, cmd: withPostSanitize(unsandboxedCmd) };
  }
  if (!sandboxTmpDir || !isGateSandboxAvailableForPlatform(env, plat)) {
    return { ok: false, error: `consensus-fix skipped: gate sandbox unavailable on ${plat}` };
  }
  let realSandboxTmpDir = resolve(sandboxTmpDir);
  try {
    realSandboxTmpDir = realpathSync(sandboxTmpDir);
  } catch {}
  const protectHostWorktree = Boolean(sanitizePostRunWorktree || isolateWorktreeWrites);
  const detectedEnclosingRepo = resolveEnclosingWorktreeRepoRoot(realWorktree);
  const explicitExternalRepo =
    realTrustedRepoArg &&
    realTrustedRepoArg !== realWorktree &&
    !realTrustedRepoArg.startsWith(realWorktree + sep)
      ? realTrustedRepoArg
      : null;
  const enclosingRepoRoot = protectHostWorktree ? (explicitExternalRepo ?? detectedEnclosingRepo) : null;
  const maskRepoRoot = repo ?? detectedEnclosingRepo;
  const maskDirs = collectHoldoutMaskDirs({ cwd: worktree, repo: maskRepoRoot, env });
  if (plat === 'darwin') {
    const defaultProfile = join(realSandboxTmpDir, 'gate.sb');
    const profileFile = existsSync(defaultProfile)
      ? join(realSandboxTmpDir, `gate-${crypto.randomUUID()}.sb`)
      : defaultProfile;
    const denyHoldouts = maskDirs
      .map((d) => `(deny file-read* (subpath ${JSON.stringify(d)}))\n(deny file-write* (subpath ${JSON.stringify(d)}))`)
      .join('\n');
    const escapedWt = escapeSbplRegex(realWorktree);
    const nestedMetaPattern = `^${escapedWt}/([^/]+/)*(\\.[gG][iI][tT]|[gG][iI][tT]~[0-9]+|[nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS]|[nN][oO][dD][eE]_[mM]~[0-9]+)([ .]*)?(/|$)`;
    const extraDenies = [];
    if (enclosingRepoRoot) {
      extraDenies.push(`(deny file-write* (subpath ${JSON.stringify(enclosingRepoRoot)}))`);
      if (realWorktree.startsWith(enclosingRepoRoot + sep)) {
        extraDenies.push(`(allow file-write* (subpath ${JSON.stringify(realWorktree)}))`);
      }
      extraDenies.push(`(deny file-write* (subpath ${JSON.stringify(join(realWorktree, '.git'))}))`);
      extraDenies.push(`(deny file-write* (subpath ${JSON.stringify(join(realWorktree, 'node_modules'))}))`);
    }
    const extProtectedDirs = protectHostWorktree ? resolveExternalWorktreeReadOnlyDirs(realWorktree) : [];
    const sbxAncestors = new Set();
    for (const sbxRoot of [
      realSandboxTmpDir,
      resolve(sandboxTmpDir),
      realWorktree,
      ...(enclosingRepoRoot ? [enclosingRepoRoot] : []),
      ...extProtectedDirs,
      ...maskDirs,
    ]) {
      if (!sbxRoot || /[\r\n\0]/.test(sbxRoot)) continue;
      let curAnc = dirname(sbxRoot);
      while (curAnc && curAnc !== '/' && curAnc !== dirname(curAnc)) {
        sbxAncestors.add(curAnc);
        curAnc = dirname(curAnc);
      }
    }
    for (const anc of sbxAncestors) {
      extraDenies.push(`(deny file-write-unlink (literal ${JSON.stringify(anc)}))`);
    }
    extraDenies.push(`(deny file-write* (subpath ${JSON.stringify(realSandboxTmpDir)}))`);
    extraDenies.push(`(deny file-write* (regex #"${nestedMetaPattern.replace(/"/g, '\\"')}"))`);
    if (protectHostWorktree) {
      const wtAdlcDir = join(realWorktree, '.adlc');
      if (!lstatSync(wtAdlcDir, { throwIfNoEntry: false })) {
        try { mkdirSync(wtAdlcDir, { mode: 0o700 }); } catch {}
      }
      const wtAdlcTmpRegex = `^${escapeSbplRegex(wtAdlcDir)}/tmp-[^/]+(/|$)`;
      extraDenies.push(`(deny file-write* (subpath ${JSON.stringify(wtAdlcDir)}))`);
      extraDenies.push(`(allow file-write* (regex #"${wtAdlcTmpRegex.replace(/"/g, '\\"')}"))`);
      for (const extDir of extProtectedDirs) {
        extraDenies.push(`(deny file-write* (subpath ${JSON.stringify(extDir)}))`);
      }
      if (allowTrackedBuildOutputs) {
        const isRail = (rel) => Array.isArray(railGlobs) && railGlobs.some((g) => globMatch(g, rel));
        const buildOutputs = listProtectedWorktreeFiles(realWorktree, protectFiles, {
          includeTracked: true,
          includeSymlinks: true,
          filterRel: (rel) => isTrackedBuildArtifactRelPath(rel) && !isRail(rel),
        });
        const fullLocked = listProtectedWorktreeFiles(realWorktree, protectFiles, {
          includeTracked: true,
          includeSymlinks: true,
          railGlobs,
          filterRel: (rel) => !isTrackedBuildArtifactRelPath(rel) || isRail(rel),
        });
        for (const anc of collectStrictWorktreeAncestors(realWorktree, [...buildOutputs, ...fullLocked])) {
          extraDenies.push(`(deny file-write-unlink (literal ${JSON.stringify(anc)}))`);
        }
        for (const bf of buildOutputs) {
          extraDenies.push(`(deny file-write-unlink (literal ${JSON.stringify(bf)}))`);
        }
        for (const lf of fullLocked) {
          extraDenies.push(`(deny file-write* (literal ${JSON.stringify(lf)}))`);
        }
      } else {
        const allProtected = listProtectedWorktreeFiles(realWorktree, protectFiles, {
          includeTracked: true,
          includeSymlinks: true,
        });
        for (const anc of collectStrictWorktreeAncestors(realWorktree, allProtected)) {
          extraDenies.push(`(deny file-write-unlink (literal ${JSON.stringify(anc)}))`);
        }
        for (const pf of allProtected) {
          extraDenies.push(`(deny file-write* (literal ${JSON.stringify(pf)}))`);
        }
      }
    }
    writeFileSync(profileFile, `${sandboxProfile(worktree)}\n${extraDenies.join('\n')}\n${denyHoldouts}\n`);
    const sbCmd = ['sandbox-exec', '-f', profileFile, ...envScrubArgs, '/bin/sh', '-c', cmd].map(shellQuote).join(' ');
    return { ok: true, cmd: withPostSanitize(sbCmd) };
  }
  const emptyRoDir = join(sandboxTmpDir, 'empty-ro');
  mkdirSync(emptyRoDir, { recursive: true });
  const baseBwrap = linuxBwrapArgs(worktree, cmd, emptyRoDir);
  const sepIdx = baseBwrap.lastIndexOf('--');
  const bwrapUnsetArgs = unsetKeys.flatMap((k) => ['--unsetenv', k]);
  const tmpfsMasks = maskDirs.flatMap((d) => {
    try {
      const st = lstatSync(d);
      return !st.isSymbolicLink() && st.isDirectory() ? ['--tmpfs', d] : [];
    } catch {
      return [];
    }
  });
  let preSepArgs = baseBwrap.slice(0, sepIdx);
  const sbxRoArgs = existsSync(realSandboxTmpDir) ? ['--ro-bind', realSandboxTmpDir, realSandboxTmpDir] : [];
  let fdRedirectToken = null;
  if (protectHostWorktree) {
    const enclosingRoArgs = enclosingRepoRoot ? ['--ro-bind', enclosingRepoRoot, enclosingRepoRoot] : [];
    const extRoArgs = resolveExternalWorktreeReadOnlyDirs(realWorktree).flatMap((d) => ['--ro-bind', d, d]);
    const bindIdx = preSepArgs.findIndex(
      (tok, idx) => tok === '--bind' && preSepArgs[idx + 1] === realWorktree && preSepArgs[idx + 2] === realWorktree,
    );
    if (bindIdx !== -1 && bwrapSupportsTmpOverlay(env, realWorktree)) {
      preSepArgs = [
        preSepArgs[0],
        '--unshare-user-try',
        ...preSepArgs.slice(1, bindIdx),
        ...enclosingRoArgs,
        '--overlay-src', realWorktree,
        '--tmp-overlay', realWorktree,
        ...extRoArgs,
        ...sbxRoArgs,
      ];
    } else if (bindIdx !== -1 && !allowTrackedBuildOutputs) {
      const adlcTmpfsArgs = buildDetachedAdlcTmpfsArgs(realWorktree);
      preSepArgs = [
        ...preSepArgs.slice(0, bindIdx),
        ...enclosingRoArgs,
        '--ro-bind', realWorktree, realWorktree,
        ...extRoArgs,
        ...sbxRoArgs,
        ...adlcTmpfsArgs,
      ];
    } else {
      const isRail = (rel) => Array.isArray(railGlobs) && railGlobs.some((g) => globMatch(g, rel));
      const buildOutputs = listProtectedWorktreeFiles(realWorktree, protectFiles, {
        includeTracked: true,
        filterRel: (rel) => isTrackedBuildArtifactRelPath(rel) && !isRail(rel),
      });
      const fullLocked = listProtectedWorktreeFiles(realWorktree, protectFiles, {
        includeTracked: true,
        railGlobs,
        filterRel: (rel) => !isTrackedBuildArtifactRelPath(rel) || isRail(rel),
      });
      const ancDirs = collectStrictWorktreeAncestors(realWorktree, [...buildOutputs, ...fullLocked]);
      const pinArgs = [
        ...ancDirs.flatMap((d) => ['--bind', d, d]),
        ...buildOutputs.flatMap((f) => ['--bind', f, f]),
        ...fullLocked.flatMap((f) => ['--ro-bind', f, f]),
      ];
      let inlinePinArgs = pinArgs;
      if (pinArgs.length > 120 && bwrapSupportsArgsFd(env)) {
        const argsFile = join(realSandboxTmpDir, `bwrap-pins-${crypto.randomUUID()}.args`);
        writeFileSync(argsFile, `${pinArgs.join('\0')}\0`, { mode: 0o600 });
        inlinePinArgs = ['--args', '9'];
        fdRedirectToken = `9< ${shellQuote(argsFile)}`;
      }
      const adlcTmpfsArgs = buildDetachedAdlcTmpfsArgs(realWorktree);
      preSepArgs = bindIdx !== -1
        ? [
            ...preSepArgs.slice(0, bindIdx),
            ...enclosingRoArgs,
            ...preSepArgs.slice(bindIdx),
            ...extRoArgs,
            ...sbxRoArgs,
            ...adlcTmpfsArgs,
            ...inlinePinArgs,
          ]
        : [...enclosingRoArgs, ...preSepArgs, ...extRoArgs, ...sbxRoArgs, ...adlcTmpfsArgs, ...inlinePinArgs];
    }
  } else if (sbxRoArgs.length > 0) {
    preSepArgs = [...preSepArgs, ...sbxRoArgs];
  }
  const quotedPre = [...envScrubArgs, 'bwrap', ...preSepArgs, ...bwrapUnsetArgs, ...tmpfsMasks].map(shellQuote);
  if (fdRedirectToken) quotedPre.push(fdRedirectToken);
  const bwCmd = [...quotedPre, ...baseBwrap.slice(sepIdx).map(shellQuote)].join(' ');
  return {
    ok: true,
    cmd: withPostSanitize(bwCmd),
  };
}

/**
 * Build a command wrapper that executes an arbitrary (command, args) invocation
 * inside the platform OS sandbox (macOS Seatbelt / Linux bwrap) with writes
 * restricted to `worktree` + temp and network denied. Fails closed when
 * `AGB_SANDBOX_GATES !== '0'` and no OS sandbox is available.
 */
export function buildSandboxCommandWrapper(worktree, { env = process.env, plat = platform(), sandboxTmpDir } = {}) {
  if (env.AGB_SANDBOX_GATES === '0') {
    return { ok: true, wrap: (cmd) => cmd };
  }
  if (!sandboxTmpDir || !isGateSandboxAvailableForPlatform(env, plat)) {
    return { ok: false, error: `gate sandbox unavailable on ${plat}` };
  }
  if (plat === 'darwin') {
    const profileFile = join(sandboxTmpDir, 'gate.sb');
    writeFileSync(profileFile, sandboxProfile(worktree));
    return {
      ok: true,
      wrap: ({ command, args, options }) => ({
        command: 'sandbox-exec',
        args: ['-f', profileFile, command, ...args],
        options,
      }),
    };
  }
  const emptyRoDir = join(sandboxTmpDir, 'empty-ro');
  mkdirSync(emptyRoDir, { recursive: true });
  const full = linuxBwrapArgs(worktree, '', emptyRoDir);
  const sepIdx = full.lastIndexOf('--');
  const bwrapPrefix = full.slice(0, sepIdx + 1);
  return {
    ok: true,
    wrap: ({ command, args, options }) => ({
      command: 'bwrap',
      args: [...bwrapPrefix, command, ...args],
      options,
    }),
  };
}

const CONSENSUS_ROOT_CLEAN_EXCLUDES = [
  '-e', '/.git',
  '-e', '/AGENTS.md',
  '-e', '/.adlc',
  '-e', '/.booster',
  '-e', '/.agb_home',
  '-e', '/node_modules',
];

/**
 * ADLC C7: fan out N candidate fixes via `adlc consensus-fix` instead of
 * trusting a single regeneration attempt.
 */
export async function runConsensusFix({ worktree, testCmd, railsCmd, files, rails = [], adlcBin }) {
  if (!testCmd || !Array.isArray(files) || !files.length) {
    return { ok: false, applied: false, error: 'no gate test command or no changed files to fix' };
  }
  let realWt = '';
  let gWt = null;
  let isEphemeralWt = false;
  let hasCommittedHead = false;
  let snapshotsToRestore = null;
  let invokedAdlc = false;
  let sandboxTmpDir = null;
  const restoreRegularSnapshots = (snapMap) => {
    for (const [rel, entry] of snapMap.entries()) {
      try {
        const parentRel = dirname(rel);
        if (parentRel !== '.' && hasSymlinkAlongRelPath(realWt, parentRel)) continue;
        const abs = resolve(realWt, rel);
        mkdirSync(dirname(abs), { recursive: true });
        forceRemoveTree(abs);
        writeFileSync(abs, entry.buf, { mode: entry.mode, flag: 'wx' });
        chmodSync(abs, entry.mode);
      } catch {}
    }
  };

  try {
    realWt = resolve(worktree);
    try {
      realWt = realpathSync(worktree);
    } catch {}
    const regularFiles = files.filter((f) => isRegularNonSymlinkRelFile(realWt, f));
    if (!regularFiles.length) {
      return { ok: false, applied: false, error: 'no regular non-symlink changed files to fix' };
    }
    const gitEnv = { ...sanitizedGitEnv(), GIT_NO_REPLACE_OBJECTS: 'yes' };
    gWt = (...a) =>
      execFileSync(
        'git',
        [
          '--no-replace-objects',
          '-c', `core.hooksPath=${NULL_HOOKS_PATH}`,
          '-c', 'core.fsmonitor=',
          '-c', 'diff.external=',
          '-c', 'submodule.recurse=no',
          ...a,
        ],
        { cwd: worktree, encoding: 'utf8', env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    isEphemeralWt = isEphemeralAgbWorktree(worktree);
    if (isEphemeralWt) {
      try {
        hasCommittedHead = Boolean(gWt('rev-parse', '--verify', 'HEAD^{commit}').trim());
      } catch {}
    }

    const snapshotRegularFiles = () => {
      try {
        const map = new Map();
        for (const rel of regularFiles) {
          if (!isRegularNonSymlinkRelFile(realWt, rel)) return null;
          const abs = resolve(realWt, rel);
          const st = lstatSync(abs);
          map.set(rel, { buf: readFileSync(abs), mode: st.mode & 0o777 });
        }
        return map;
      } catch {
        return null;
      }
    };

    const initialSnapshots = snapshotRegularFiles();
    if (!initialSnapshots) {
      return { ok: false, applied: false, error: 'failed to read changed target files for consensus-fix' };
    }

    snapshotsToRestore = initialSnapshots;
    const cfAdlcDir = join(realWt, '.adlc');
    const cfPreAdlcSt = lstatSync(cfAdlcDir, { throwIfNoEntry: false });
    const cfHadAdlc = Boolean(cfPreAdlcSt);
    const cfPreAdlcTmp = new Set();
    if (cfPreAdlcSt && !cfPreAdlcSt.isSymbolicLink() && cfPreAdlcSt.isDirectory()) {
      try {
        for (const e of readdirSync(cfAdlcDir)) {
          if (e.startsWith('tmp-')) cfPreAdlcTmp.add(e);
        }
      } catch {}
    }
    try {
    sandboxTmpDir = createReadonlyRuntimeScratch('agb-cf-sbx-');
    const cfChildEnv = scrubLlmAdlcEnv(process.env);
    try { chmodSync(sandboxTmpDir, 0o700); } catch {}
    const wrappedTest = wrapConsensusGateCommand(testCmd, worktree, {
      env: cfChildEnv,
      sandboxTmpDir,
      isolateWorktreeWrites: true,
      protectFiles: regularFiles,
      railGlobs: rails,
    });
    if (!wrappedTest.ok) return { ok: false, applied: false, error: wrappedTest.error };
    const effectiveRailsCmd = railsCmd || (Array.isArray(rails) && rails.length > 0 ? testCmd : null);
    const args = ['--allow-dirty', '--test-cmd', wrappedTest.cmd, '--files', regularFiles.join(',')];
    if (effectiveRailsCmd) {
      const wrappedRails = wrapConsensusGateCommand(effectiveRailsCmd, worktree, {
        env: cfChildEnv,
        sandboxTmpDir,
        isolateWorktreeWrites: true,
        allowTrackedBuildOutputs: Boolean(railsCmd),
        protectFiles: regularFiles,
        railGlobs: rails,
      });
      if (!wrappedRails.ok) return { ok: false, applied: false, error: wrappedRails.error };
      args.push('--rails', wrappedRails.cmd, '--require-rails');
    }
    args.push('--apply', '--json');
    invokedAdlc = true;
    const res = await runAdlcTool({
      tool: 'consensus-fix',
      args,
      cwd: worktree,
      timeoutMs: CONSENSUS_FIX_TIMEOUT_MS,
      adlcBin,
      repo: worktree,
    });
    if (!res.ok) {
      return { ok: false, applied: false, error: res.error };
    }
    const parsed = res.parsed;
    let applied = false;
    let modifiedFiles = [];
    if (parsed?.applied) {
      const winnerSnapshots = snapshotRegularFiles();
      if (!winnerSnapshots) {
        return { ok: false, applied: false, error: 'consensus-fix winner replaced target file with non-regular file' };
      }
      modifiedFiles = regularFiles.filter((rel) => !winnerSnapshots.get(rel).buf.equals(initialSnapshots.get(rel).buf));
      if (modifiedFiles.length > 0) {
        snapshotsToRestore = winnerSnapshots;
        applied = true;
      }
    }
    return {
      ok: true,
      applied,
      modifiedFiles,
      survivors: applied ? (parsed.survivors?.length ?? 0) : 0,
      allDivergent: !!parsed.allDivergent,
    };
    } finally {
      try {
        const postAdlcSt = lstatSync(cfAdlcDir, { throwIfNoEntry: false });
        if (postAdlcSt && !postAdlcSt.isSymbolicLink() && postAdlcSt.isDirectory()) {
          for (const e of readdirSync(cfAdlcDir)) {
            if (e.startsWith('tmp-') && !cfPreAdlcTmp.has(e)) {
              forceRemoveTree(join(cfAdlcDir, e));
            }
          }
          if (!cfHadAdlc && readdirSync(cfAdlcDir).length === 0) {
            rmdirSync(cfAdlcDir);
          }
        }
      } catch {}
    }
  } catch (err) {
    return { ok: false, applied: false, error: err?.message ?? String(err) };
  } finally {
    if (invokedAdlc) {
      try {
        purgeNestedGitAndRestoreWritePerms(worktree, {
          unlinkEscapingSymlinks: true,
          purgeAtomicTemps: true,
        });
      } catch {}
      if (isEphemeralWt && hasCommittedHead && gWt) {
        try { gWt('reset', '-q', 'HEAD', '--', '.'); } catch {}
        try { gWt('clean', '-ffdx', ...CONSENSUS_ROOT_CLEAN_EXCLUDES); } catch {}
        try { gWt('checkout', '-f', 'HEAD', '--', '.'); } catch {}
      }
      if (snapshotsToRestore) {
        try { restoreRegularSnapshots(snapshotsToRestore); } catch {}
      }
    }
    if (sandboxTmpDir) {
      try { forceRemoveTree(sandboxTmpDir); } catch {}
    }
  }
}

/**
 * Record a gate outcome as append-only, attestable evidence (ADLC F5/C-manifest).
 */
export async function recordGate({ repo, gateName, ticketId, data, adlcBin, env = process.env }) {
  const args = ['gate-manifest', 'record', gateName, '--ticket', ticketId];
  if (data !== undefined) args.push('--data', JSON.stringify(data));
  const effectiveEnv = env ? { ...process.env, ...env } : process.env;
  try {
    await execFileAuthenticatedAdlc(
      adlcBin,
      args,
      { cwd: repo, timeout: GATE_MANIFEST_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, env: effectiveEnv },
      { repo, env: effectiveEnv },
    );
    return { ok: true };
  } catch (err) {
    console.warn(`[agb] advisory audit gate ${gateName} degraded for ${ticketId}: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

/**
 * Post-hoc rail check (ADLC C5), calling `adlc rails-guard`. Fails closed.
 */
export async function checkRailsGuard({ worktree, base, rails, adlcBin, env = process.env }) {
  const args = ['--base', base, '--json'];
  for (const r of rails) args.push('--rails', r);
  const res = await runAdlcTool({
    tool: 'rails-guard',
    args,
    cwd: worktree,
    timeoutMs: RAILS_GUARD_TIMEOUT_MS,
    adlcBin,
    repo: worktree,
    env,
  });
  if (!res.ok) {
    if (res.exitCode === 0 && res.unparseable) {
      return { violations: ['adlc rails-guard operational error: unparseable --json output'], operationalError: true };
    }
    return { violations: [`adlc rails-guard operational error: ${res.error}`], operationalError: true };
  }
  const parsed = res.parsed;
  if (res.exitCode === 0) {
    if (parsed?.railGlobError) {
      return { violations: [`adlc rails-guard operational error: invalid rail glob: ${parsed.railGlobError}`], operationalError: true };
    }
    return { violations: [] };
  }
  const violations = (parsed?.violations ?? []).map((v) => v.file ?? JSON.stringify(v));
  if (violations.length === 0 || parsed?.railGlobError) {
    return { violations: [`adlc rails-guard operational error: exit without violations${parsed?.railGlobError ? ` (invalid rail glob: ${parsed.railGlobError})` : ''}`], operationalError: true };
  }
  return { violations };
}

/**
 * Live in-session rail enforcement (ADLC P3) contract handshake (B12).
 * Prefers the bundled companion plugin (`adlc-antigravity`); when unconfigured
 * (`AGB_PLUGIN_DIR` unset or bundled) and `adlc-antigravity` is absent, also
 * recognizes an installed `adlc-gemini` companion plugin speaking the same
 * `adlcContract` handshake.
 */
export function checkEnforcementAvailable(repo, { env = process.env, bundled = IS_BUNDLED, home = (bundled ? null : env.AGB_HOME_DIR) || homedir() } = {}) {
  if (!existsSync(join(repo, '.adlc'))) {
    return { available: false, reason: 'target repo is not ADLC-initialized (no .adlc/ directory) — live rail enforcement disabled, post-hoc adlc rails-guard still runs' };
  }
  const primaryDir = pluginManifestDir({ env, bundled, home });
  let pluginName = ADLC_ANTIGRAVITY_PLUGIN_NAME;
  let contract = readPluginContract({ dir: primaryDir });
  if (contract.status === 'unreadable' && !bundled && !env.AGB_PLUGIN_DIR) {
    let primaryAbsent = false;
    try {
      lstatSync(join(primaryDir, 'plugin.json'));
    } catch (err) {
      primaryAbsent = err?.code === 'ENOENT';
    }
    if (primaryAbsent) {
      const geminiDir = join(pluginsDirFor(home), ADLC_GEMINI_PLUGIN_NAME);
      try {
        lstatSync(join(geminiDir, 'plugin.json'));
        pluginName = ADLC_GEMINI_PLUGIN_NAME;
        contract = readPluginContract({ dir: geminiDir });
      } catch {
        // adlc-gemini absent or plugins path inaccessible: retain primary unreadable result
      }
    }
  }
  switch (contract.status) {
    case 'compatible':
      return { available: true, reason: null };
    case 'incompatible':
      return {
        available: false,
        abort: true,
        reason:
          `installed ${pluginName} plugin declares adlcContract ${contract.contract}, but this ` +
          `antigravity-booster projects contract ${SUPPORTED_PLUGIN_CONTRACT} — refusing to run: a version-skewed ` +
          `plugin would enforce a different tickets/hook contract than the booster generates. ` +
          (contract.contract > SUPPORTED_PLUGIN_CONTRACT
            ? 'Upgrade antigravity-booster so it speaks the newer plugin contract.'
            : `Upgrade the ${pluginName} plugin (agb bootstrap) so it speaks the contract this booster projects.`),
      };
    case 'tolerant':
      return { available: false, reason: `installed ${pluginName} plugin manifest declares no adlcContract field (older plugin) — cannot confirm it speaks booster contract ${SUPPORTED_PLUGIN_CONTRACT}; live rail enforcement disabled, post-hoc adlc rails-guard still runs` };
    case 'unreadable':
    case 'corrupt':
    default:
      return { available: false, reason: `${pluginName} plugin manifest unreadable (${contract.error}) — treating as not installed; live rail enforcement disabled, post-hoc adlc rails-guard still runs` };
  }
}

import { buildContextSlice, verifySymbolScopeDiff } from './context-slice.mjs';
import {
  shouldRunTddSplit,
  partitionTddScopes,
  promoteTestsToBuilderRails,
  verifyRedPhaseTests,
} from './tdd-split.mjs';
import {
  deriveImpactedTests,
  planSpeculativeMergeBatches,
  bisectFailedBatch,
} from './test-impact.mjs';
import { BanditModelRouter } from './bandit-router.mjs';
import { syncOverviewPaneState } from './overview-pane.mjs';
import { verifyGateScriptIntegrity } from './plan-integrity.mjs';
import { materializeWorktreeNodeModules, removeMaterializedNodeModules } from './worktrees.mjs';
import { runLearnedChecks } from './distill.mjs';
import {
  collectHoldoutMaskDirs,
  shouldRunHoldoutScenarios,
  resolveHoldoutDir,
  stageHoldoutScenarios,
  listHoldoutScenarios,
  runHoldoutScenarios,
} from './holdout.mjs';
import { startDigitalTwins } from './twins.mjs';
import { selectRiskTieredProsecutor } from './models.mjs';

export {
  buildContextSlice,
  verifySymbolScopeDiff,
  shouldRunTddSplit,
  partitionTddScopes,
  promoteTestsToBuilderRails,
  verifyRedPhaseTests,
  deriveImpactedTests,
  planSpeculativeMergeBatches,
  bisectFailedBatch,
  BanditModelRouter,
  syncOverviewPaneState,
  selectRiskTieredProsecutor,
};

/**
 * Select a cross-family prosecutor before acquiring a quota pool lease using
 * the precheck's blast radius and ticket tier.
 */
export function selectPreLeaseProsecutor(
  builderModel,
  { precheck = null, ticket = {}, pools = null } = {}
) {
  return selectRiskTieredProsecutor(builderModel, {
    blastRadius: precheck?.blastRadius?.level ?? 'high',
    ticketTier: ticket?.tier ?? 'mid',
    pools,
  });
}

/**
 * Wave 4 Dark-Factory P5 post-gate checks:
 *   1. Deterministic `.adlc/learned-checks.json` evaluation (loaded from trusted host `repo`,
 *      evaluated over `changedFiles` in `worktree`).
 *   2. Sealed Holdout Scenarios (`shouldRunHoldoutScenarios(ticket, plan)`): stages inline
 *      `ticket.holdout_scenarios`, discovers pre-staged `<plugin_data>/holdouts/...` suites,
 *      or invokes `authorHoldoutFn` once per ticket, then runs `runHoldoutScenarios` inside
 *      the OS sandbox and returns ONLY sanitized behavioral symptoms on failure.
 */
export async function executePostGateDarkFactoryChecks({
  repo,
  worktree,
  ticket = {},
  plan = {},
  runId = 'default',
  changedFiles = [],
  runAdlcBin,
  twinHandle = null,
  authoredHoldoutCache = new Map(),
  authorHoldoutFn = null,
  sandbox = true,
  env = process.env,
} = {}) {
  const effectiveEnv = env ? { ...process.env, ...env } : process.env;
  // 1. Executable Learned Invariants (.adlc/learned-checks.json on trusted host repo)
  const hostChecksPath = join(repo, '.adlc', 'learned-checks.json');
  const lcRes = runLearnedChecks(worktree, {
    changedFiles,
    checksPath: hostChecksPath,
  });
  if (!lcRes.ok) {
    await recordGate({
      repo,
      gateName: 'learned-checks',
      ticketId: ticket.id,
      data: {
        ok: false,
        violations: lcRes.violations?.length ?? 0,
        error: lcRes.error ?? null,
      },
      adlcBin: runAdlcBin,
      env: effectiveEnv,
    });
    const detail = lcRes.error
      ? lcRes.error
      : (lcRes.violations ?? [])
          .slice(0, 10)
          .map((v) => `  - [${v.checkId}] ${v.file}:${v.line}: ${v.description}`)
          .join('\n');
    return {
      ok: false,
      kind: 'learned_checks_failed',
      error: `learned-checks gate failed:\n${detail}`,
    };
  }
  if (lcRes.exists) {
    await recordGate({
      repo,
      gateName: 'learned-checks',
      ticketId: ticket.id,
      data: { ok: true, checkedFiles: lcRes.checkedFiles },
      adlcBin: runAdlcBin,
      env: effectiveEnv,
    });
  }

  // 2. Sealed Holdout Scenarios
  if (!shouldRunHoldoutScenarios(ticket, plan)) {
    return { ok: true };
  }

  let cached = authoredHoldoutCache.get(ticket.id) ?? null;
  if (!cached) {
    if (Array.isArray(ticket.holdout_scenarios) && ticket.holdout_scenarios.length > 0) {
      const st = stageHoldoutScenarios({
        repo,
        runId,
        ticketId: ticket.id,
        scenarios: ticket.holdout_scenarios,
        env: effectiveEnv,
      });
      if (!st.ok) {
        return {
          ok: false,
          kind: 'holdout_staging_failed',
          tampered: Boolean(st.tampered),
          error: `sealed holdout staging failed: ${st.error}`,
        };
      }
      cached = { mode: 'explicit', files: st.files };
      authoredHoldoutCache.set(ticket.id, cached);
    } else {
      let existingFiles = [];
      for (const candidateRunId of [runId, 'default']) {
        try {
          const listed = listHoldoutScenarios({
            repo,
            runId: candidateRunId,
            ticketId: ticket.id,
            env: effectiveEnv,
          });
          if (listed.ok && listed.suites.length > 0) {
            const suiteDir = resolveHoldoutDir({
              repo,
              runId: candidateRunId,
              ticketId: ticket.id,
              env: effectiveEnv,
            });
            existingFiles = listed.suites[0].files.map((f) => join(suiteDir, f.filename));
            break;
          }
        } catch (err) {
          if (err?.code === 'ESYMLINK') {
            return {
              ok: false,
              kind: 'holdout_failed',
              tampered: true,
              error: `Holdout store integrity violation: ${err.message}`,
            };
          }
        }
      }

      if (existingFiles.length > 0) {
        cached = { mode: 'explicit', files: existingFiles };
        authoredHoldoutCache.set(ticket.id, cached);
      } else if (typeof authorHoldoutFn === 'function') {
        const authRes = await authorHoldoutFn(ticket);
        if (authRes?.ok && Array.isArray(authRes.files) && authRes.files.length > 0) {
          cached = { mode: 'authored', files: authRes.files };
        } else {
          await recordGate({
            repo,
            gateName: 'holdout-author',
            ticketId: ticket.id,
            data: { skipped: true, reason: authRes?.reason || 'unavailable' },
            adlcBin: runAdlcBin,
            env: effectiveEnv,
          });
          cached = { mode: 'degraded', files: [] };
        }
        authoredHoldoutCache.set(ticket.id, cached);
      } else {
        cached = { mode: 'degraded', files: [] };
        authoredHoldoutCache.set(ticket.id, cached);
      }
    }
  }

  if (!cached || !Array.isArray(cached.files) || cached.files.length === 0) {
    return { ok: true };
  }

  const materialized =
    worktree !== repo ? materializeWorktreeNodeModules(worktree, join(repo, 'node_modules')) : false;
  let ownedTwinHandle = null;
  let holdoutRes;
  try {
    const activeTwinHandle =
      twinHandle ??
      (Array.isArray(plan?.gate?.twins) && plan.gate.twins.length > 0
        ? (ownedTwinHandle = await startDigitalTwins(plan.gate.twins, { env: effectiveEnv }))
        : null);
    holdoutRes = await runHoldoutScenarios(cached.files, {
      candidateWorktree: worktree,
      sandbox,
      cleanScratch: worktree !== repo,
      twinHandle: activeTwinHandle,
      env: effectiveEnv,
    });
  } finally {
    if (ownedTwinHandle) {
      try { await ownedTwinHandle.stop(); } catch {}
    }
    if (materialized) removeMaterializedNodeModules(worktree);
  }

  await recordGate({
    repo,
    gateName: 'holdout',
    ticketId: ticket.id,
    data: {
      ok: holdoutRes.ok,
      passedCount: holdoutRes.passedCount,
      failedCount: holdoutRes.failedCount,
      tampered: Boolean(holdoutRes.tampered),
    },
    adlcBin: runAdlcBin,
    env: effectiveEnv,
  });

  if (!holdoutRes.ok) {
    return {
      ok: false,
      kind: 'holdout_failed',
      tampered: Boolean(holdoutRes.tampered),
      sandboxRefused: Boolean(holdoutRes.sandboxRefused),
      error: holdoutRes.summary,
    };
  }

  return { ok: true };
}

/**
 * v1.4 delegation wrapper: verify additive `ticket.symbol_scope` and `ticket.symbol_rails`
 * against a candidate worktree diff.
 */
export function runSymbolScopeVerification(ticket = {}, diffText = '', { repo = process.cwd() } = {}) {
  const symbolScope = Array.isArray(ticket?.symbol_scope) ? ticket.symbol_scope : [];
  const symbolRails = Array.isArray(ticket?.symbol_rails) ? ticket.symbol_rails : [];
  if (symbolScope.length === 0 && symbolRails.length === 0) {
    return { ok: true, violations: [] };
  }
  return verifySymbolScopeDiff(diffText, { symbolScope, symbolRails, repo });
}

/**
 * v1.4 delegation wrapper: pre-bake CodeGraph/static-AST context slice and evaluate
 * whether Cross-Pool Adversarial TDD Split applies to `ticket`.
 */
export function prepareTicketContextAndTdd(
  ticket = {},
  plan = {},
  { repo = process.cwd(), rootRepo = null, builderModel = '', writeArtifact = true, enabled } = {}
) {
  const contextSlice = buildContextSlice(ticket, {
    repo,
    rootRepo: rootRepo ?? repo,
    worktree: repo,
    writeArtifact,
    enabled,
  });
  const tddEnabled = shouldRunTddSplit(ticket, plan);
  const tddPartition = tddEnabled
    ? partitionTddScopes(ticket, { builderModel })
    : null;
  return {
    contextSlice,
    tddEnabled,
    tddPartition,
  };
}

/**
 * v1.4 delegation wrapper: resolve Strike-0 delta test gate vs. full final-merge gate.
 */
export function resolveTicketGateConfig(
  planGate = {},
  changedFiles = [],
  { repo = process.cwd(), rootRepo = null, phase = 'strike0', deltaGates = true, enabled } = {}
) {
  const fullTestCmd = planGate?.test || 'npm test';
  if (phase === 'merge' || !deltaGates || !Array.isArray(changedFiles) || changedFiles.length === 0) {
    return { ...planGate, test: fullTestCmd, fast: false, testFiles: [] };
  }
  const impact = deriveImpactedTests(changedFiles, {
    repo,
    rootRepo: rootRepo ?? repo,
    fallbackTestCmd: fullTestCmd,
    enabled,
  });
  return {
    ...planGate,
    test: impact.testCmd,
    fast: impact.fast,
    testFiles: impact.testFiles,
  };
}

/**
 * v1.4 delegation wrapper: group ready tickets into conflict-free speculative merge
 * batches and execute `batchGateRunner(batch)` with automatic $O(\log k)$ bisection
 * fallback when a multi-ticket batch gate fails.
 */
export async function executeSpeculativeMergeBatch(
  readyTickets = [],
  batchGateRunner,
  { repo = process.cwd(), maxBatchSize = 4 } = {}
) {
  const initialBatches = planSpeculativeMergeBatches(readyTickets, { repo, maxBatchSize });
  const merged = [];
  const failed = [];

  const processBatch = async (batch) => {
    if (!batch || batch.length === 0) return;
    const res = await batchGateRunner(batch);
    if (res?.ok) {
      for (const t of batch) merged.push(t.id ?? t);
      return;
    }
    if (batch.length === 1) {
      const single = batch[0];
      failed.push({ id: single.id ?? single, error: res?.error || 'batch merge gate failed' });
      return;
    }
    const [left, right] = bisectFailedBatch(batch);
    await processBatch(left);
    await processBatch(right);
  };

  for (const batch of initialBatches) {
    await processBatch(batch);
  }

  return { merged, failed, batches: initialBatches.length };
}

const AUTOFIX_CLEAN_EXCLUDES = Object.freeze([
  ':(exclude)AGENTS.md',
  ':(exclude).adlc',
  ':(exclude).adlc/**',
  ':(exclude).booster',
  ':(exclude).booster/**',
  ':(exclude).agb_home',
  ':(exclude).agb_home/**',
  ':(exclude)node_modules',
  ':(exclude)node_modules/**',
]);

function isExcludedProjectionPath(relPath) {
  return (
    relPath === 'AGENTS.md' ||
    relPath === '.adlc' ||
    relPath.startsWith('.adlc/') ||
    relPath === '.booster' ||
    relPath.startsWith('.booster/') ||
    relPath === '.agb_home' ||
    relPath.startsWith('.agb_home/') ||
    relPath === 'node_modules' ||
    relPath.startsWith('node_modules/')
  );
}

function hasSymlinkAlongRelPath(rootDir, relPath) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  let cur = rootDir;
  for (const seg of parts) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
      return true;
    }
  }
  return false;
}

function parsePorcelainZ(buf) {
  const tokens = buf.toString('utf8').split('\0');
  const entries = [];
  let i = 0;
  while (i < tokens.length && tokens[i]) {
    const token = tokens[i];
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') {
      const origPath = tokens[i + 1] || '';
      entries.push({ xy, path: filePath, origPath });
      i += 2;
    } else {
      entries.push({ xy, path: filePath, origPath: null });
      i += 1;
    }
  }
  return entries;
}

/**
 * Stripe-Minions-style deterministic `gate.autofix` blueprint node.
 * Runs post-candidate-commit (`preAutofixSha`), verifies `HEAD` immutability immediately
 * after execution, selectively stages changes ONLY on `builderChangedFiles` plus newly
 * created untracked in-scope non-rail files, purges incidental out-of-scope and gitignored
 * side effects, and rolls back cleanly to `preAutofixSha` on any error.
 */
export async function runDeterministicAutofixNode({
  repo,
  worktreePath,
  baseRefSha,
  preAutofixSha,
  builderChangedFiles = [],
  baselinePkg = null,
  ticket = {},
  gate = null,
  runSandboxedCmd,
} = {}) {
  const baseChanged = Array.isArray(builderChangedFiles) ? [...builderChangedFiles] : [];
  if (
    !gate?.autofix ||
    typeof gate.autofix !== 'string' ||
    !gate.autofix.trim() ||
    !preAutofixSha ||
    preAutofixSha === baseRefSha ||
    typeof runSandboxedCmd !== 'function'
  ) {
    return { ok: true, applied: false, headSha: preAutofixSha, changedFiles: baseChanged };
  }

  let canonWorktree = worktreePath ? resolve(worktreePath) : '';
  let canonRepo = repo ? resolve(repo) : '';
  try { if (worktreePath && existsSync(worktreePath)) canonWorktree = realpathSync(worktreePath); } catch {}
  try { if (repo && existsSync(repo)) canonRepo = realpathSync(repo); } catch {}
  if (!canonWorktree || !canonRepo || canonWorktree === canonRepo) {
    return {
      ok: false,
      rolledBack: false,
      headSha: preAutofixSha,
      changedFiles: baseChanged,
      reason: 'autofix_refused_root_repo',
      error: 'refusing to execute gate.autofix directly in root repository',
    };
  }

  const gitEnv = { ...sanitizedGitEnv(), GIT_NO_REPLACE_OBJECTS: 'yes' };
  const g = (cwd, ...args) =>
    execFileSync('git', ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, ...args], {
      cwd,
      encoding: 'utf8',
      env: gitEnv,
    }).trim();

  if (baselinePkg) {
    try {
      const candPkgPath = join(worktreePath, 'package.json');
      if (!existsSync(candPkgPath)) {
        throw new Error('candidate deleted package.json');
      }
      const candPkg = JSON.parse(readFileSync(candPkgPath, 'utf8'));
      verifyGateScriptIntegrity(candPkg, baselinePkg, gate.autofix);
    } catch (err) {
      return {
        ok: false,
        tampered: true,
        rolledBack: false,
        headSha: preAutofixSha,
        changedFiles: baseChanged,
        error: err.message,
      };
    }
  }

  const cleanIgnoredAndUntracked = () => {
    purgeNestedGitAndRestoreWritePerms(worktreePath);
    execFileSync(
      'git',
      ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'clean', '-ffdx', '--', ...AUTOFIX_CLEAN_EXCLUDES],
      { cwd: worktreePath, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }
    );
  };

  const rollbackToPreAutofix = () => {
    try {
      purgeNestedGitAndRestoreWritePerms(worktreePath);
      execFileSync(
        'git',
        ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'reset', '--hard', preAutofixSha],
        { cwd: worktreePath, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      cleanIgnoredAndUntracked();
      const verifiedSha = g(worktreePath, 'rev-parse', 'HEAD');
      if (verifiedSha !== preAutofixSha) {
        return {
          ok: false,
          fatalRollbackError: true,
          error: `rollback HEAD mismatch: expected ${preAutofixSha}, got ${verifiedSha}`,
        };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        fatalRollbackError: true,
        error: `autofix rollback failed: ${err.message}`,
      };
    }
  };

  let cmdRes;
  try {
    cmdRes = await runSandboxedCmd(gate.autofix, worktreePath);
  } catch (err) {
    const rb = rollbackToPreAutofix();
    if (rb.fatalRollbackError) return rb;
    return {
      ok: false,
      rolledBack: true,
      headSha: preAutofixSha,
      changedFiles: baseChanged,
      reason: 'autofix_exception',
      error: err.message,
    };
  }

  let postCmdSha;
  try {
    postCmdSha = g(worktreePath, 'rev-parse', 'HEAD');
  } catch (err) {
    const rb = rollbackToPreAutofix();
    if (rb.fatalRollbackError) return rb;
    return {
      ok: false,
      rolledBack: true,
      headSha: preAutofixSha,
      changedFiles: baseChanged,
      reason: 'autofix_git_corrupted',
      error: err.message,
    };
  }

  if (postCmdSha !== preAutofixSha || !cmdRes?.ok) {
    const rb = rollbackToPreAutofix();
    if (rb.fatalRollbackError) return rb;
    return {
      ok: false,
      rolledBack: true,
      headSha: preAutofixSha,
      changedFiles: baseChanged,
      reason: postCmdSha !== preAutofixSha ? 'autofix_mutated_head' : 'autofix_failed',
    };
  }

  try {
    // Wipe any index staging performed by the autofix script itself (`git add`)
    // before inspecting working-tree modifications against preAutofixSha.
    execFileSync(
      'git',
      ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'reset', '-q', preAutofixSha, '--', '.'],
      { cwd: worktreePath, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const statusBuf = execFileSync(
      'git',
      ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'status', '--porcelain=v1', '--ignore-submodules=all', '-z', '-uall'],
      { cwd: worktreePath, env: gitEnv }
    );
    const statusEntries = parsePorcelainZ(statusBuf);
    const builderSet = new Set(baseChanged.map((p) => String(p).replace(/\\/g, '/')));
    const scopeGlobs = Array.isArray(ticket?.scope) ? ticket.scope : [];
    const railGlobs = Array.isArray(ticket?.rails) ? ticket.rails : [];

    const eligiblePaths = [];
    const ineligibleTrackedPaths = [];

    for (const ent of statusEntries) {
      const p = String(ent.path || '').replace(/\\/g, '/');
      if (!p || isExcludedProjectionPath(p)) continue;
      const norm = path.posix.normalize(p);
      const safeRel =
        norm === p &&
        !p.startsWith('/') &&
        !p.startsWith('\\') &&
        !p.split('/').some((s) => s === '.' || s === '..');
      const matchesRail = railGlobs.some((r) => globMatch(r, p));
      const isSymlink = !safeRel || hasSymlinkAlongRelPath(worktreePath, p);

      if (safeRel && !matchesRail && !isSymlink) {
        if (builderSet.has(p) && ent.xy !== '??') {
          eligiblePaths.push(p);
          continue;
        }
        if (
          ent.xy === '??' &&
          (scopeGlobs.length === 0 || scopeGlobs.some((gl) => globMatch(gl, p)))
        ) {
          eligiblePaths.push(p);
          continue;
        }
      }

      if (ent.xy !== '??') {
        ineligibleTrackedPaths.push(p);
        if (ent.origPath) ineligibleTrackedPaths.push(ent.origPath);
      }
    }

    if (ineligibleTrackedPaths.length > 0) {
      execFileSync(
        'git',
        ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'checkout', preAutofixSha, '--', ...new Set(ineligibleTrackedPaths)],
        { cwd: worktreePath, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    }

    if (eligiblePaths.length > 0) {
      execFileSync(
        'git',
        ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'add', '-A', '--', ...new Set(eligiblePaths)],
        { cwd: worktreePath, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }
      );
    }

    cleanIgnoredAndUntracked();

    const stagedNames = g(worktreePath, 'diff', '--cached', '--name-only');
    if (!stagedNames) {
      return { ok: true, applied: false, headSha: preAutofixSha, changedFiles: baseChanged };
    }

    execFileSync(
      'git',
      ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', 'commit', '--no-verify', '--no-gpg-sign', '--no-status', '-q', '-m', 'agb: deterministic autofix'],
      { cwd: worktreePath, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }
    );

    const postCheck = verifyScopeAndAntiNoOp(repo, worktreePath, baseRefSha, ticket);
    if (!postCheck.ok) {
      const rb = rollbackToPreAutofix();
      if (rb.fatalRollbackError) return rb;
      return {
        ok: false,
        rolledBack: true,
        headSha: preAutofixSha,
        changedFiles: baseChanged,
        reason: postCheck.error || 'post_autofix_scope_failed',
      };
    }

    if (baselinePkg) {
      const candPkgPath = join(worktreePath, 'package.json');
      if (!existsSync(candPkgPath)) {
        const rb = rollbackToPreAutofix();
        if (rb.fatalRollbackError) return rb;
        return {
          ok: false,
          rolledBack: true,
          headSha: preAutofixSha,
          changedFiles: baseChanged,
          reason: 'autofix_deleted_package_json',
        };
      }
      const postCandPkg = JSON.parse(readFileSync(candPkgPath, 'utf8'));
      for (const cmd of [gate?.autofix, gate?.build, gate?.test].filter(Boolean)) {
        verifyGateScriptIntegrity(postCandPkg, baselinePkg, cmd);
      }
    }

    const newHeadSha = g(worktreePath, 'rev-parse', 'HEAD');
    return {
      ok: true,
      applied: true,
      headSha: newHeadSha,
      changedFiles: postCheck.changedFiles,
    };
  } catch (err) {
    const rb = rollbackToPreAutofix();
    if (rb.fatalRollbackError) return rb;
    return {
      ok: false,
      rolledBack: true,
      headSha: preAutofixSha,
      changedFiles: baseChanged,
      reason: 'autofix_postcheck_failed',
      error: err.message,
    };
  }
}

