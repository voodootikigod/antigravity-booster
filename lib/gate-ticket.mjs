// Zero-agy Deterministic ADLC P5 Ticket Prosecutor (`agb gate-ticket <ticket-id>`).
//
// Designed for Antigravity Web Standalone, Remote Agents (`jetski`), Cloud VMs,
// and CI environments where no child `agy` binary is present: executes 100%
// deterministic verification against a ticket shard in `.adlc/tickets/`:
//   1. Ticket & active-rail store resolution (fails closed on missing/corrupt store)
//   2. Scope confinement, physical symlink containment, rail check & anti-no-op
//   3. `adlc rails-guard` enforcement when rails are active
//   4. Sandboxed build + test gate commands (`runGates`)
//   5. Learned repository invariant checks (`.adlc/learned-checks.json`)
//   6. Optional `adlc hollow-test` diff-scoped mutation gate on committed JS/TS diffs
//   7. Advisory `adlc gate-manifest` recording

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync } from 'node:fs';
import path, { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { globMatch } from '@adlc/core/tickets';
import { resolveTicket, unionActiveRails } from './active-rails.mjs';
import { assertNoLegacyTicketStore } from './adlc-bridge.mjs';
import { runBrowserGate } from './browser-gate.mjs';
import { runLearnedChecks } from './distill.mjs';
import { runMaskedWorktreeGates } from './holdout.mjs';
import { TICKET_ID_RE } from './plan-integrity.mjs';
import { runHollowTest } from './prosecute.mjs';
import { sanitizedGitEnv } from './run-integrity.mjs';
import { checkRailsGuard, recordGate, verifyScopeAndAntiNoOp } from './scheduler-verify.mjs';
import {
  cleanEmptyNodeModules,
  cleanupAdlcInflightAndRestoreHead,
  createIntegrationWorktree,
  findNestedWorktreeGitEntry,
  forceRemoveTree,
  isEphemeralAgbWorktree,
  isNodeModulesEntryName,
  isVerifiedTrustedRootNodeModules,
  materializeWorktreeNodeModules,
  purgeNestedGitAndRestoreWritePerms,
  removeMaterializedNodeModules,
} from './worktrees.mjs';

export function resolveNullHooksPath(plat = process.platform) {
  return plat === 'win32' ? 'NUL' : '/dev/null';
}

const SOURCE_CODE_EXT_RE = /\.(?:m|c)?[jt]sx?$/;
const TEST_OR_SPEC_PATH_RE = /(?:^|\/)(?:tests?|specs?|__tests__)\/|\.(?:test|spec)\.(?:m|c)?[jt]sx?$/i;
const IGNORED_META_PREFIXES = ['.adlc/tickets/', '.booster/', '.agb_home/'];

function gitExec(cwd, args) {
  return execFileSync(
    'git',
    [
      '--no-replace-objects',
      '-c',
      `core.hooksPath=${resolveNullHooksPath()}`,
      '-c',
      'core.fsmonitor=',
      '-c',
      'diff.external=',
      '-c',
      'submodule.recurse=no',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      input: '',
      stdio: 'pipe',
      env: { ...sanitizedGitEnv(), GIT_NO_REPLACE_OBJECTS: 'yes' },
    },
  );
}

function isIgnoredMetaPath(relPath, { isRootRepo, isEphemeralWt }) {
  if (isEphemeralWt && relPath === 'AGENTS.md') return true;
  if (
    relPath === '.agb_home' ||
    relPath === '.booster' ||
    relPath === '.adlc/tickets'
  ) {
    return true;
  }
  if (isRootRepo && (relPath === '.worktrees' || relPath.startsWith('.worktrees/'))) return true;
  return IGNORED_META_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function collectAllNestedNodeModules(rootDir, { skipRootWorktreesDir }) {
  const found = new Set();
  const rootSt = lstatSync(rootDir, { bigint: true, throwIfNoEntry: false });
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return found;
  const visited = new Set();
  const stack = [{ dir: rootDir, rel: '', st: rootSt }];
  while (stack.length > 0) {
    const { dir, rel, st } = stack.pop();
    if (st.ino > 0n) {
      const key = `${st.dev}:${st.ino}`;
      if (visited.has(key)) continue;
      visited.add(key);
    }
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name || name === '.' || name === '..') continue;
      if (!rel && (name === '.git' || isNodeModulesEntryName(name))) continue;
      if (skipRootWorktreesDir && !rel && name === '.worktrees') {
        const wtSt = lstatSync(join(dir, name), { throwIfNoEntry: false });
        if (wtSt && !wtSt.isSymbolicLink() && wtSt.isDirectory()) continue;
      }
      const childRel = rel ? `${rel}/${name}` : name;
      if (rel && isNodeModulesEntryName(name)) {
        found.add(childRel);
        continue;
      }
      const cst = lstatSync(join(dir, name), { bigint: true, throwIfNoEntry: false });
      if (!cst || cst.isSymbolicLink() || !cst.isDirectory()) continue;
      stack.push({ dir: join(dir, name), rel: childRel, st: cst });
    }
  }
  return found;
}

function hashWorkingTreeEntry(fullPath) {
  const st = lstatSync(fullPath, { throwIfNoEntry: false });
  if (!st) return 'MISSING';
  if (st.isSymbolicLink()) {
    try {
      return `LINK:${readlinkSync(fullPath)}`;
    } catch {
      return 'LINK_ERR';
    }
  }
  if (st.isFile()) {
    try {
      const digest = createHash('sha256').update(readFileSync(fullPath)).digest('hex');
      return `FILE:${st.mode & 0o777}:${digest}`;
    } catch {
      return 'FILE_ERR';
    }
  }
  return `OTHER:${st.mode}`;
}

function hashAdlcControlState(realRepo, candidateDir) {
  const h = createHash('sha256');
  const addDirListing = (label, dirPath) => {
    const dst = lstatSync(dirPath, { throwIfNoEntry: false });
    if (!dst) {
      h.update(`${label}:ABSENT\n`);
      return;
    }
    if (dst.isSymbolicLink() || !dst.isDirectory()) {
      h.update(`${label}:${hashWorkingTreeEntry(dirPath)}\n`);
      return;
    }
    let names = [];
    try {
      names = readdirSync(dirPath).filter((n) => !n.startsWith('tmp-')).sort();
    } catch {}
    h.update(`${label}:DIR:${names.length}\n`);
    for (const n of names) {
      const child = join(dirPath, n);
      const cst = lstatSync(child, { throwIfNoEntry: false });
      if (cst && !cst.isSymbolicLink() && cst.isDirectory()) {
        addDirListing(`${label}/${n}`, child);
      } else {
        h.update(`${label}/${n}:${hashWorkingTreeEntry(child)}\n`);
      }
    }
  };
  h.update(`repo-agents:${hashWorkingTreeEntry(join(realRepo, 'AGENTS.md'))}\n`);
  addDirListing('repo-adlc', join(realRepo, '.adlc'));
  if (candidateDir !== realRepo) {
    addDirListing('cand-adlc', join(candidateDir, '.adlc'));
  }
  return h.digest('hex');
}

function cleanEphemeralNonTicketAdlc(candidateDir) {
  const adlcDir = join(candidateDir, '.adlc');
  const st = lstatSync(adlcDir, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    try { forceRemoveTree(adlcDir); } catch {}
    return;
  }
  let entries = [];
  try {
    entries = readdirSync(adlcDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name || name === '.' || name === '..' || name === 'tickets') continue;
    const rel = `.adlc/${name}`;
    try {
      gitExec(candidateDir, ['checkout', '-f', 'HEAD', '--', rel]);
    } catch {
      try { forceRemoveTree(join(adlcDir, name)); } catch {}
    }
    try {
      gitExec(candidateDir, ['clean', '-ffdx', '--', rel]);
    } catch {}
  }
  try {
    if (readdirSync(adlcDir).length === 0) {
      rmdirSync(adlcDir);
    }
  } catch {}
}

const UNSAFE_WORKTREE_GIT_CONFIG_KEY_RE =
  /^(?:filter\.|diff\.|merge\.|alias\.|include\.|includeif\.|protocol\.|credential\.|gpg\.|transfer\.|uploadpack\.|receivepack\.|core\.(?:sshcommand|askpass|fsmonitor|hookspath|gitproxy|pager|editor|alternateobjectdirectories))/i;

function verifyCandidateWorktreeGitDir(realRepo, candidateDir) {
  const dotGit = join(candidateDir, '.git');
  const dotGitSt = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!dotGitSt || dotGitSt.isSymbolicLink() || !dotGitSt.isFile()) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Security violation: candidate worktree .git pointer must be a regular file: ${dotGit}`,
    };
  }
  const content = readFileSync(dotGit, 'utf8').trim();
  const match = /^gitdir:\s*(.+)$/.exec(content);
  if (!match) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Security violation: invalid .git pointer format in candidate worktree: ${dotGit}`,
    };
  }
  const rawGitDir = resolve(candidateDir, match[1].trim());
  const rawGitDirSt = lstatSync(rawGitDir, { bigint: true, throwIfNoEntry: false });
  if (!rawGitDirSt || rawGitDirSt.isSymbolicLink() || !rawGitDirSt.isDirectory()) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Security violation: candidate worktree gitdir is missing or not a regular directory: ${rawGitDir}`,
    };
  }
  let realGitDir;
  let realCommonGitDir;
  try {
    realGitDir = realpathSync(rawGitDir);
    const commonRaw = gitExec(realRepo, ['rev-parse', '--git-common-dir']).trim();
    realCommonGitDir = realpathSync(resolve(realRepo, commonRaw));
  } catch (err) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Security violation: cannot verify candidate worktree gitdir provenance: ${err?.message ?? err}`,
    };
  }
  const allowedRoots = [join(realCommonGitDir, 'worktrees'), join(realRepo, '.worktrees', '.attempt_git')];
  const attemptRoot = join(realRepo, '.worktrees', '.attempt_git');
  if (existsSync(attemptRoot)) {
    try {
      allowedRoots.push(realpathSync(attemptRoot));
    } catch {}
  }
  const underAllowed = allowedRoots.some((root) => realGitDir.startsWith(root + path.sep));
  if (!underAllowed) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Security violation: candidate worktree .git pointer redirected outside repository worktree metadata: ${realGitDir}`,
    };
  }

  const realGitDirSt = lstatSync(realGitDir, { bigint: true, throwIfNoEntry: false });
  if (!realGitDirSt || realGitDirSt.isSymbolicLink() || !realGitDirSt.isDirectory()) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Security violation: candidate worktree gitdir is not a regular directory: ${realGitDir}`,
    };
  }
  const visited = new Set();
  const stack = [{ dir: realGitDir, rel: '', st: realGitDirSt }];
  while (stack.length > 0) {
    const { dir, rel, st } = stack.pop();
    if (st.ino > 0n) {
      const key = `${st.dev}:${st.ino}`;
      if (visited.has(key)) continue;
      visited.add(key);
    }
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Security violation: unreadable directory in candidate worktree gitdir: ${rel || '.'}`,
      };
    }
    for (const ent of entries) {
      if (!ent || ent === '.' || ent === '..') continue;
      const childRel = rel ? `${rel}/${ent}` : ent;
      const childPath = join(dir, ent);
      const cst = lstatSync(childPath, { bigint: true, throwIfNoEntry: false });
      if (!cst) continue;
      if (cst.isSymbolicLink()) {
        return {
          ok: false,
          kind: 'scope_violation',
          error: `Security violation: symbolic link in candidate worktree gitdir rejected: ${childRel}`,
        };
      }
      if (childRel === 'info/attributes' || childRel === 'info/grafts') {
        return {
          ok: false,
          kind: 'scope_violation',
          error: `Security violation: unauthorized ${childRel} in candidate worktree gitdir`,
        };
      }
      if (childRel.startsWith('hooks/') && cst.isFile() && !ent.endsWith('.sample')) {
        return {
          ok: false,
          kind: 'scope_violation',
          error: `Security violation: unauthorized hook script in candidate worktree gitdir: ${childRel}`,
        };
      }
      if (cst.isDirectory()) {
        stack.push({ dir: childPath, rel: childRel, st: cst });
      } else if (!cst.isFile()) {
        return {
          ok: false,
          kind: 'scope_violation',
          error: `Security violation: non-regular entry in candidate worktree gitdir rejected: ${childRel}`,
        };
      }
    }
  }

  const isUnderCommonWorktrees = realGitDir.startsWith(join(realCommonGitDir, 'worktrees') + path.sep);
  const commondirFile = join(realGitDir, 'commondir');
  let commondirSt;
  try {
    commondirSt = lstatSync(commondirFile, { throwIfNoEntry: false });
  } catch (err) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Security violation: cannot stat commondir in candidate worktree gitdir: ${err?.message ?? err}`,
    };
  }
  if (commondirSt) {
    if (!isUnderCommonWorktrees) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: 'Security violation: unauthorized commondir in standalone attempt gitdir',
      };
    }
    if (commondirSt.isSymbolicLink() || !commondirSt.isFile()) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: 'Security violation: candidate worktree commondir must be a regular file',
      };
    }
    let rawCommondir;
    try {
      rawCommondir = readFileSync(commondirFile, 'utf8');
    } catch (err) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Security violation: unreadable commondir in candidate worktree gitdir: ${err?.message ?? err}`,
      };
    }
    const strippedCommondir = rawCommondir.replace(/[\r\n]+$/, '');
    if (
      !strippedCommondir ||
      strippedCommondir !== strippedCommondir.trim() ||
      strippedCommondir.includes('\r') ||
      strippedCommondir.includes('\n')
    ) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: 'Security violation: malformed whitespace or control characters in candidate worktree commondir',
      };
    }
    let resolvedCommonTarget = '';
    try {
      resolvedCommonTarget = realpathSync(resolve(realGitDir, strippedCommondir));
    } catch {}
    if (resolvedCommonTarget !== realCommonGitDir) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: 'Security violation: candidate worktree commondir redirected outside repository common gitdir',
      };
    }
  }

  for (const objRel of ['objects', join('objects', 'info')]) {
    let dirSt;
    try {
      dirSt = lstatSync(join(realGitDir, objRel), { throwIfNoEntry: false });
    } catch (err) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Security violation: cannot stat ${objRel} in candidate worktree gitdir: ${err?.message ?? err}`,
      };
    }
    if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Security violation: candidate worktree ${objRel} must be a regular directory`,
      };
    }
  }

  const alternatesFile = join(realGitDir, 'objects', 'info', 'alternates');
  let alternatesSt;
  try {
    alternatesSt = lstatSync(alternatesFile, { throwIfNoEntry: false });
  } catch (err) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Security violation: cannot stat objects/info/alternates in candidate worktree gitdir: ${err?.message ?? err}`,
    };
  }
  if (alternatesSt) {
    if (alternatesSt.isSymbolicLink() || !alternatesSt.isFile()) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: 'Security violation: candidate worktree objects/info/alternates must be a regular file',
      };
    }
    let rawAlternates;
    try {
      rawAlternates = readFileSync(alternatesFile, 'utf8');
    } catch (err) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Security violation: unreadable objects/info/alternates in candidate worktree gitdir: ${err?.message ?? err}`,
      };
    }
    let realCommonObjectsDir = '';
    try {
      realCommonObjectsDir = realpathSync(join(realCommonGitDir, 'objects'));
    } catch {}
    const altLines = rawAlternates.split('\n');
    for (const rawLine of altLines) {
      const line = process.platform === 'win32' && rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line === '' || line.startsWith('#')) continue;
      if (line.includes('\r') || line !== line.trim()) {
        return {
          ok: false,
          kind: 'scope_violation',
          error: 'Security violation: malformed whitespace or CR in candidate worktree objects/info/alternates',
        };
      }
      let resolvedAltTarget = '';
      try {
        resolvedAltTarget = realpathSync(resolve(join(realGitDir, 'objects'), line));
      } catch {}
      if (!realCommonObjectsDir || resolvedAltTarget !== realCommonObjectsDir) {
        return {
          ok: false,
          kind: 'scope_violation',
          error: `Security violation: unauthorized objects/info/alternates target in candidate worktree gitdir: ${line}`,
        };
      }
    }
  }

  for (const cfgName of ['config', 'config.worktree']) {
    const cfgPath = join(realGitDir, cfgName);
    const cfgSt = lstatSync(cfgPath, { throwIfNoEntry: false });
    if (!cfgSt) continue;
    let rawCfg;
    try {
      rawCfg = gitExec(realRepo, ['config', '--no-includes', '--file', cfgPath, '--list', '-z']);
    } catch (err) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Security violation: malformed or unreadable worktree ${cfgName}: ${err?.message ?? err}`,
      };
    }
    for (const rec of rawCfg.split('\0')) {
      if (!rec) continue;
      const [rawKey, ...valParts] = rec.split('\n');
      const key = rawKey.trim();
      const val = valParts.join('\n');
      if (key.toLowerCase() === 'core.hookspath' && val === resolveNullHooksPath()) {
        continue;
      }
      if (UNSAFE_WORKTREE_GIT_CONFIG_KEY_RE.test(key)) {
        return {
          ok: false,
          kind: 'scope_violation',
          error: `Security violation: unsafe git config key '${key}' in candidate worktree ${cfgName}`,
        };
      }
    }
  }
  return { ok: true, realGitDir };
}

function captureCandidateTreeSnapshot(
  candidateDir,
  { isRootRepo, isEphemeralWt, realRepo },
) {
  const headSha = gitExec(candidateDir, ['rev-parse', 'HEAD']).trim();
  const rawPorcelain = gitExec(candidateDir, ['status', '--porcelain=v1', '-uall', '-z']);
  const nonMetaEntries = new Map();
  const parts = rawPorcelain.split('\0');
  let idx = 0;
  while (idx < parts.length && parts[idx]) {
    const rec = parts[idx];
    const xy = rec.slice(0, 2);
    const p = rec.slice(3);
    idx += 1;
    if ((xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') && idx < parts.length) {
      const orig = parts[idx];
      idx += 1;
      if (orig && !isIgnoredMetaPath(orig, { isRootRepo, isEphemeralWt })) {
        nonMetaEntries.set(`orig:${orig}`, { status: xy, digest: 'RENAMED_FROM' });
      }
    }
    if (!p || isIgnoredMetaPath(p, { isRootRepo, isEphemeralWt })) continue;
    nonMetaEntries.set(p, { status: xy, digest: hashWorkingTreeEntry(join(candidateDir, p)) });
  }
  const nestedNodeModules = collectAllNestedNodeModules(candidateDir, {
    skipRootWorktreesDir: isRootRepo,
  });
  const candAdlcSt = lstatSync(join(candidateDir, '.adlc'), { throwIfNoEntry: false });
  const preExistingCandAdlcTmp = new Set();
  if (candAdlcSt && !candAdlcSt.isSymbolicLink() && candAdlcSt.isDirectory()) {
    try {
      for (const n of readdirSync(join(candidateDir, '.adlc'))) {
        if (n.startsWith('tmp-')) preExistingCandAdlcTmp.add(n);
      }
    } catch {}
  }
  return {
    headSha,
    hasRawDirt: rawPorcelain.length > 0,
    nonMetaEntries,
    nestedNodeModules,
    hadCandAdlc: Boolean(candAdlcSt),
    preExistingCandAdlcTmp,
    adlcControlDigest: realRepo ? hashAdlcControlState(realRepo, candidateDir) : null,
  };
}

function findWorkingTreeDrift(beforeMap, afterMap) {
  for (const [k, afterVal] of afterMap.entries()) {
    const beforeVal = beforeMap.get(k);
    if (!beforeVal || beforeVal.status !== afterVal.status || beforeVal.digest !== afterVal.digest) {
      return k.replace(/^orig:/, '');
    }
  }
  for (const k of beforeMap.keys()) {
    if (!afterMap.has(k)) return k.replace(/^orig:/, '');
  }
  return null;
}

function findNestedNodeModulesAlongPaths(candidateDir, changedPaths) {
  let realCand = resolve(candidateDir);
  try {
    realCand = realpathSync(candidateDir);
  } catch {}
  const checkedDirs = new Set();
  for (const rel of changedPaths ?? []) {
    if (!rel) continue;
    let cur = dirname(join(realCand, rel));
    while (cur && cur !== realCand && cur.startsWith(realCand + path.sep)) {
      if (checkedDirs.has(cur)) break;
      checkedDirs.add(cur);
      let names = [];
      try {
        names = readdirSync(cur);
      } catch {}
      for (const n of names) {
        if (isNodeModulesEntryName(n)) {
          return path.relative(realCand, join(cur, n)).split(path.sep).join('/');
        }
      }
      cur = dirname(cur);
    }
  }
  return null;
}

/**
 * Non-mutating scope, physical symlink containment, rail, and anti-no-op check
 * for in-place working trees (never creates surprise git commits).
 */
export function verifyWorkingTreeScope(realRepo, candidateDir, baseRefSha, ticket, activeRails = []) {
  const isRootRepo = candidateDir === realRepo;
  const isEphemeralWt = isEphemeralAgbWorktree(candidateDir);
  const nestedGit = findNestedWorktreeGitEntry(candidateDir, { skipRootWorktreesDir: isRootRepo });
  if (nestedGit) {
    return {
      ok: false,
      kind: 'scope_violation',
      error: `Physical containment escape (nested .git repository rejected): ${nestedGit}`,
    };
  }
  const lsFilesFlagsOut = gitExec(candidateDir, ['ls-files', '-v', '-z']);
  for (const flagEntry of lsFilesFlagsOut.split('\0')) {
    if (!flagEntry) continue;
    const tag = flagEntry[0];
    const flaggedPath = flagEntry.slice(2);
    if (tag === 'S' || (tag >= 'a' && tag <= 'z')) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Index skip-worktree or assume-unchanged flag rejected: ${flaggedPath}`,
      };
    }
  }
  const rawDiffModes = gitExec(candidateDir, ['diff', '--raw', '--no-renames', '-z', baseRefSha]);
  const cachedRawModes = gitExec(candidateDir, ['diff', '--cached', '--raw', '--no-renames', '-z', baseRefSha]);
  for (const rawStream of [
    { out: rawDiffModes, cached: false },
    { out: cachedRawModes, cached: true },
  ]) {
    const rawModeTokens = rawStream.out.split('\0');
    for (let mIdx = 0; mIdx + 1 < rawModeTokens.length; mIdx += 2) {
      const meta = rawModeTokens[mIdx];
      const mPath = rawModeTokens[mIdx + 1];
      if (!meta || !meta.startsWith(':') || !mPath) continue;
      const parts = meta.slice(1).trim().split(/\s+/);
      if (parts[0] === '160000' || parts[1] === '160000') {
        return {
          ok: false,
          kind: 'scope_violation',
          error: `Submodule gitlink (mode 160000) rejected: ${mPath}`,
        };
      }
      if (rawStream.cached && parts[1] === '120000' && parts[3] && !/^0+$/.test(parts[3])) {
        let stagedTarget = '';
        try {
          stagedTarget = gitExec(candidateDir, ['cat-file', 'blob', parts[3]]);
        } catch {
          return {
            ok: false,
            kind: 'scope_violation',
            error: `Unreadable staged symlink blob rejected: ${mPath}`,
          };
        }
        if (
          !stagedTarget ||
          path.isAbsolute(stagedTarget) ||
          stagedTarget.startsWith('/') ||
          stagedTarget.includes('\\') ||
          /^[A-Za-z]:/.test(stagedTarget)
        ) {
          return {
            ok: false,
            kind: 'scope_violation',
            error: `Physical containment escape (staged symlink target): ${mPath} -> ${stagedTarget}`,
          };
        }
        const resolvedStaged = resolve(dirname(join(candidateDir, mPath)), stagedTarget);
        if (!resolvedStaged.startsWith(candidateDir + path.sep) && resolvedStaged !== candidateDir) {
          return {
            ok: false,
            kind: 'scope_violation',
            error: `Physical containment escape (staged symlink target): ${mPath} -> ${stagedTarget}`,
          };
        }
      }
    }
  }
  const stagedVsHeadRaw = gitExec(candidateDir, [
    'diff',
    '--cached',
    '--name-status',
    '--no-renames',
    '-z',
    'HEAD',
  ]);
  const stagedEntries = [];
  {
    const sTokens = stagedVsHeadRaw.split('\0');
    for (let sIdx = 0; sIdx + 1 < sTokens.length; sIdx += 2) {
      const stCode = sTokens[sIdx];
      const stPath = sTokens[sIdx + 1];
      if (!stCode || !stPath) continue;
      if (isIgnoredMetaPath(stPath, { isRootRepo, isEphemeralWt })) continue;
      stagedEntries.push({ status: stCode[0], path: stPath });
    }
  }
  if (stagedEntries.length > 0) {
    for (const se of stagedEntries) {
      if (se.status === 'D' && lstatSync(join(candidateDir, se.path), { throwIfNoEntry: false })) {
        return {
          ok: false,
          kind: 'scope_violation',
          error: `Staged deletion diverges from working tree (file still present on disk): ${se.path}`,
        };
      }
    }
    const unstagedVsIndex = gitExec(candidateDir, ['diff', '--name-only', '--no-renames', '-z'])
      .split('\0')
      .filter((p) => p && !isIgnoredMetaPath(p, { isRootRepo, isEphemeralWt }));
    if (unstagedVsIndex.length > 0) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Staged index diverges from working tree on path: ${unstagedVsIndex[0]}`,
      };
    }
    const untrackedWhenStaged = gitExec(candidateDir, ['ls-files', '--others', '--exclude-standard', '-z'])
      .split('\0')
      .filter((p) => p && !isIgnoredMetaPath(p, { isRootRepo, isEphemeralWt }));
    if (untrackedWhenStaged.length > 0) {
      return {
        ok: false,
        kind: 'scope_violation',
        error: `Staged index diverges from working tree (untracked file not staged): ${untrackedWhenStaged[0]}`,
      };
    }
  }
  const diffOut = gitExec(candidateDir, ['diff', '--name-status', '-M', '-C', '-z', baseRefSha]);
  const cachedDiffOut = gitExec(candidateDir, ['diff', '--cached', '--name-status', '-M', '-C', '-z', baseRefSha]);
  const untrackedOut = gitExec(candidateDir, ['ls-files', '--others', '--exclude-standard', '-z']);

  const entries = [];
  for (const nameStatusOut of [diffOut, cachedDiffOut]) {
    const tokens = nameStatusOut.split('\0');
    let i = 0;
    while (i < tokens.length && tokens[i]) {
      const status = tokens[i];
      if (status.startsWith('R') || status.startsWith('C')) {
        entries.push({ status: status[0], paths: [tokens[i + 1], tokens[i + 2]], deletedPath: status.startsWith('R') ? tokens[i + 1] : null, untracked: false });
        i += 3;
      } else {
        entries.push({ status: status[0], paths: [tokens[i + 1]], deletedPath: status === 'D' ? tokens[i + 1] : null, untracked: false });
        i += 2;
      }
    }
  }
  for (const unt of untrackedOut.split('\0').filter(Boolean)) {
    entries.push({ status: 'A', paths: [unt], deletedPath: null, untracked: true });
  }

  const changedSet = new Set();
  const effectiveRails = [...new Set([...(ticket.rails ?? []), ...activeRails])];
  const scope = Array.isArray(ticket.scope) ? ticket.scope : [];

  for (const entry of entries) {
    for (const p of entry.paths) {
      if (!p) continue;
      if (p === '.adlc/tickets.json') {
        return { ok: false, kind: 'scope_violation', error: 'LEGACY_TICKET_STORE: .adlc/tickets.json cannot be modified' };
      }
      const norm = path.posix.normalize(p);
      if (norm !== p || p.startsWith('/') || p.startsWith('\\') || p.split('/').some((s) => s === '.' || s === '..')) {
        return { ok: false, kind: 'scope_violation', error: `Unnormalized or traversal path: ${p}` };
      }

      if (p !== entry.deletedPath) {
        const fullPath = join(candidateDir, p);
        if (existsSync(fullPath) || lstatSync(fullPath, { throwIfNoEntry: false })) {
          const st = lstatSync(fullPath);
          if (st.isSymbolicLink()) {
            const rawTarget = readlinkSync(fullPath);
            let finalReal;
            try {
              finalReal = realpathSync(fullPath);
            } catch {
              return { ok: false, kind: 'scope_violation', error: `Dangling symlink rejected: ${p} -> ${rawTarget}` };
            }
            if (!finalReal.startsWith(candidateDir + path.sep) && finalReal !== candidateDir) {
              return { ok: false, kind: 'scope_violation', error: `Physical containment escape (symlink target): ${p} -> ${rawTarget}` };
            }
          } else {
            const real = realpathSync(fullPath);
            if (!real.startsWith(candidateDir + path.sep) && real !== candidateDir) {
              return { ok: false, kind: 'scope_violation', error: `Physical containment escape: ${p}` };
            }
          }
        }
      }

      if (effectiveRails.some((r) => globMatch(r, p))) {
        return { ok: false, kind: 'rail_violation', error: `Modified path matches frozen rail: ${p}` };
      }
      if (isIgnoredMetaPath(p, { isRootRepo, isEphemeralWt })) continue;
      if (p.split('/').some((seg) => isNodeModulesEntryName(seg))) {
        return { ok: false, kind: 'scope_violation', error: `Physical containment escape (node_modules path rejected): ${p}` };
      }
      changedSet.add(p);

      if (!scope.some((s) => globMatch(s, p))) {
        return { ok: false, kind: 'scope_violation', error: `Out-of-scope file modified for ${ticket.id}: ${p}` };
      }
    }
  }

  const changedPaths = [...changedSet];
  if (changedPaths.length === 0) {
    return { ok: false, kind: 'empty_diff', error: `Zero candidate changes against ${baseRefSha}` };
  }
  const headSha = gitExec(candidateDir, ['rev-parse', 'HEAD']).trim();
  return { ok: true, headSha, changedPaths };
}

/**
 * Execute deterministic ADLC P5 verification for a single ticket without requiring `agy`.
 */
export async function runGateTicket(repo, ticketId, opts = {}) {
  const {
    base = 'HEAD~1',
    worktree = null,
    testCmd = 'npm test',
    buildCmd = null,
    skipHollow = false,
    skipBrowser = false,
    browserUrl = null,
    autocommit = Boolean(worktree),
    sandbox,
    adlcBin,
    recordManifest = true,
    env = process.env,
  } = opts;
  const effectiveEnv = env ? { ...process.env, ...env } : process.env;

  if (!ticketId || !TICKET_ID_RE.test(String(ticketId))) {
    return { ok: false, kind: 'invalid_ticket_id', error: `Invalid ticket ID: ${String(ticketId)}` };
  }

  const realRepo = realpathSync(resolve(repo ?? process.cwd()));
  try {
    assertNoLegacyTicketStore(realRepo);
  } catch (err) {
    return { ok: false, kind: 'legacy_ticket_store', error: err.message };
  }

  const railUnion = unionActiveRails(realRepo);
  if (!railUnion.ok) {
    return { ok: false, kind: 'corrupt_ticket_store', error: 'ADLC ticket store corrupt or unreadable; failing closed' };
  }

  const found = resolveTicket(realRepo, ticketId);
  if (!found.ok) {
    return { ok: false, kind: 'ticket_not_found', error: found.error };
  }
  const ticket = found.ticket;
  if (worktree && /^agb-integration(?:$|-)/i.test(path.basename(resolve(worktree)))) {
    return {
      ok: false,
      ticketId,
      kind: 'scope_violation',
      error: `Reserved host integration worktree path rejected for gate-ticket: ${worktree}`,
    };
  }
  const candidateDir = worktree ? realpathSync(resolve(worktree)) : realRepo;
  if (candidateDir !== realRepo && /^agb-integration(?:$|-)/i.test(path.basename(candidateDir))) {
    return {
      ok: false,
      ticketId,
      kind: 'scope_violation',
      error: `Reserved host integration worktree path rejected for gate-ticket: ${candidateDir}`,
    };
  }
  const isEphemeralWt = isEphemeralAgbWorktree(candidateDir);
  let verifiedWtGitDir = null;
  if (candidateDir !== realRepo) {
    const wtGitCheck = verifyCandidateWorktreeGitDir(realRepo, candidateDir);
    if (!wtGitCheck.ok) {
      return { ok: false, ticketId, kind: wtGitCheck.kind, error: wtGitCheck.error };
    }
    verifiedWtGitDir = wtGitCheck.realGitDir;
  }

  const baseTrimmed = typeof base === 'string' ? base.trim() : '';
  if (!baseTrimmed || baseTrimmed.startsWith('-')) {
    return { ok: false, kind: 'invalid_base_ref', error: `Cannot resolve base ref '${String(base)}': invalid ref` };
  }

  let baseRefSha;
  try {
    if (candidateDir !== realRepo && /^HEAD(?:[~^].+)$/.test(baseTrimmed)) {
      baseRefSha = gitExec(candidateDir, ['rev-parse', '--verify', '--end-of-options', `${baseTrimmed}^{commit}`]).trim();
      const objType = gitExec(realRepo, ['cat-file', '-t', '--end-of-options', baseRefSha]).trim();
      if (objType !== 'commit') {
        return {
          ok: false,
          kind: 'invalid_base_ref',
          error: `Cannot resolve base ref '${base}': resolved commit ${baseRefSha} is not in trusted repository`,
        };
      }
    } else {
      baseRefSha = gitExec(realRepo, ['rev-parse', '--verify', '--end-of-options', `${baseTrimmed}^{commit}`]).trim();
    }
  } catch (err) {
    return { ok: false, kind: 'invalid_base_ref', error: `Cannot resolve base ref '${base}': ${err.message}` };
  }

  const stages = {
    scopeVerify: null,
    railsGuard: null,
    gates: null,
    learnedChecks: null,
    browserGate: null,
    hollowTest: null,
    manifest: [],
  };

  // 1. Scope, symlink, rail, and anti-no-op verification
  const effectiveRails = [...new Set([...(ticket.rails ?? []), ...(railUnion.rails ?? [])])];
  const rawScopeRes = autocommit
    ? verifyScopeAndAntiNoOp(realRepo, candidateDir, baseRefSha, { ...ticket, rails: effectiveRails })
    : verifyWorkingTreeScope(realRepo, candidateDir, baseRefSha, ticket, effectiveRails);
  const scopeRes = rawScopeRes.ok
    ? { ...rawScopeRes, changedPaths: rawScopeRes.changedPaths ?? rawScopeRes.changedFiles ?? [] }
    : rawScopeRes;
  stages.scopeVerify = scopeRes;
  if (!scopeRes.ok) {
    return { ok: false, ticketId, baseRefSha, kind: scopeRes.kind, error: scopeRes.error, stages };
  }

  // 1b. Sanitize ephemeral agb-* worktrees; non-destructively verify external user --worktree checkouts; reject nested node_modules along changed paths
  if (isEphemeralWt) {
    try {
      forceRemoveTree(join(candidateDir, '.booster'));
    } catch {}
    purgeNestedGitAndRestoreWritePerms(candidateDir, {
      purgeRootNodeModules: false,
      unlinkEscapingSymlinks: true,
      purgeAtomicTemps: true,
      trustedRepoRoot: realRepo,
    });
  } else if (candidateDir !== realRepo) {
    cleanEmptyNodeModules(candidateDir);
    const extNmPath = join(candidateDir, 'node_modules');
    if (
      lstatSync(extNmPath, { throwIfNoEntry: false }) &&
      !isVerifiedTrustedRootNodeModules(extNmPath, realRepo, candidateDir, { explicitTrustedRepo: true })
    ) {
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'scope_violation',
        error:
          'Untrusted root node_modules in external worktree rejected (remove or symlink to trusted repository node_modules)',
        stages,
      };
    }
  }
  const nestedNm = findNestedNodeModulesAlongPaths(candidateDir, scopeRes.changedPaths);
  if (nestedNm) {
    return {
      ok: false,
      ticketId,
      baseRefSha,
      changedPaths: scopeRes.changedPaths,
      kind: 'scope_violation',
      error: `Physical containment escape (nested node_modules rejected): ${nestedNm}`,
      stages,
    };
  }

  // 2. Mechanical `adlc rails-guard` check when rails are declared
  if (effectiveRails.length > 0) {
    const rgRes = await checkRailsGuard({ worktree: candidateDir, base: baseRefSha, rails: effectiveRails, adlcBin, env: effectiveEnv });
    stages.railsGuard = rgRes;
    if (rgRes.violations.length > 0) {
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'rail_violation',
        error: rgRes.violations.join('; '),
        stages,
      };
    }
  } else {
    stages.railsGuard = { violations: [], skipped: true };
  }

  if (isEphemeralWt && autocommit) {
    cleanupAdlcInflightAndRestoreHead(candidateDir, {
      resetTrackedHead: true,
      purgeRootNodeModules: false,
      trustedRepoRoot: realRepo,
    });
  }
  const materializedNodeModules =
    candidateDir !== realRepo && !lstatSync(join(candidateDir, 'node_modules'), { throwIfNoEntry: false })
      ? materializeWorktreeNodeModules(candidateDir, join(realRepo, 'node_modules'))
      : false;
  const preGateSnap = captureCandidateTreeSnapshot(candidateDir, {
    isRootRepo: candidateDir === realRepo,
    isEphemeralWt,
    realRepo,
  });

  const reverifyPostGateIntegrity = () => {
    if (isEphemeralWt) {
      try {
        forceRemoveTree(join(candidateDir, '.booster'));
      } catch {}
    }
    if (isEphemeralWt && autocommit) {
      cleanupAdlcInflightAndRestoreHead(candidateDir, {
        resetTrackedHead: true,
        purgeRootNodeModules: false,
        trustedRepoRoot: realRepo,
      });
      cleanEphemeralNonTicketAdlc(candidateDir);
      if (materializedNodeModules && !lstatSync(join(candidateDir, 'node_modules'), { throwIfNoEntry: false })) {
        materializeWorktreeNodeModules(candidateDir, join(realRepo, 'node_modules'));
      }
    } else if (isEphemeralWt) {
      purgeNestedGitAndRestoreWritePerms(candidateDir, {
        purgeRootNodeModules: false,
        unlinkEscapingSymlinks: true,
        purgeAtomicTemps: true,
        trustedRepoRoot: realRepo,
      });
    } else if (candidateDir !== realRepo) {
      cleanEmptyNodeModules(candidateDir);
      const extNmAfter = join(candidateDir, 'node_modules');
      if (
        lstatSync(extNmAfter, { throwIfNoEntry: false }) &&
        !isVerifiedTrustedRootNodeModules(extNmAfter, realRepo, candidateDir, { explicitTrustedRepo: true })
      ) {
        return {
          ok: false,
          ticketId,
          baseRefSha,
          changedPaths: scopeRes.changedPaths,
          kind: 'scope_violation',
          error:
            'Untrusted root node_modules created during gate execution in external worktree rejected',
          stages,
        };
      }
    }
    try {
      const candAdlcDir = join(candidateDir, '.adlc');
      const candAdlcAfterSt = lstatSync(candAdlcDir, { throwIfNoEntry: false });
      if (candAdlcAfterSt && !candAdlcAfterSt.isSymbolicLink() && candAdlcAfterSt.isDirectory()) {
        for (const e of readdirSync(candAdlcDir)) {
          if (e.startsWith('tmp-') && !preGateSnap.preExistingCandAdlcTmp.has(e)) {
            forceRemoveTree(join(candAdlcDir, e));
          }
        }
        if (!preGateSnap.hadCandAdlc && readdirSync(candAdlcDir).length === 0) {
          rmdirSync(candAdlcDir);
        }
      }
    } catch {}
    const postGateNestedGit = findNestedWorktreeGitEntry(candidateDir, {
      skipRootWorktreesDir: candidateDir === realRepo,
    });
    if (postGateNestedGit) {
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'scope_violation',
        error: `Physical containment escape after gate execution (nested .git repository rejected): ${postGateNestedGit}`,
        stages,
      };
    }
    const postGateSnap = captureCandidateTreeSnapshot(candidateDir, {
      isRootRepo: candidateDir === realRepo,
      isEphemeralWt,
      realRepo,
    });
    if (postGateSnap.headSha !== preGateSnap.headSha) {
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'scope_violation',
        error: 'Gate execution mutated HEAD commit',
        stages,
      };
    }
    if (postGateSnap.adlcControlDigest !== preGateSnap.adlcControlDigest) {
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'scope_violation',
        error: 'Gate execution mutated .adlc control state or repository AGENTS.md',
        stages,
      };
    }
    let postGateNestedNm = findNestedNodeModulesAlongPaths(candidateDir, scopeRes.changedPaths);
    if (!postGateNestedNm) {
      for (const nmRel of postGateSnap.nestedNodeModules) {
        if (!preGateSnap.nestedNodeModules.has(nmRel)) {
          postGateNestedNm = nmRel;
          break;
        }
      }
    }
    if (postGateNestedNm) {
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'scope_violation',
        error: `Physical containment escape after gate execution (nested node_modules rejected): ${postGateNestedNm}`,
        stages,
      };
    }
    const driftedPath = findWorkingTreeDrift(preGateSnap.nonMetaEntries, postGateSnap.nonMetaEntries);
    if (driftedPath) {
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'scope_violation',
        error: `Gate execution mutated working tree state: ${driftedPath}`,
        stages,
      };
    }
    return null;
  };

  let headSha;
  try {
    // 3. Sandboxed build + test gates (fail-closed unless sandbox === false or AGB_SANDBOX_GATES === '0')
    const effectiveSandbox = sandbox !== undefined ? Boolean(sandbox) : true;
    const gateSpec = {
      ...(buildCmd ? { build: buildCmd } : {}),
      ...(testCmd ? { test: testCmd } : {}),
    };
    const gateRes = await runMaskedWorktreeGates(gateSpec, candidateDir, {
      sandbox: effectiveSandbox,
      repo: realRepo,
      env: effectiveEnv,
    });
    stages.gates = gateRes;
    if (!gateRes.ok) {
      const failedGate = gateRes.results.find((r) => !r.ok);
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'gate_failed',
        error: `Gate '${failedGate?.name ?? 'test'}' failed: ${(failedGate?.output ?? '').trim().slice(-400)}`,
        stages,
      };
    }

    // 3b. Restore/re-verify containment & working-tree integrity immediately after Stage 3 before Stage 4 learnedChecks
    const postStage3Violation = reverifyPostGateIntegrity();
    if (postStage3Violation) return postStage3Violation;

    // 4. Learned repository invariants (resolved from trusted realRepo/.adlc/learned-checks.json)
    const learnedRes = runLearnedChecks(candidateDir, {
      changedFiles: scopeRes.changedPaths,
      checksPath: join(realRepo, '.adlc', 'learned-checks.json'),
    });
    stages.learnedChecks = learnedRes;
    if (!learnedRes.ok) {
      return {
        ok: false,
        ticketId,
        baseRefSha,
        changedPaths: scopeRes.changedPaths,
        kind: 'learned_check_failed',
        error: learnedRes.error || `Learned checks failed (${learnedRes.violations?.length ?? 0} violation(s))`,
        stages,
      };
    }

    // 4b. Browser & Visual Prosecutor (Wave 2 A9)
    if (!skipBrowser) {
      const browserRes = await runBrowserGate(realRepo, ticket, {
        worktree: candidateDir,
        changedFiles: scopeRes.changedPaths,
        browserUrl,
        sandbox: effectiveSandbox,
        env: effectiveEnv,
      });
      stages.browserGate = browserRes;
      if (!browserRes.ok) {
        return {
          ok: false,
          ticketId,
          baseRefSha,
          changedPaths: scopeRes.changedPaths,
          kind: browserRes.kind || 'browser_gate_failed',
          error: browserRes.error || 'Browser prosecutor failed',
          stages,
        };
      }
      const postBrowserViolation = reverifyPostGateIntegrity();
      if (postBrowserViolation) return postBrowserViolation;
    } else {
      stages.browserGate = { ok: true, skipped: true, reason: 'skipBrowser' };
    }

    // 5. Optional sandboxed `adlc hollow-test` on committed JS/TS source changes
    const stage5Snap = captureCandidateTreeSnapshot(candidateDir, {
      isRootRepo: candidateDir === realRepo,
      isEphemeralWt,
      realRepo,
    });
    headSha = stage5Snap.headSha;
    const statusClean = stage5Snap.nonMetaEntries.size === 0;
    const hasMutableSourceChanges = scopeRes.changedPaths.some(
      (p) => SOURCE_CODE_EXT_RE.test(p) && !TEST_OR_SPEC_PATH_RE.test(p) && !p.startsWith('dist/') && !p.startsWith('vendor/')
    );

    if (!skipHollow && hasMutableSourceChanges && headSha !== baseRefSha && statusClean) {
      let disposableHollowWt = null;
      let htRes;
      try {
        let hollowTargetDir = candidateDir;
        if (stage5Snap.hasRawDirt) {
          try {
            disposableHollowWt = createIntegrationWorktree(
              realRepo,
              randomBytes(4).toString('hex'),
              headSha,
            );
            hollowTargetDir = disposableHollowWt;
          } catch {
            if (verifiedWtGitDir) {
              let fallbackWt = null;
              try {
                fallbackWt = createIntegrationWorktree(
                  realRepo,
                  randomBytes(4).toString('hex'),
                  baseRefSha,
                );
                gitExec(fallbackWt, [
                  '-c',
                  'protocol.file.allow=always',
                  'fetch',
                  '--no-tags',
                  '--no-write-fetch-head',
                  '--end-of-options',
                  pathToFileURL(verifiedWtGitDir).href,
                  headSha,
                ]);
                gitExec(fallbackWt, ['checkout', '--detach', '--force', headSha]);
                disposableHollowWt = fallbackWt;
                hollowTargetDir = disposableHollowWt;
              } catch {
                if (fallbackWt) {
                  try { gitExec(realRepo, ['worktree', 'remove', '--force', fallbackWt]); } catch {}
                  try { forceRemoveTree(fallbackWt); } catch {}
                }
                hollowTargetDir = candidateDir;
              }
            } else {
              hollowTargetDir = candidateDir;
            }
          }
        }
        htRes = await runHollowTest({
          worktree: hollowTargetDir,
          rootRepo: realRepo,
          testCmd: testCmd || 'npm test',
          base: baseRefSha,
          adlcBin,
          changedFiles: scopeRes.changedPaths,
          fastHollowTest: false,
          purgeRootNodeModules: false,
          sandbox: effectiveSandbox,
          env: effectiveEnv,
        });
      } finally {
        if (disposableHollowWt) {
          try { gitExec(realRepo, ['worktree', 'remove', '--force', disposableHollowWt]); } catch {}
          try { forceRemoveTree(disposableHollowWt); } catch {}
        }
      }
      const postStage5Violation = reverifyPostGateIntegrity();
      if (postStage5Violation) return postStage5Violation;
      const passedHollow = Boolean(htRes.ok && (htRes.survived ?? 0) === 0);
      stages.hollowTest = {
        ok: passedHollow,
        exitCode: !htRes.ok ? 1 : (htRes.survived > 0 ? 2 : 0),
        total: htRes.total ?? 0,
        killed: htRes.killed ?? 0,
        survived: htRes.survived ?? 0,
        mutants: htRes.mutants ?? [],
        ...(htRes.error ? { error: htRes.error } : {}),
      };
      if (!passedHollow) {
        return {
          ok: false,
          ticketId,
          baseRefSha,
          headSha,
          changedPaths: scopeRes.changedPaths,
          kind: 'hollow_test_failed',
          error: htRes.error || `adlc hollow-test failed: ${htRes.survived} mutant(s) survived`,
          stages,
        };
      }
    } else {
      stages.hollowTest = { skipped: true, reason: skipHollow ? 'skipHollow' : (!statusClean ? 'uncommitted_changes' : 'no_committed_source_diff') };
    }
  } finally {
    if (materializedNodeModules) {
      removeMaterializedNodeModules(candidateDir);
    }
  }

  // 6. Advisory `adlc gate-manifest` recording (degrades gracefully per AGENTS.md)
  if (recordManifest) {
    stages.manifest.push(await recordGate({ repo: realRepo, gateName: 'rails-guard', ticketId, data: { ok: true, base: baseRefSha }, adlcBin, env: effectiveEnv }));
    stages.manifest.push(await recordGate({ repo: realRepo, gateName: 'tests', ticketId, data: { ok: true, changedFiles: scopeRes.changedPaths.length }, adlcBin, env: effectiveEnv }));
    if (stages.browserGate && !stages.browserGate.skipped) {
      stages.manifest.push(
        await recordGate({
          repo: realRepo,
          gateName: 'browser-gate',
          ticketId,
          data: { ok: true, enforced: Boolean(stages.browserGate.enforced), routes: (stages.browserGate.routes ?? []).length },
          adlcBin,
          env: effectiveEnv,
        })
      );
    }
    if (stages.hollowTest && !stages.hollowTest.skipped) {
      stages.manifest.push(await recordGate({ repo: realRepo, gateName: 'hollow-test', ticketId, data: { ok: true }, adlcBin, env: effectiveEnv }));
    }
  }

  return {
    ok: true,
    ticketId,
    baseRefSha,
    headSha,
    changedPaths: scopeRes.changedPaths,
    stages,
  };
}
