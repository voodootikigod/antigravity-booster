// Pure Git/worktree isolation helpers, root Git integrity snapshots, and process-tree termination.
// Extracted from lib/scheduler.mjs for Wave 3 (t-v3-w3a-integrate-and-slim-scheduler).

import { writeFileSync, mkdtempSync, rmSync, rmdirSync, existsSync, readFileSync, readdirSync, realpathSync, mkdirSync, chmodSync, lstatSync, statSync, fstatSync, openSync, closeSync, readSync, writeSync, fsyncSync, unlinkSync, constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import path, { join, resolve, isAbsolute, dirname, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import crypto from 'node:crypto';
import { isChildUnreaped } from './agy.mjs';
import { TICKET_ID_RE } from './plan.mjs';
import { sanitizedGitEnv } from './run-integrity.mjs';
import {
  forceRemoveTree,
  assertSafeAttemptGitBaseDir,
  findNestedWorktreeGitEntry,
  purgeNestedGitAndRestoreWritePerms,
} from './worktrees.mjs';

export const NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

export function terminateProcessTree(child, sig = 'SIGKILL') {
  if (!isChildUnreaped(child)) return;
  const pid = child.pid;
  if (pid) {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    } else {
      try { process.kill(-pid, sig); } catch {}
      try {
        const pids = execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/);
        for (const pidStr of pids) {
          const subPid = Number(pidStr);
          if (subPid) {
            try { process.kill(subPid, sig); } catch {}
          }
        }
      } catch {}
    }
  }
  try { child.kill(sig); } catch {}
}

function hashDir(dir, filterFn = () => true) {
  if (!existsSync(dir)) return null;
  const hash = crypto.createHash('sha256');
  let count = 0;
  const walk = (d, rel = '') => {
    try {
      const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        const entRel = rel ? `${rel}/${ent.name}` : ent.name;
        const full = join(d, ent.name);
        if (ent.isDirectory()) {
          walk(full, entRel);
        } else if (ent.isFile()) {
          if (filterFn(entRel)) {
            count++;
            hash.update(entRel);
            hash.update(readFileSync(full));
          }
        }
      }
    } catch {}
  };
  walk(dir);
  return count > 0 ? hash.digest('hex') : null;
}

function listObjects(objectsDir) {
  const set = new Set();
  if (!existsSync(objectsDir)) return set;
  const walk = (d, rel = '') => {
    try {
      const entries = readdirSync(d, { withFileTypes: true });
      for (const ent of entries) {
        const entRel = rel ? `${rel}/${ent.name}` : ent.name;
        const full = join(d, ent.name);
        if (ent.isDirectory() && ent.name !== 'info') {
          walk(full, entRel);
        } else if (ent.isFile()) {
          set.add(entRel);
        }
      }
    } catch {}
  };
  walk(objectsDir);
  return set;
}

export const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export function getGitCommonDir(repo) {
  try {
    const raw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repo,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      env: sanitizedGitEnv(),
    }).trim();
    return resolve(repo, raw);
  } catch {
    return join(repo, '.git');
  }
}

export function getGitIndexPath(repo, fallbackGitDir) {
  try {
    const raw = execFileSync('git', ['rev-parse', '--git-path', 'index'], {
      cwd: repo,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      env: sanitizedGitEnv(),
    }).trim();
    if (raw) return resolve(repo, raw);
  } catch {}
  return join(fallbackGitDir ?? getGitCommonDir(repo), 'index');
}

function parsePorcelainZ(buf) {
  const entries = [];
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '');
  const parts = raw.split('\0');
  let i = 0;
  while (i < parts.length) {
    const token = parts[i];
    if (!token) {
      i += 1;
      continue;
    }
    const x = token[0] ?? ' ';
    const y = token[1] ?? ' ';
    const filePath = token.slice(3);
    if (x === 'R' || x === 'C') {
      const origPath = parts[i + 1] ?? '';
      entries.push({ x, y, path: filePath, origPath, raw: `${token}\0${origPath}` });
      i += 2;
    } else {
      entries.push({ x, y, path: filePath, origPath: null, raw: token });
      i += 1;
    }
  }
  return entries;
}

function isCodegraphStatusPath(filePath) {
  const norm = String(filePath ?? '').replace(/\\/g, '/').replace(/^"|"$/g, '');
  return norm === '.codegraph' || norm.startsWith('.codegraph/');
}

function filterPorcelainZExcludingCodegraph(buf) {
  const entries = parsePorcelainZ(buf);
  const kept = entries.filter((e) => {
    const pathIsCg = isCodegraphStatusPath(e.path);
    if (!pathIsCg) return true;
    if (e.origPath && !isCodegraphStatusPath(e.origPath)) return true;
    return false;
  });
  if (kept.length === 0) return Buffer.alloc(0);
  return Buffer.from(kept.map((e) => `${e.raw}\0`).join(''), 'utf8');
}

export function snapshotRootGit(repo) {
  const gitEnv = sanitizedGitEnv();
  const g = (...args) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, env: gitEnv }).trim();
  const gitDir = getGitCommonDir(repo);

  const headSha = g('rev-parse', 'HEAD');
  const rawStatus = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z'], {
    cwd: repo,
    maxBuffer: GIT_MAX_BUFFER,
    env: gitEnv,
  });
  const status = filterPorcelainZExcludingCodegraph(rawStatus);

  let refs = '';
  try {
    refs = execFileSync('git', ['show-ref'], {
      cwd: repo,
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      env: gitEnv,
    });
  } catch (err) {
    if (err.code === 'ENOBUFS') throw err;
  }

  const configPath = join(gitDir, 'config');
  const configHash = existsSync(configPath)
    ? crypto.createHash('sha256').update(readFileSync(configPath)).digest('hex')
    : null;

  const hooksHash = hashDir(join(gitDir, 'hooks'));

  const indexPath = getGitIndexPath(repo, gitDir);
  const indexHash = existsSync(indexPath)
    ? crypto.createHash('sha256').update(readFileSync(indexPath)).digest('hex')
    : null;

  const packedRefsPath = join(gitDir, 'packed-refs');
  const packedRefsHash = existsSync(packedRefsPath)
    ? crypto.createHash('sha256').update(readFileSync(packedRefsPath)).digest('hex')
    : null;

  const infoHash = hashDir(join(gitDir, 'info'));

  const logsHash = hashDir(
    join(gitDir, 'logs'),
    (rel) =>
      !rel.startsWith('refs/namespaces/attempts') &&
      !rel.startsWith('refs/heads/') &&
      !rel.startsWith('refs/transactions') &&
      !rel.startsWith('refs/quarantine') &&
      rel !== 'HEAD'
  );

  const objectsManifest = listObjects(join(gitDir, 'objects'));

  return {
    headSha,
    status,
    refs,
    configHash,
    hooksHash,
    indexHash,
    packedRefsHash,
    infoHash,
    logsHash,
    objectsManifest,
  };
}

const QUARANTINE_REF_RE =
  /^refs\/quarantine\/agb-([^/]+)-(?:failed(?:-(?:conflict|merge|post-merge|integration|crash))?|unsupported-phase)$/i;

export function verifyRootGitIntegrity(
  repo,
  pre,
  {
    ticketId,
    attemptNamespace,
    activeAttemptNamespaces = new Set(),
    knownAttemptNamespaces = activeAttemptNamespaces,
    candidateSha,
    mergedShas = new Set(),
    mergedTickets = new Set(),
    base = 'main',
    knownTickets = new Set(),
    gitMaxBuffer = GIT_MAX_BUFFER,
  } = {}
) {
  const mergedTicketIds = new Set();
  if (mergedTickets) {
    for (const t of mergedTickets) {
      const id = typeof t === 'string' ? t : t?.id;
      if (id) {
        mergedTicketIds.add(String(id).toLowerCase());
        mergedTicketIds.add(String(id));
      }
    }
  }

  const knownTicketIds = new Set();
  if (knownTickets) {
    for (const t of knownTickets) {
      const id = typeof t === 'string' ? t : t?.id;
      if (id) {
        knownTicketIds.add(String(id).toLowerCase());
        knownTicketIds.add(String(id));
      }
    }
  }
  const allSlugs = [attemptNamespace, ...knownAttemptNamespaces, ...activeAttemptNamespaces].filter(Boolean);
  for (const slug of allSlugs) {
    const parts = slug.split('/');
    if (parts[1]) {
      knownTicketIds.add(parts[1].toLowerCase());
      knownTicketIds.add(parts[1]);
    }
  }

  const gitEnv = sanitizedGitEnv();
  const g = (...args) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: gitMaxBuffer, env: gitEnv }).trim();
  const gitDir = getGitCommonDir(repo);

  // Check HEAD commit equality or legitimate merge progression
  const postHeadSha = g('rev-parse', 'HEAD');
  let headMovedByMerge = false;
  if (postHeadSha !== pre.headSha) {
    if (mergedShas.has(postHeadSha)) {
      headMovedByMerge = true;
    } else {
      return { ok: false, error: `Root HEAD moved from ${pre.headSha} to unproven commit ${postHeadSha}` };
    }
  }

  // 1. Porcelain Byte-Equality (excluding .codegraph/ metadata)
  const preStatus = filterPorcelainZExcludingCodegraph(pre.status);
  const rawPostStatus = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z'], {
    cwd: repo,
    maxBuffer: gitMaxBuffer,
    env: gitEnv,
  });
  const postStatus = filterPorcelainZExcludingCodegraph(rawPostStatus);
  if (headMovedByMerge) {
    if (preStatus.length === 0) {
      if (postStatus.length !== 0) {
        return { ok: false, error: 'Porcelain status altered in root repository' };
      }
    } else if (!postStatus.equals(preStatus)) {
      const mergedChangedPaths = new Set();
      try {
        const diffNames = execFileSync(
          'git',
          ['diff-tree', '-r', '--name-only', '-z', pre.headSha, postHeadSha],
          { cwd: repo, maxBuffer: gitMaxBuffer, env: gitEnv }
        )
          .toString('utf8')
          .split('\0')
          .filter(Boolean);
        for (const p of diffNames) mergedChangedPaths.add(p);
      } catch (err) {
        if (err.code === 'ENOBUFS') {
          return { ok: false, error: `Failed to enumerate merged root paths: ${err.message}` };
        }
        return { ok: false, error: 'Porcelain status altered in root repository' };
      }

      const preEntries = parsePorcelainZ(preStatus);
      const postEntries = parsePorcelainZ(postStatus);
      const preRawSet = new Set(preEntries.map((e) => e.raw));
      const postRawSet = new Set(postEntries.map((e) => e.raw));
      const preWorktreeStates = new Map();
      for (const e of preEntries) {
        if (!preWorktreeStates.has(e.path)) preWorktreeStates.set(e.path, new Set());
        preWorktreeStates.get(e.path).add(e.y);
      }
      const postWorktreeStates = new Map();
      for (const e of postEntries) {
        if (!postWorktreeStates.has(e.path)) postWorktreeStates.set(e.path, new Set());
        postWorktreeStates.get(e.path).add(e.y);
      }

      for (const e of postEntries) {
        if (preRawSet.has(e.raw)) continue;
        const inMerged =
          mergedChangedPaths.has(e.path) && (!e.origPath || mergedChangedPaths.has(e.origPath));
        if (!inMerged || e.x === '?' || e.y === '?') {
          return { ok: false, error: 'Porcelain status altered in root repository' };
        }
        const preYs = preWorktreeStates.get(e.path);
        const worktreeAllowed = e.y === ' ' || (preYs && preYs.has(e.y));
        if (!worktreeAllowed) {
          return { ok: false, error: 'Porcelain status altered in root repository' };
        }
      }

      for (const e of preEntries) {
        if (postRawSet.has(e.raw)) continue;
        const inMerged =
          mergedChangedPaths.has(e.path) || (Boolean(e.origPath) && mergedChangedPaths.has(e.origPath));
        if (!inMerged) {
          return { ok: false, error: 'Porcelain status altered in root repository' };
        }
        if (e.y !== ' ') {
          const postYs = postWorktreeStates.get(e.path);
          if (!postYs || !postYs.has(e.y)) {
            return { ok: false, error: 'Porcelain status altered in root repository' };
          }
        }
      }
    }
  } else if (!postStatus.equals(preStatus)) {
    return { ok: false, error: 'Porcelain status altered in root repository' };
  }

  // 3. Config Hash Equality
  const configPath = join(gitDir, 'config');
  const postConfigHash = existsSync(configPath)
    ? crypto.createHash('sha256').update(readFileSync(configPath)).digest('hex')
    : null;
  if (postConfigHash !== pre.configHash) {
    return { ok: false, error: 'Root Git config altered' };
  }

  // 4. Hooks Hash Equality
  const postHooksHash = hashDir(join(gitDir, 'hooks'));
  if (postHooksHash !== pre.hooksHash) {
    return { ok: false, error: 'Root Git hooks altered' };
  }

  // 5. Index & Metadata Byte-Equality
  if (!headMovedByMerge) {
    const indexPath = getGitIndexPath(repo, gitDir);
    const postIndexHash = existsSync(indexPath)
      ? crypto.createHash('sha256').update(readFileSync(indexPath)).digest('hex')
      : null;
    if (postIndexHash !== pre.indexHash) {
      return { ok: false, error: 'Root Git index altered' };
    }
  }

  const packedRefsPath = join(gitDir, 'packed-refs');
  const postPackedRefsHash = existsSync(packedRefsPath)
    ? crypto.createHash('sha256').update(readFileSync(packedRefsPath)).digest('hex')
    : null;
  if (postPackedRefsHash !== pre.packedRefsHash) {
    return { ok: false, error: 'Root Git packed-refs altered' };
  }

  const postInfoHash = hashDir(join(gitDir, 'info'));
  if (postInfoHash !== pre.infoHash) {
    return { ok: false, error: 'Root Git info metadata altered' };
  }

  // 6. Reflogs Scope Equality
  const postLogsHash = hashDir(
    join(gitDir, 'logs'),
    (rel) =>
      !rel.startsWith('refs/namespaces/attempts') &&
      !rel.startsWith('refs/heads/') &&
      !rel.startsWith('refs/transactions') &&
      !rel.startsWith('refs/quarantine') &&
      rel !== 'HEAD'
  );
  if (postLogsHash !== pre.logsHash) {
    return { ok: false, error: 'Protected Git reflogs altered outside attempt namespaces' };
  }

  // 7. Ref Scope Equality
  let postRefsRaw = '';
  try {
    postRefsRaw = execFileSync('git', ['show-ref'], {
      cwd: repo,
      encoding: 'utf8',
      maxBuffer: gitMaxBuffer,
      env: gitEnv,
    });
  } catch (err) {
    if (err.code === 'ENOBUFS') {
      return { ok: false, error: `Failed to enumerate Git refs: ${err.message}` };
    }
  }

  const parseRefs = (raw) => {
    const map = new Map();
    for (const line of raw.split('\n').filter(Boolean)) {
      const [sha, name] = line.trim().split(/\s+/);
      if (sha && name) map.set(name, sha);
    }
    return map;
  };

  const preRefMap = parseRefs(pre.refs);
  const postRefMap = parseRefs(postRefsRaw);

  const currentTicketId = ticketId || (attemptNamespace ? attemptNamespace.split('/')[1] : null);
  const currentTicketNorm = currentTicketId ? currentTicketId.toLowerCase() : null;
  const attemptNamespaceNorm = attemptNamespace ? attemptNamespace.toLowerCase() : null;
  const knownAttemptNamespacesNorm = new Set(
    [...knownAttemptNamespaces].filter(Boolean).map((s) => s.toLowerCase()),
  );
  const activeAttemptNamespacesNorm = new Set(
    [...activeAttemptNamespaces].filter(Boolean).map((s) => s.toLowerCase()),
  );

  const isSchedulerOwnedRef = (name) => {
    return (
      name.startsWith('refs/namespaces/attempts/') ||
      name.startsWith('refs/heads/agb/') ||
      name.startsWith('refs/transactions/') ||
      name.startsWith('refs/quarantine/')
    );
  };

  for (const [name, sha] of preRefMap) {
    const postSha = postRefMap.get(name);
    if (postSha === sha) continue;

    if (headMovedByMerge && name === `refs/heads/${base}`) {
      if (postSha !== postHeadSha) {
        return { ok: false, error: `Protected ref ${name} modified unexpectedly: was ${sha}, now ${postSha}` };
      }
      continue;
    }
    if (
      attemptNamespace &&
      (name.startsWith(`refs/namespaces/${attemptNamespace}/`) ||
        name.toLowerCase().startsWith(`refs/namespaces/${attemptNamespaceNorm}/`))
    ) {
      continue;
    }

    if (isSchedulerOwnedRef(name)) {
      let refTicket = null;
      if (name.startsWith('refs/heads/agb/')) {
        refTicket = name.slice('refs/heads/agb/'.length);
      } else if (name.startsWith('refs/quarantine/')) {
        const match = name.match(QUARANTINE_REF_RE);
        refTicket = match ? match[1] : null;
      } else if (name.startsWith('refs/transactions/')) {
        const match = name.match(/^refs\/transactions\/([^/]+)/);
        refTicket = match ? match[1] : null;
      } else if (name.startsWith('refs/namespaces/attempts/')) {
        if (name.endsWith('/rebased')) {
          const match = name.match(/^refs\/namespaces\/attempts\/([^/]+)\/rebased/);
          refTicket = match ? match[1] : null;
        } else {
          const match = name.match(/^refs\/namespaces\/(attempts\/[^\/]+\/[^\/]+\/[^\/]+)/);
          refTicket = match ? match[1].split('/')[1] : null;
        }
      }

      const refTicketNorm = refTicket ? refTicket.toLowerCase() : null;
      if (currentTicketNorm && (refTicketNorm !== currentTicketNorm && refTicket !== currentTicketId)) {
        const isMerged = Boolean(mergedTicketIds.has(refTicket) || (refTicketNorm && mergedTicketIds.has(refTicketNorm)));
        if (!postSha) {
          let isLegitimateOldSha = (sha === pre.headSha || mergedShas.has(sha));
          if (!isLegitimateOldSha) {
            for (const mSha of mergedShas) {
              try {
                g('merge-base', '--is-ancestor', sha, mSha);
                isLegitimateOldSha = true;
                break;
              } catch {}
            }
          }
          if (isMerged && (isLegitimateOldSha || name.startsWith('refs/namespaces/attempts/'))) {
            continue;
          }
          return { ok: false, error: `Unauthorized deletion of scheduler ref ${name} belonging to unmerged ticket '${refTicket}' during attempt for '${currentTicketId}'` };
        }
        if (isMerged && mergedShas.has(postSha)) {
          continue;
        }
        return { ok: false, error: `Unauthorized mutation to scheduler ref ${name} belonging to unrelated ticket '${refTicket}' during attempt for '${currentTicketId}'` };
      }

      if (!postSha) {
        if (name.startsWith('refs/namespaces/attempts/')) {
          continue;
        }
        return { ok: false, error: `Unauthorized deletion of scheduler ref ${name} during attempt for '${currentTicketId}'` };
      }

      if (candidateSha) {
        let isReachable = false;
        try {
          g('merge-base', '--is-ancestor', postSha, candidateSha);
          isReachable = true;
        } catch {}
        if (isReachable) {
          continue;
        }
        return { ok: false, error: `Unauthorized mutation to scheduler ref ${name}: commit ${postSha} is not reachable from candidate ${candidateSha}` };
      }
    }

    return { ok: false, error: `Unauthorized mutation to ref ${name}: was ${sha}, now ${postSha}` };
  }

  for (const [name, sha] of postRefMap) {
    if (preRefMap.has(name)) {
      continue;
    }
    if (isSchedulerOwnedRef(name)) {
      let refTicket = null;
      if (name.startsWith('refs/heads/agb/')) {
        refTicket = name.slice('refs/heads/agb/'.length);
      } else if (name.startsWith('refs/quarantine/')) {
        const match = name.match(QUARANTINE_REF_RE);
        refTicket = match ? match[1] : null;
      } else if (name.startsWith('refs/transactions/')) {
        const match = name.match(/^refs\/transactions\/([^/]+)/);
        refTicket = match ? match[1] : null;
      } else if (name.startsWith('refs/namespaces/attempts/')) {
        if (name.endsWith('/rebased')) {
          const match = name.match(/^refs\/namespaces\/attempts\/([^/]+)\/rebased/);
          refTicket = match ? match[1] : null;
        } else {
          const match = name.match(/^refs\/namespaces\/(attempts\/[^\/]+\/[^\/]+\/[^\/]+)/);
          if (match) {
            const slug = match[1];
            const slugNorm = slug.toLowerCase();
            if (
              slug !== attemptNamespace &&
              slugNorm !== attemptNamespaceNorm &&
              !knownAttemptNamespaces.has(slug) &&
              !knownAttemptNamespacesNorm.has(slugNorm) &&
              !activeAttemptNamespaces.has(slug) &&
              !activeAttemptNamespacesNorm.has(slugNorm)
            ) {
              return { ok: false, error: `Unauthorized or unregistered attempt namespace modified: ${slug}` };
            }
            refTicket = slug.split('/')[1];
          } else {
            return { ok: false, error: `Malformed attempt ref detected: ${name}` };
          }
        }
      }

      if (!refTicket) {
        return { ok: false, error: `Unauthorized scheduler ref created with unrecognized format: ${name}` };
      }

      const refTicketNorm = refTicket.toLowerCase();
      if (!knownTicketIds.has(refTicketNorm) && !knownTicketIds.has(refTicket)) {
        return { ok: false, error: `Unauthorized scheduler ref created for unknown ticket: ${name}` };
      }

      if (currentTicketNorm && (refTicketNorm === currentTicketNorm || refTicket === currentTicketId)) {
        if (candidateSha && sha !== candidateSha) {
          let isReachable = false;
          try {
            g('merge-base', '--is-ancestor', sha, candidateSha);
            isReachable = true;
          } catch {}
          if (!isReachable) {
            return { ok: false, error: `Unauthorized ref commit provenance for ${name}: ${sha} is not reachable from candidate ${candidateSha}` };
          }
        }
      } else {
        if (sha !== pre.headSha && !mergedShas.has(sha)) {
          let isLegitimate = false;
          try {
            g('merge-base', '--is-ancestor', pre.headSha, sha);
            isLegitimate = true;
          } catch {}
          if (!isLegitimate) {
            for (const mSha of mergedShas) {
              try {
                g('merge-base', '--is-ancestor', mSha, sha);
                isLegitimate = true;
                break;
              } catch {}
            }
          }
          if (!isLegitimate) {
            return { ok: false, error: `Unauthorized ref commit provenance for concurrent ticket ref ${name}: ${sha} is not legitimate base or merged commit` };
          }
        }
      }
      continue;
    }

    return { ok: false, error: `Unauthorized new protected ref created: ${name}` };
  }

  // 8. Objects Database Assertion
  const postObjectsManifest = listObjects(join(gitDir, 'objects'));
  const newObjects = [];
  for (const obj of postObjectsManifest) {
    if (!pre.objectsManifest.has(obj)) {
      newObjects.push(obj);
    }
  }

  if (newObjects.length > 0) {
    const reachable = new Set();
    try {
      const revListArgs = ['rev-list', '--objects', '--no-object-names'];
      if (candidateSha) revListArgs.push(candidateSha);
      if (pre.headSha) revListArgs.push(pre.headSha);
      if (postHeadSha && postHeadSha !== pre.headSha) revListArgs.push(postHeadSha);
      revListArgs.push(
        '--glob=refs/namespaces/attempts',
        '--glob=refs/heads/agb',
        '--glob=refs/transactions',
        '--glob=refs/quarantine'
      );
      if (typeof base === 'string' && base.trim()) {
        const baseRef = base.startsWith('refs/') ? base : `refs/heads/${base}`;
        try {
          execFileSync('git', ['show-ref', '--verify', '--quiet', baseRef], {
            cwd: repo,
            maxBuffer: gitMaxBuffer,
            env: gitEnv,
          });
          revListArgs.push(baseRef);
        } catch {
          // Detached HEAD or non-branch base: pre.headSha / postHeadSha already cover HEAD lineage
        }
      }
      const out = execFileSync('git', revListArgs, {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: gitMaxBuffer,
        env: gitEnv,
      });
      for (const line of out.split('\n').filter(Boolean)) {
        const sha = line.trim().split(/\s+/)[0];
        if (sha && sha.length >= 4) {
          reachable.add(`${sha.slice(0, 2)}/${sha.slice(2)}`);
        }
      }
    } catch (err) {
      return { ok: false, error: `Failed to enumerate reachable Git objects: ${err.message}` };
    }

    for (const newObj of newObjects) {
      if (newObj.startsWith('pack/')) {
        const packRel = newObj.slice('pack/'.length);
        if (packRel.endsWith('.pack')) {
          const packFullPath = join(gitDir, 'objects', newObj);
          let verifyOut = '';
          try {
            verifyOut = execFileSync('git', ['verify-pack', '-v', packFullPath], {
              cwd: repo,
              encoding: 'utf8',
              maxBuffer: gitMaxBuffer,
              env: gitEnv,
            });
          } catch (err) {
            return { ok: false, error: `Unauthorized or invalid pack file detected: ${newObj} (${err.message})` };
          }
          for (const line of verifyOut.split('\n')) {
            const match = line.trim().match(/^([0-9a-fA-F]{40,64})\s+/);
            if (match) {
              const sha = match[1].toLowerCase();
              const looseFormat = `${sha.slice(0, 2)}/${sha.slice(2)}`;
              if (!reachable.has(looseFormat)) {
                return { ok: false, error: `Unauthorized stray object detected in root object storage pack ${newObj}: ${sha}` };
              }
            }
          }
          continue;
        } else if (/\.(idx|rev|mtimes|bitmap)$/.test(packRel)) {
          const matchingPack = packRel.replace(/\.(idx|rev|mtimes|bitmap)$/, '.pack');
          if (!existsSync(join(gitDir, 'objects', 'pack', matchingPack))) {
            return { ok: false, error: `Unauthorized stray pack metadata file without matching pack: ${newObj}` };
          }
          continue;
        } else {
          return { ok: false, error: `Unauthorized stray file in pack directory: ${newObj}` };
        }
      }

      if (!reachable.has(newObj)) {
        return { ok: false, error: `Unauthorized stray object detected in root object storage: ${newObj}` };
      }
    }
  }

  return { ok: true };
}

/**
 * Safely writes a file in a worktree, unlinking symlinks first and using O_NOFOLLOW
 * to prevent symlink traversal and arbitrary host file overwrite.
 */
export function safeWriteWorktreeFile(filePath, content) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      unlinkSync(filePath);
    } else if (!st.isFile()) {
      rmSync(filePath, { recursive: true, force: true });
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0);
  const fd = openSync(filePath, flags, 0o644);
  try {
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function parseGitBoolConfig(val) {
  const v = String(val ?? '').trim().toLowerCase();
  if (v === 'true' || v === 'yes' || v === 'on' || v === '1') return 'true';
  if (v === 'false' || v === 'no' || v === 'off' || v === '0') return 'false';
  return null;
}

function readRepoGitLayoutConfig(commonGitDir) {
  const layout = {
    filemode: null,
    symlinks: null,
    ignorecase: null,
    precomposeunicode: null,
    isSha256: false,
  };
  if (!commonGitDir) return layout;
  const cfgPath = join(commonGitDir, 'config');
  try {
    const st = lstatSync(cfgPath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return layout;
    const rawCfg = execFileSync(
      'git',
      ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'config', '--file', cfgPath, '--list', '-z'],
      {
        encoding: 'utf8',
        env: {
          ...sanitizedGitEnv(),
          GIT_NO_REPLACE_OBJECTS: 'yes',
          GIT_CONFIG_SYSTEM: NULL_HOOKS_PATH,
          GIT_CONFIG_GLOBAL: NULL_HOOKS_PATH,
        },
      }
    );
    for (const rec of rawCfg.split('\0')) {
      if (!rec) continue;
      const nlIdx = rec.indexOf('\n');
      const k = (nlIdx === -1 ? rec : rec.slice(0, nlIdx)).trim().toLowerCase();
      const val = (nlIdx === -1 ? 'true' : rec.slice(nlIdx + 1)).trim().toLowerCase();
      if (k === 'core.filemode') layout.filemode = parseGitBoolConfig(val) ?? layout.filemode;
      else if (k === 'core.symlinks') layout.symlinks = parseGitBoolConfig(val) ?? layout.symlinks;
      else if (k === 'core.ignorecase') layout.ignorecase = parseGitBoolConfig(val) ?? layout.ignorecase;
      else if (k === 'core.precomposeunicode') layout.precomposeunicode = parseGitBoolConfig(val) ?? layout.precomposeunicode;
      else if (k === 'extensions.objectformat' && val === 'sha256') layout.isSha256 = true;
    }
  } catch {}
  return layout;
}

export function setupAttemptGitDatabase(repo, worktreePath, baseRef) {
  const gitEnv = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_SYSTEM: NULL_HOOKS_PATH,
    GIT_CONFIG_GLOBAL: NULL_HOOKS_PATH,
  };
  const g = (cwd, ...args) => execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', ...args], { cwd, encoding: 'utf8', env: gitEnv }).trim();
  const baseSha = g(repo, 'rev-parse', baseRef);
  const commonGitDir = getGitCommonDir(repo);
  const repoLayout = readRepoGitLayoutConfig(commonGitDir);

  const { attemptGitBase } = assertSafeAttemptGitBaseDir(repo, { create: true });
  const gitDir = join(attemptGitBase, path.basename(worktreePath));
  if (lstatSync(gitDir, { throwIfNoEntry: false })) {
    try { forceRemoveTree(gitDir); } catch {}
    if (lstatSync(gitDir, { throwIfNoEntry: false })) {
      throw new Error(`Failed to purge previous attempt git database: ${gitDir}`);
    }
  }
  mkdirSync(gitDir, { mode: 0o700 });
  const initArgs = [
    '-c',
    `core.hooksPath=${NULL_HOOKS_PATH}`,
    '-c',
    'core.fsmonitor=',
    'init',
    '-q',
    '--bare',
    '--template=',
    ...(baseSha.length === 64 || repoLayout.isSha256 ? ['--object-format=sha256'] : []),
    '-b',
    'candidate',
    gitDir,
  ];
  execFileSync('git', initArgs, { env: gitEnv });

  const altDir = join(gitDir, 'objects', 'info');
  mkdirSync(altDir, { recursive: true });
  writeFileSync(join(altDir, 'alternates'), join(commonGitDir, 'objects') + '\n');

  // Ensure hooks and info directories are empty and protected, and pin immutable baseSha in read-only info/
  for (const cleanSub of ['hooks', 'info']) {
    const subDir = join(gitDir, cleanSub);
    if (lstatSync(subDir, { throwIfNoEntry: false })) {
      try { forceRemoveTree(subDir); } catch {}
    }
    mkdirSync(subDir, { recursive: true });
  }
  writeFileSync(join(gitDir, 'info', 'agb-base-sha'), `${baseSha}\n`, { mode: 0o600 });

  purgeNestedGitAndRestoreWritePerms(worktreePath, { purgeRootNodeModules: true });
  const gitEntry = join(worktreePath, '.git');
  safeWriteWorktreeFile(gitEntry, `gitdir: ${gitDir}\n`);

  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '--git-dir', gitDir, 'config', 'core.bare', 'false'], { env: gitEnv });
  for (const [cfgKey, cfgVal] of [
    ['core.filemode', repoLayout.filemode],
    ['core.symlinks', repoLayout.symlinks],
    ['core.ignorecase', repoLayout.ignorecase],
    ['core.precomposeunicode', repoLayout.precomposeunicode],
  ]) {
    if (cfgVal !== null) {
      execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '--git-dir', gitDir, 'config', cfgKey, cfgVal], { env: gitEnv });
    }
  }
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'reset', '--hard', baseSha], { cwd: worktreePath, env: gitEnv });
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'config', 'core.worktreeConfig', 'true'], { cwd: worktreePath, env: gitEnv });
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'config', 'core.hooksPath', NULL_HOOKS_PATH], { cwd: worktreePath, env: gitEnv });
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '--git-dir', gitDir, 'config', 'core.hooksPath', NULL_HOOKS_PATH], { env: gitEnv });
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '--git-dir', gitDir, 'config', 'gc.auto', '0'], { env: gitEnv });
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'config', 'user.name', 'agb-builder'], { cwd: worktreePath, env: gitEnv });
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'config', 'user.email', 'agb@local'], { cwd: worktreePath, env: gitEnv });
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'config', 'commit.gpgsign', 'false'], { cwd: worktreePath, env: gitEnv });
  execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'update-ref', `refs/heads/${baseRef}`, baseSha], { cwd: worktreePath, env: gitEnv });

  return { baseSha, gitDir };
}

const SAFE_ATTEMPT_GIT_CONFIG_KEYS = new Set([
  'core.repositoryformatversion',
  'core.filemode',
  'core.bare',
  'core.logallrefupdates',
  'core.symlinks',
  'core.ignorecase',
  'core.precomposeunicode',
  'core.worktreeconfig',
  'core.hookspath',
  'extensions.worktreeconfig',
  'extensions.objectformat',
  'user.name',
  'user.email',
  'commit.gpgsign',
  'gc.auto',
]);

const FORBIDDEN_ATTEMPT_GIT_ENTRIES = new Set([
  'commondir',
  'shallow',
  'modules',
  'worktrees',
  'branches',
  'remotes',
  'reftable',
]);

const ALLOWED_ATTEMPT_GIT_TOP_ENTRIES = new Set([
  'HEAD',
  'ORIG_HEAD',
  'COMMIT_EDITMSG',
  'MERGE_MSG',
  'MERGE_RR',
  'SQUASH_MSG',
  'FETCH_HEAD',
  'AUTO_MERGE',
  'rr-cache',
  'config',
  'config.worktree',
  'description',
  'hooks',
  'info',
  'index',
  'logs',
  'objects',
  'packed-refs',
  'refs',
]);

export function assertBaselineGitlinksOnly(stageRaw, gitDir, pinnedBaseSha, gitEnv) {
  let baselineGitlinks = null;
  for (const rec of String(stageRaw ?? '').split('\0')) {
    if (!rec.startsWith('160000 ')) continue;
    const tabIdx = rec.indexOf('\t');
    const metaParts = (tabIdx === -1 ? rec : rec.slice(0, tabIdx)).trim().split(/\s+/);
    const stagedSha = metaParts[1] || '';
    const stageNum = metaParts[2] || '';
    const subPath = tabIdx === -1 ? '' : rec.slice(tabIdx + 1);
    if (!subPath || stageNum !== '0' || !pinnedBaseSha) {
      throw new Error(`Security violation: submodule gitlink (160000) staged in attempt index: ${subPath || '<unknown>'}`);
    }
    if (!baselineGitlinks) {
      baselineGitlinks = new Map();
      try {
        const treeRaw = execFileSync(
          'git',
          ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', '--git-dir', gitDir, 'ls-tree', '-r', '-z', pinnedBaseSha],
          { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: gitEnv }
        );
        for (const tRec of treeRaw.split('\0')) {
          if (!tRec.startsWith('160000 ')) continue;
          const tTab = tRec.indexOf('\t');
          if (tTab === -1) continue;
          const tParts = tRec.slice(0, tTab).trim().split(/\s+/);
          baselineGitlinks.set(tRec.slice(tTab + 1), tParts[2] || '');
        }
      } catch {
        throw new Error(`Security violation: unable to verify baseline gitlinks against ${pinnedBaseSha}`);
      }
    }
    if (baselineGitlinks.get(subPath) !== stagedSha) {
      throw new Error(`Security violation: submodule gitlink (160000) staged in attempt index: ${subPath}`);
    }
  }
}

export function verifyWorktreeGitPointer(worktreePath, expectedGitDir, { allowHollowTestInflight = false } = {}) {
  const gitEntry = join(worktreePath, '.git');
  if (!existsSync(gitEntry)) {
    throw new Error(`Security violation: worktree .git pointer missing at ${gitEntry}`);
  }
  const stat = lstatSync(gitEntry);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Security violation: worktree .git pointer at ${gitEntry} is not a regular file`);
  }
  const content = readFileSync(gitEntry, 'utf8').trim();
  const match = content.match(/^gitdir:\s*(.+)$/);
  if (!match) {
    throw new Error(`Security violation: worktree .git pointer at ${gitEntry} has invalid format: ${content}`);
  }
  const target = match[1].trim();
  const resolvedTarget = resolve(worktreePath, target);
  const resolvedExpected = resolve(expectedGitDir);
  if (resolvedTarget !== resolvedExpected) {
    throw new Error(`Security violation: worktree .git pointer at ${gitEntry} redirected to ${resolvedTarget}, expected ${resolvedExpected}`);
  }
  const targetDirSt = lstatSync(resolvedTarget, { bigint: true, throwIfNoEntry: false });
  if (!targetDirSt || targetDirSt.isSymbolicLink() || !targetDirSt.isDirectory()) {
    throw new Error(`Security violation: attempt git database at ${resolvedTarget} is not a regular directory`);
  }
  const visitedGitDirs = new Set();
  const gitDirStack = [{ dir: resolvedTarget, rel: '', st: targetDirSt }];
  while (gitDirStack.length > 0) {
    const { dir, rel, st } = gitDirStack.pop();
    if (st.ino > 0n) {
      const inoKey = `${st.dev}:${st.ino}`;
      if (visitedGitDirs.has(inoKey)) continue;
      visitedGitDirs.add(inoKey);
    }
    let dirEntries;
    try {
      dirEntries = readdirSync(dir);
    } catch {
      throw new Error(`Security violation: unreadable directory '${rel || '.'}' in attempt git database`);
    }
    for (const entName of dirEntries) {
      if (!entName || entName === '.' || entName === '..') continue;
      if (!rel && FORBIDDEN_ATTEMPT_GIT_ENTRIES.has(entName)) {
        throw new Error(`Security violation: forbidden git layout entry '${entName}' in attempt git database`);
      }
      const isAllowedInflightEntry =
        !rel &&
        allowHollowTestInflight &&
        /^adlc-hollow-test-inflight\.json(?:\.tmp-\d+-[0-9a-f]+)?$/.test(entName);
      if (!rel && !ALLOWED_ATTEMPT_GIT_TOP_ENTRIES.has(entName) && !isAllowedInflightEntry) {
        throw new Error(`Security violation: unauthorized top-level git entry '${entName}' in attempt git database`);
      }
      const childRel = rel ? `${rel}/${entName}` : entName;
      const childPath = join(dir, entName);
      let cst;
      try {
        cst = lstatSync(childPath, { bigint: true });
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw new Error(`Security violation: unstatable entry '${childRel}' in attempt git database`);
      }
      if (cst.isSymbolicLink()) {
        throw new Error(`Security violation: symbolic link '${childRel}' found in attempt git database`);
      }
      if (isAllowedInflightEntry && cst.isDirectory()) {
        throw new Error(`Security violation: non-regular entry '${childRel}' found in attempt git database`);
      }
      if (cst.isDirectory()) {
        gitDirStack.push({ dir: childPath, rel: childRel, st: cst });
      } else if (!cst.isFile()) {
        throw new Error(`Security violation: non-regular entry '${childRel}' found in attempt git database`);
      } else if (childRel.startsWith('refs/heads/')) {
        const refVal = readFileSync(childPath, 'utf8').trim();
        if (!/^[0-9a-f]{40,64}$/i.test(refVal)) {
          throw new Error(`Security violation: invalid loose ref '${childRel}' in attempt git database`);
        }
      }
    }
  }

  const headFilePath = join(resolvedTarget, 'HEAD');
  const headFileSt = lstatSync(headFilePath, { throwIfNoEntry: false });
  if (!headFileSt || headFileSt.isSymbolicLink() || !headFileSt.isFile()) {
    throw new Error(`Security violation: HEAD in attempt git database is missing or not a regular file`);
  }
  const headText = readFileSync(headFilePath, 'utf8').trim();
  if (headText !== 'ref: refs/heads/candidate') {
    throw new Error(`Security violation: unauthorized HEAD target in attempt git database: ${headText}`);
  }

  const refsDir = join(resolvedTarget, 'refs');
  const refsSt = lstatSync(refsDir, { throwIfNoEntry: false });
  if (refsSt) {
    if (refsSt.isSymbolicLink() || !refsSt.isDirectory()) {
      throw new Error(`Security violation: refs path in attempt git database is not a regular directory`);
    }
    for (const refNamespace of readdirSync(refsDir)) {
      if (refNamespace !== 'heads' && refNamespace !== 'tags') {
        throw new Error(`Security violation: unauthorized refs/${refNamespace} namespace in attempt git database`);
      }
      const nsPath = join(refsDir, refNamespace);
      const nsSt = lstatSync(nsPath, { throwIfNoEntry: false });
      if (!nsSt || nsSt.isSymbolicLink() || !nsSt.isDirectory()) {
        throw new Error(`Security violation: refs/${refNamespace} in attempt git database is not a regular directory`);
      }
      if (refNamespace === 'tags' && readdirSync(nsPath).length > 0) {
        throw new Error(`Security violation: unauthorized tag in attempt git database`);
      }
    }
  }

  const packedRefsPath = join(resolvedTarget, 'packed-refs');
  const packedRefsSt = lstatSync(packedRefsPath, { throwIfNoEntry: false });
  if (packedRefsSt) {
    if (packedRefsSt.isSymbolicLink() || !packedRefsSt.isFile() || packedRefsSt.size > 256 * 1024) {
      throw new Error(`Security violation: invalid packed-refs in attempt git database`);
    }
    for (const rawLine of readFileSync(packedRefsPath, 'utf8').split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
      if (!/^[0-9a-f]{40,64}\s+refs\/heads\/[^\s]+$/i.test(trimmed)) {
        throw new Error(`Security violation: unauthorized ref in attempt packed-refs: ${trimmed}`);
      }
    }
  }

  // Verify hooks directory does not contain symlinks or unauthorized hook scripts
  const hooksDir = join(resolvedTarget, 'hooks');
  const hooksSt = lstatSync(hooksDir, { throwIfNoEntry: false });
  if (hooksSt) {
    if (hooksSt.isSymbolicLink() || !hooksSt.isDirectory()) {
      throw new Error(`Security violation: hooks path in attempt git database is not a regular directory`);
    }
    const entries = readdirSync(hooksDir);
    for (const ent of entries) {
      if (!ent.endsWith('.sample') || lstatSync(join(hooksDir, ent), { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Security violation: unexpected hook file found in attempt git database: ${ent}`);
      }
    }
  }

  // Reject info/attributes, info/grafts, or symlinks under info/, objects/, and objects/info/
  let pinnedBaseSha = null;
  const infoDir = join(resolvedTarget, 'info');
  const infoSt = lstatSync(infoDir, { throwIfNoEntry: false });
  if (infoSt) {
    if (infoSt.isSymbolicLink() || !infoSt.isDirectory()) {
      throw new Error(`Security violation: info path in attempt git database is not a regular directory`);
    }
    for (const ent of readdirSync(infoDir)) {
      const entPath = join(infoDir, ent);
      const entSt = lstatSync(entPath, { throwIfNoEntry: false });
      if (entSt?.isSymbolicLink() || ent === 'attributes' || ent === 'grafts') {
        throw new Error(`Security violation: unauthorized info/${ent} in attempt git database`);
      }
      if (ent === 'agb-base-sha') {
        if (!entSt || !entSt.isFile()) {
          throw new Error(`Security violation: info/agb-base-sha in attempt git database is not a regular file`);
        }
        const shaRaw = readFileSync(entPath, 'utf8').trim();
        if (!/^[0-9a-f]{40,64}$/i.test(shaRaw)) {
          throw new Error(`Security violation: invalid info/agb-base-sha in attempt git database`);
        }
        pinnedBaseSha = shaRaw;
      }
    }
  }
  const objDir = join(resolvedTarget, 'objects');
  const objSt = lstatSync(objDir, { throwIfNoEntry: false });
  if (objSt && (objSt.isSymbolicLink() || !objSt.isDirectory())) {
    throw new Error(`Security violation: objects path in attempt git database is not a regular directory`);
  }
  const objInfoDir = join(objDir, 'info');
  const objInfoSt = lstatSync(objInfoDir, { throwIfNoEntry: false });
  if (objInfoSt && (objInfoSt.isSymbolicLink() || !objInfoSt.isDirectory())) {
    throw new Error(`Security violation: objects/info path in attempt git database is not a regular directory`);
  }
  const altPath = join(objInfoDir, 'alternates');
  const altSt = lstatSync(altPath, { throwIfNoEntry: false });
  if (altSt) {
    if (altSt.isSymbolicLink() || !altSt.isFile()) {
      throw new Error(`Security violation: objects/info/alternates is not a regular file`);
    }
    if (basename(dirname(resolvedTarget)) === '.attempt_git' && basename(dirname(dirname(resolvedTarget))) === '.worktrees') {
      const inferredRepo = dirname(dirname(dirname(resolvedTarget)));
      let expectedObjectsDir;
      try {
        expectedObjectsDir = realpathSync(join(getGitCommonDir(inferredRepo), 'objects'));
      } catch {
        throw new Error(`Security violation: unable to resolve repository common objects directory for alternates check`);
      }
      const altLines = readFileSync(altPath, 'utf8').split('\n');
      for (const rawLine of altLines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        let realAlt;
        try {
          realAlt = realpathSync(resolve(objDir, trimmed));
        } catch {
          throw new Error(`Security violation: unresolvable objects/info/alternates entry: ${trimmed}`);
        }
        if (realAlt !== expectedObjectsDir) {
          throw new Error(`Security violation: unauthorized objects/info/alternates target: ${realAlt}`);
        }
      }
    }
  }

  // Inspect attempt config and config.worktree against strict safe key allowlist
  // (blocks clean/smudge filters, diff.external/textconv, core.fsmonitor, core.sshCommand, aliases, etc.)
  const gitEnv = {
    ...sanitizedGitEnv(),
    GIT_NO_REPLACE_OBJECTS: 'yes',
    GIT_CONFIG_SYSTEM: NULL_HOOKS_PATH,
    GIT_CONFIG_GLOBAL: NULL_HOOKS_PATH,
    GIT_COMMON_DIR: resolvedTarget,
  };
  const inferredRepoCommonGitDir =
    basename(dirname(resolvedTarget)) === '.attempt_git' && basename(dirname(dirname(resolvedTarget))) === '.worktrees'
      ? (() => {
          try {
            return getGitCommonDir(dirname(dirname(dirname(resolvedTarget))));
          } catch {
            return null;
          }
        })()
      : null;
  const repoAllowsDisabledSymlinks =
    inferredRepoCommonGitDir !== null && readRepoGitLayoutConfig(inferredRepoCommonGitDir).symlinks === 'false';
  let sawHooksPath = false;
  for (const cfgName of ['config', 'config.worktree']) {
    const cfgPath = join(resolvedTarget, cfgName);
    const cfgSt = lstatSync(cfgPath, { throwIfNoEntry: false });
    if (!cfgSt) continue;
    if (cfgSt.isSymbolicLink() || !cfgSt.isFile()) {
      throw new Error(`Security violation: ${cfgName} in attempt git database is not a regular file`);
    }
    let rawList = '';
    try {
      rawList = execFileSync(
        'git',
        ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'config', '--file', cfgPath, '--list', '-z'],
        { encoding: 'utf8', env: gitEnv }
      );
    } catch (err) {
      throw new Error(`Security violation: invalid ${cfgName} in attempt git database: ${err.message}`);
    }
    for (const entry of rawList.split('\0')) {
      if (!entry) continue;
      const nl = entry.indexOf('\n');
      const key = (nl === -1 ? entry : entry.slice(0, nl)).trim().toLowerCase();
      const val = nl === -1 ? '' : entry.slice(nl + 1);
      if (!SAFE_ATTEMPT_GIT_CONFIG_KEYS.has(key)) {
        throw new Error(`Security violation: unauthorized git config key in attempt database: ${key}`);
      }
      if (key === 'core.bare' && val.trim().toLowerCase() !== 'false') {
        throw new Error(`Security violation: core.bare tampered with: ${JSON.stringify(val)}`);
      }
      if (key === 'core.symlinks' && process.platform !== 'win32' && val.trim().toLowerCase() !== 'true' && !repoAllowsDisabledSymlinks) {
        throw new Error(`Security violation: core.symlinks disabled in attempt database: ${JSON.stringify(val)}`);
      }
      if (key === 'core.hookspath') {
        if (val !== NULL_HOOKS_PATH) {
          throw new Error(`Security violation: core.hooksPath tampered with: ${JSON.stringify(val)}`);
        }
        sawHooksPath = true;
      }
    }
  }
  if (!sawHooksPath) {
    throw new Error(`Security violation: core.hooksPath missing from attempt git database`);
  }

  // Verify effective core.hooksPath without .trim() (rejects whitespace-padded " /dev/null" or unset)
  let hp = '';
  try {
    hp = execFileSync(
      'git',
      ['-c', 'core.fsmonitor=', 'config', '--get', 'core.hooksPath'],
      { cwd: worktreePath, encoding: 'utf8', env: gitEnv }
    ).replace(/\r?\n$/, '');
  } catch {
    throw new Error(`Security violation: core.hooksPath unset or unreadable in worktree`);
  }
  if (hp !== NULL_HOOKS_PATH) {
    throw new Error(`Security violation: core.hooksPath tampered with: ${JSON.stringify(hp)}`);
  }

  const nestedGit = findNestedWorktreeGitEntry(worktreePath);
  if (nestedGit) {
    throw new Error(`Security violation: nested .git repository found inside worktree: ${nestedGit}`);
  }

  // Reject any newly staged or modified 160000 submodule gitlink in the attempt index before host `commitAll` runs
  if (existsSync(join(resolvedTarget, 'index'))) {
    let stageRaw = '';
    try {
      stageRaw = execFileSync(
        'git',
        ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', '--git-dir', resolvedTarget, 'ls-files', '--stage', '-z'],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: gitEnv }
      );
    } catch (err) {
      throw new Error(`Security violation: unreadable attempt git index: ${err.message}`);
    }
    assertBaselineGitlinksOnly(stageRaw, resolvedTarget, pinnedBaseSha, gitEnv);

    let flagsRaw = '';
    try {
      flagsRaw = execFileSync(
        'git',
        ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'submodule.recurse=no', '--git-dir', resolvedTarget, 'ls-files', '-v', '-z'],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: gitEnv }
      );
    } catch (err) {
      throw new Error(`Security violation: unreadable attempt git index status flags: ${err.message}`);
    }
    for (const fRec of flagsRaw.split('\0')) {
      if (!fRec) continue;
      const tag = fRec[0];
      if (tag === 'S' || (tag >= 'a' && tag <= 'z')) {
        throw new Error(`Security violation: skip-worktree or assume-unchanged flag set in attempt index: ${fRec.slice(2) || '<unknown>'}`);
      }
    }
  }

  return true;
}

export function hostMediatedFetch(repo, worktreePath, attemptNamespace, expectedGitDir = null) {
  if (expectedGitDir) {
    verifyWorktreeGitPointer(worktreePath, expectedGitDir);
  }
  const gitEnv = sanitizedGitEnv();
  const destRef = `refs/namespaces/${attemptNamespace}/refs/heads/candidate`;
  const gitUrl = pathToFileURL(join(worktreePath, '.git')).href;
  execFileSync(
    'git',
    [
      '-c',
      `core.hooksPath=${NULL_HOOKS_PATH}`,
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      gitUrl,
      `refs/heads/candidate:${destRef}`,
    ],
    { cwd: repo, env: gitEnv }
  );
  return execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'rev-parse', destRef], {
    cwd: repo,
    encoding: 'utf8',
    env: gitEnv,
  }).trim();
}


const MAX_IPC_DIFF_BYTES = 64 * 1024;

function truncateUtf8ToBytes(str, maxBytes) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  const buf = Buffer.from(s, 'utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

function readSafeNoFollowBytes(filePath, maxBytes) {
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(filePath, openFlags);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || (fst.nlink ?? 1) > 1 || fst.size < 0 || fst.size > maxBytes) {
      return null;
    }
    const buf = Buffer.allocUnsafe(fst.size);
    let offset = 0;
    while (offset < fst.size) {
      const n = readSync(fd, buf, offset, fst.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset < buf.length ? buf.subarray(0, offset) : buf;
  } finally {
    closeSync(fd);
  }
}

function allocateLiveDiffTmpView(pinnedGitDir) {
  const inferredRepo =
    basename(dirname(pinnedGitDir)) === '.attempt_git' && basename(dirname(dirname(pinnedGitDir))) === '.worktrees'
      ? dirname(dirname(dirname(pinnedGitDir)))
      : null;
  let rootContainer;
  let outerDir;
  if (inferredRepo) {
    const repoSt = lstatSync(inferredRepo, { throwIfNoEntry: false });
    if (!repoSt || repoSt.isSymbolicLink() || !repoSt.isDirectory()) return null;
    rootContainer = realpathSync(inferredRepo);
    outerDir = join(rootContainer, '.booster');
  } else {
    const home = homedir();
    const homeSt = lstatSync(home, { throwIfNoEntry: false });
    if (!homeSt || homeSt.isSymbolicLink() || !homeSt.isDirectory()) return null;
    rootContainer = realpathSync(home);
    outerDir = join(rootContainer, '.adlc');
  }
  const outerExisted = existsSync(outerDir);
  const outerPreSt = lstatSync(outerDir, { throwIfNoEntry: false });
  if (outerPreSt && (outerPreSt.isSymbolicLink() || !outerPreSt.isDirectory())) return null;
  mkdirSync(outerDir, { recursive: true, mode: 0o700 });
  const outerPostSt = lstatSync(outerDir, { throwIfNoEntry: false });
  if (!outerPostSt || outerPostSt.isSymbolicLink() || !outerPostSt.isDirectory()) return null;
  if (realpathSync(outerDir) !== outerDir) return null;
  if (!outerExisted) {
    try { chmodSync(outerDir, 0o700); } catch {}
  }

  const liveDiffParent = join(outerDir, 'live-diff-tmp');
  const parentExisted = existsSync(liveDiffParent);
  const parentPreSt = lstatSync(liveDiffParent, { throwIfNoEntry: false });
  if (parentPreSt && (parentPreSt.isSymbolicLink() || !parentPreSt.isDirectory())) return null;
  mkdirSync(liveDiffParent, { recursive: true, mode: 0o700 });
  const parentPostSt = lstatSync(liveDiffParent, { throwIfNoEntry: false });
  if (!parentPostSt || parentPostSt.isSymbolicLink() || !parentPostSt.isDirectory()) return null;
  if (realpathSync(liveDiffParent) !== liveDiffParent) return null;
  try { chmodSync(liveDiffParent, 0o700); } catch {}

  const tmpGitView = mkdtempSync(join(liveDiffParent, 'agb-live-diff-'));
  try { chmodSync(tmpGitView, 0o700); } catch {}
  return {
    inferredRepo: inferredRepo ? rootContainer : null,
    tmpGitView,
    cleanup() {
      try { forceRemoveTree(tmpGitView); } catch {}
      if (!parentExisted) {
        try { rmdirSync(liveDiffParent); } catch {}
      }
      if (!outerExisted) {
        try { rmdirSync(outerDir); } catch {}
      }
    },
  };
}

export function readLiveWorktreeDiff(worktreePath, baseRef, expectedGitDir) {
  if (!worktreePath || !expectedGitDir || !existsSync(worktreePath)) return '';
  const pinnedGitDir = resolve(expectedGitDir);
  let realWorkTree;
  try {
    if (lstatSync(worktreePath).isSymbolicLink()) return '';
    verifyWorktreeGitPointer(worktreePath, pinnedGitDir, { allowHollowTestInflight: true });
    realWorkTree = realpathSync(worktreePath);
  } catch {
    return '';
  }

  // Materialize a disposable host-owned Git view under `<repo>/.booster/live-diff-tmp`
  // (read/write-denied under macOS Seatbelt and unmounted under Linux bwrap) so host
  // `git diff` / `git ls-files` never opens builder-writable `pinnedGitDir/config`,
  // `config.worktree`, `commondir`, or shared `/tmp` paths while a builder is running.
  let liveTmp;
  try {
    liveTmp = allocateLiveDiffTmpView(pinnedGitDir);
  } catch {
    return '';
  }
  if (!liveTmp) return '';
  const { tmpGitView } = liveTmp;
  try {
    mkdirSync(join(tmpGitView, 'info'), { recursive: true, mode: 0o700 });
    mkdirSync(join(tmpGitView, 'objects', 'info'), { recursive: true, mode: 0o700 });
    mkdirSync(join(tmpGitView, 'refs', 'heads'), { recursive: true, mode: 0o700 });
    writeFileSync(join(tmpGitView, 'HEAD'), 'ref: refs/heads/candidate\n', { mode: 0o600, flag: 'wx' });
    const inferredRepoLayout = liveTmp.inferredRepo
      ? (() => {
          try {
            return readRepoGitLayoutConfig(getGitCommonDir(liveTmp.inferredRepo));
          } catch {
            return null;
          }
        })()
      : null;
    let filemode = inferredRepoLayout?.filemode ?? (process.platform === 'win32' ? 'false' : 'true');
    let symlinks = inferredRepoLayout?.symlinks ?? 'true';
    let ignorecase = inferredRepoLayout?.ignorecase ?? null;
    let precomposeunicode = inferredRepoLayout?.precomposeunicode ?? null;
    let isSha256 = Boolean(inferredRepoLayout?.isSha256);
    let pinnedBaseSha = null;
    try {
      const baseShaBuf = readSafeNoFollowBytes(join(pinnedGitDir, 'info', 'agb-base-sha'), 256);
      const shaStr = baseShaBuf ? baseShaBuf.toString('utf8').trim() : '';
      if (/^[0-9a-f]{40,64}$/i.test(shaStr)) {
        pinnedBaseSha = shaStr;
        if (shaStr.length === 64) isSha256 = true;
      }
    } catch {}
    for (const cfgName of ['config', 'config.worktree']) {
      try {
        const cfgBuf = readSafeNoFollowBytes(join(pinnedGitDir, cfgName), 16 * 1024);
        if (cfgBuf) {
          const cfgSrcPath = join(tmpGitView, `${cfgName}.src`);
          writeFileSync(cfgSrcPath, cfgBuf, { mode: 0o600, flag: 'wx' });
          try {
            const rawCfg = execFileSync(
              'git',
              ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', 'config', '--file', cfgSrcPath, '--list', '-z'],
              {
                encoding: 'utf8',
                env: {
                  ...sanitizedGitEnv(),
                  GIT_NO_REPLACE_OBJECTS: 'yes',
                  GIT_CONFIG_SYSTEM: NULL_HOOKS_PATH,
                  GIT_CONFIG_GLOBAL: NULL_HOOKS_PATH,
                },
              }
            );
            for (const rec of rawCfg.split('\0')) {
              if (!rec) continue;
              const nlIdx = rec.indexOf('\n');
              const k = (nlIdx === -1 ? rec : rec.slice(0, nlIdx)).trim().toLowerCase();
              const val = (nlIdx === -1 ? 'true' : rec.slice(nlIdx + 1)).trim().toLowerCase();
              if (k === 'core.filemode') filemode = parseGitBoolConfig(val) ?? filemode;
              else if (k === 'core.symlinks') symlinks = parseGitBoolConfig(val) ?? symlinks;
              else if (k === 'core.ignorecase') ignorecase = parseGitBoolConfig(val) ?? ignorecase;
              else if (k === 'core.precomposeunicode') precomposeunicode = parseGitBoolConfig(val) ?? precomposeunicode;
              else if (k === 'extensions.objectformat' && val === 'sha256') isSha256 = true;
            }
          } finally {
            rmSync(cfgSrcPath, { force: true });
          }
        }
      } catch {}
    }
    const synthesizedConfigLines = [
      '[core]',
      `\trepositoryformatversion = ${isSha256 ? '1' : '0'}`,
      `\tfilemode = ${filemode}`,
      `\tsymlinks = ${symlinks}`,
      ...(ignorecase !== null ? [`\tignorecase = ${ignorecase}`] : []),
      ...(precomposeunicode !== null ? [`\tprecomposeunicode = ${precomposeunicode}`] : []),
      '\tbare = false',
      `\thooksPath = ${NULL_HOOKS_PATH}`,
      ...(isSha256 ? ['[extensions]', '\tobjectformat = sha256'] : []),
    ];
    writeFileSync(join(tmpGitView, 'config'), `${synthesizedConfigLines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });

    const pinnedObjDir = join(pinnedGitDir, 'objects');
    const pinnedObjSt = lstatSync(pinnedObjDir, { throwIfNoEntry: false });
    if (!pinnedObjSt || pinnedObjSt.isSymbolicLink() || !pinnedObjSt.isDirectory()) return '';
    const altEntries = [realpathSync(pinnedObjDir)];
    const origAltBuf = (() => {
      try { return readSafeNoFollowBytes(join(pinnedObjDir, 'info', 'alternates'), 4096); } catch { return null; }
    })();
    if (origAltBuf) {
      for (const rawLine of origAltBuf.toString('utf8').split('\n')) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        try { altEntries.push(realpathSync(resolve(pinnedObjDir, trimmed))); } catch {}
      }
    }
    writeFileSync(join(tmpGitView, 'objects', 'info', 'alternates'), `${altEntries.join('\n')}\n`, { mode: 0o600, flag: 'wx' });

    const copyRefIfSafe = (refRel) => {
      const normalized = String(refRel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!normalized || normalized.includes('..')) return false;
      const srcRef = join(pinnedGitDir, 'refs', 'heads', normalized);
      let buf = null;
      try { buf = readSafeNoFollowBytes(srcRef, 256); } catch { buf = null; }
      if (!buf) return false;
      const sha = buf.toString('utf8').trim();
      if (!/^[0-9a-f]{40,64}$/i.test(sha)) return false;
      const dstRef = join(tmpGitView, 'refs', 'heads', normalized);
      mkdirSync(dirname(dstRef), { recursive: true, mode: 0o700 });
      writeFileSync(dstRef, `${sha}\n`, { mode: 0o600, flag: 'wx' });
      return true;
    };
    for (const refName of new Set(['candidate', baseRef].filter(Boolean))) {
      copyRefIfSafe(refName);
    }
    const packedBuf = (() => {
      try { return readSafeNoFollowBytes(join(pinnedGitDir, 'packed-refs'), 256 * 1024); } catch { return null; }
    })();
    if (packedBuf) {
      const safePackedLines = packedBuf
        .toString('utf8')
        .split('\n')
        .filter((l) => {
          const t = l.trim();
          return t.startsWith('#') || /^[0-9a-f]{40,64}\s+refs\/heads\/[^\s]+$/i.test(t);
        });
      if (safePackedLines.length > 0) {
        writeFileSync(join(tmpGitView, 'packed-refs'), `${safePackedLines.join('\n')}\n`, { mode: 0o600, flag: 'wx' });
      }
    }
    const idxBuf = (() => {
      try { return readSafeNoFollowBytes(join(pinnedGitDir, 'index'), 16 * 1024 * 1024); } catch { return null; }
    })();
    if (idxBuf) {
      writeFileSync(join(tmpGitView, 'index'), idxBuf, { mode: 0o600, flag: 'wx' });
    }

    const gitEnv = {
      ...sanitizedGitEnv(),
      GIT_NO_REPLACE_OBJECTS: 'yes',
      GIT_CONFIG_SYSTEM: NULL_HOOKS_PATH,
      GIT_CONFIG_GLOBAL: NULL_HOOKS_PATH,
      GIT_COMMON_DIR: tmpGitView,
    };
    const chunks = [];
    let hasStagedGitlink = false;
    try {
      const stageOut = execFileSync(
        'git',
        [
          '-c',
          `core.hooksPath=${NULL_HOOKS_PATH}`,
          '-c',
          'core.fsmonitor=',
          '-c',
          'submodule.recurse=no',
          '--git-dir',
          tmpGitView,
          'ls-files',
          '--stage',
          '-z',
        ],
        { cwd: realWorkTree, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env: gitEnv }
      );
      assertBaselineGitlinksOnly(stageOut, tmpGitView, pinnedBaseSha, gitEnv);
    } catch {
      hasStagedGitlink = true;
    }
    if (!hasStagedGitlink) {
      try {
        const trackedDiff = execFileSync(
          'git',
          [
            '-c',
            `core.hooksPath=${NULL_HOOKS_PATH}`,
            '-c',
            'core.fsmonitor=',
            '-c',
            'diff.external=',
            '-c',
            'submodule.recurse=no',
            '--git-dir',
            tmpGitView,
            '--work-tree',
            realWorkTree,
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            '--ignore-submodules=all',
            baseRef,
            '--',
            '.',
            ':(exclude)AGENTS.md',
            ':(exclude).adlc/tickets',
            ':(exclude).agb_home',
            ':(exclude).agb_home/**',
          ],
          { cwd: realWorkTree, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env: gitEnv }
        );
        if (trackedDiff) chunks.push(trackedDiff);
      } catch {}
    }

    try {
      const untrackedOut = execFileSync(
        'git',
        [
          '-c',
          `core.hooksPath=${NULL_HOOKS_PATH}`,
          '-c',
          'core.fsmonitor=',
          '-c',
          'diff.external=',
          '-c',
          'submodule.recurse=no',
          '--git-dir',
          tmpGitView,
          '--work-tree',
          realWorkTree,
          'ls-files',
          '-z',
          '--others',
          '--exclude-standard',
        ],
        { cwd: realWorkTree, encoding: 'utf8', maxBuffer: 1024 * 1024, env: gitEnv }
      );
      const untrackedFiles = untrackedOut
        .split('\0')
        .filter(Boolean)
        .filter((f) => {
          const norm = path.posix.normalize(f);
          if (norm !== f || f.startsWith('/') || f.startsWith('\\') || f.split('/').some((s) => s === '.' || s === '..')) {
            return false;
          }
          return (
            f !== 'AGENTS.md' &&
            !f.startsWith('.adlc/') &&
            f !== '.adlc' &&
            !f.startsWith('.agb_home/') &&
            f !== '.agb_home' &&
            !f.startsWith('node_modules/') &&
            f !== 'node_modules' &&
            !f.startsWith('.worktrees/') &&
            !f.startsWith('.booster/')
          );
        });
      let currentBytes = Buffer.byteLength(chunks.join(''), 'utf8');
      for (const rel of untrackedFiles) {
        if (currentBytes >= MAX_IPC_DIFF_BYTES) break;
        const segments = rel.split('/');
        let curParent = realWorkTree;
        let unsafeParent = false;
        for (let sIdx = 0; sIdx < segments.length - 1; sIdx++) {
          curParent = join(curParent, segments[sIdx]);
          const pSt = lstatSync(curParent, { throwIfNoEntry: false });
          if (!pSt || pSt.isSymbolicLink() || !pSt.isDirectory()) {
            unsafeParent = true;
            break;
          }
        }
        if (unsafeParent) continue;
        const full = join(curParent, segments[segments.length - 1]);
        try {
          const content = readSafeNoFollowBytes(full, 512 * 1024);
          if (!content) continue;
          if (content.subarray(0, Math.min(content.length, 2048)).includes(0)) {
            const binBlock = `diff --git a/${rel} b/${rel}\nnew file\nBinary file ${rel} added\n`;
            chunks.push(binBlock);
            currentBytes += Buffer.byteLength(binBlock, 'utf8');
            continue;
          }
          const textLines = content.toString('utf8').split('\n').slice(0, 120);
          const block =
            `diff --git a/${rel} b/${rel}\n--- /dev/null\n+++ b/${rel}\n` +
            textLines.map((l) => `+${l}`).join('\n') +
            '\n';
          chunks.push(block);
          currentBytes += Buffer.byteLength(block, 'utf8');
        } catch {}
      }
    } catch {}

    return truncateUtf8ToBytes(chunks.join(''), MAX_IPC_DIFF_BYTES);
  } catch {
    return '';
  } finally {
    liveTmp.cleanup();
  }
}

export function computeTicketResumeHash(t) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ id: t?.id ?? '', scope: [...(t?.scope ?? [])].sort() }))
    .digest('hex');
}

export function isCommitAncestorAndUnreverted(repo, baseRef, commitSha, ticketId, gitEnv) {
  if (!commitSha || !/^[0-9a-f]{40,64}$/i.test(commitSha)) return false;
  try {
    execFileSync(
      'git',
      ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'merge-base', '--is-ancestor', commitSha, baseRef],
      { cwd: repo, stdio: 'ignore', env: gitEnv }
    );
  } catch {
    return false;
  }
  try {
    const afterSubjects = execFileSync(
      'git',
      ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'log', '--format=%s', `${commitSha}..${baseRef}`],
      { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv }
    );
    const idLower = ticketId.toLowerCase();
    for (const raw of afterSubjects.split('\n')) {
      const s = raw.trim().toLowerCase();
      if (
        s.startsWith(`revert "${idLower}: `) ||
        s.startsWith(`revert "merge: ${idLower} (agb)"`)
      ) {
        return false;
      }
    }
  } catch {}
  return true;
}

export function verifyTicketLandedOnBase(repo, baseRef, ticketId, { mergeSha = null } = {}) {
  if (!ticketId || typeof ticketId !== 'string' || !TICKET_ID_RE.test(ticketId)) return false;
  const gitEnv = sanitizedGitEnv();

  if (mergeSha && isCommitAncestorAndUnreverted(repo, baseRef, mergeSha, ticketId, gitEnv)) {
    return true;
  }

  try {
    const logLines = execFileSync(
      'git',
      [
        '-c',
        `core.hooksPath=${NULL_HOOKS_PATH}`,
        'log',
        '--fixed-strings',
        `--grep=${ticketId}`,
        '-n',
        '50',
        '--format=%H %s',
        baseRef,
      ],
      { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: gitEnv }
    );
    const prefixLower = `${ticketId.toLowerCase()}: `;
    const mergeLower = `merge: ${ticketId.toLowerCase()} (agb)`;
    for (const raw of logLines.split('\n')) {
      const spaceIdx = raw.indexOf(' ');
      if (spaceIdx <= 0) continue;
      const sha = raw.slice(0, spaceIdx).trim();
      const subjLower = raw.slice(spaceIdx + 1).trim().toLowerCase();
      if (
        (subjLower === mergeLower || subjLower.startsWith(prefixLower)) &&
        isCommitAncestorAndUnreverted(repo, baseRef, sha, ticketId, gitEnv)
      ) {
        return true;
      }
    }
  } catch {}

  return false;
}

export function findNearestNodeModules(startDir) {
  let dir = resolve(startDir);
  let stopDir = dir;
  try {
    const commonGit = execFileSync(
      'git',
      ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, 'rev-parse', '--git-common-dir'],
      { cwd: dir, encoding: 'utf8', env: sanitizedGitEnv(), stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (commonGit) stopDir = dirname(resolve(dir, commonGit));
  } catch {}
  while (true) {
    const cand = join(dir, 'node_modules');
    try {
      const st = statSync(cand);
      if (st.isDirectory() && !existsSync(join(cand, '.agb-materialized'))) {
        return cand;
      }
    } catch {}
    if (dir === stopDir) return join(startDir, 'node_modules');
    const parent = dirname(dir);
    if (parent === dir || (parent !== stopDir && !parent.startsWith(stopDir + path.sep))) {
      return join(startDir, 'node_modules');
    }
    dir = parent;
  }
}

export function restoreWorktreeCommittedState(wt, { purgeRootNodeModules = true } = {}) {
  purgeNestedGitAndRestoreWritePerms(wt, {
    purgeRootNodeModules,
    unlinkEscapingSymlinks: true,
    purgeAtomicTemps: true,
  });
  const env = { ...sanitizedGitEnv(), GIT_NO_REPLACE_OBJECTS: 'yes' };
  try {
    execFileSync(
      'git',
      ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', '-c', 'submodule.recurse=no', 'reset', '-q', 'HEAD', '--', '.'],
      { cwd: wt, env, stdio: 'ignore' },
    );
  } catch {}
  try {
    execFileSync(
      'git',
      [
        '--no-replace-objects',
        '-c', `core.hooksPath=${NULL_HOOKS_PATH}`,
        '-c', 'core.fsmonitor=',
        '-c', 'diff.external=',
        '-c', 'submodule.recurse=no',
        'clean',
        '-ffdx',
        '-e', '/.git',
        '-e', '/AGENTS.md',
        '-e', '/.adlc',
        '-e', '/.agb_home',
        '-e', '/node_modules',
      ],
      { cwd: wt, env, stdio: 'ignore' },
    );
  } catch {}
  try {
    forceRemoveTree(join(wt, '.booster'));
  } catch {}
  try {
    execFileSync(
      'git',
      ['--no-replace-objects', '-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.fsmonitor=', '-c', 'diff.external=', '-c', 'submodule.recurse=no', 'checkout', '-f', 'HEAD', '--', '.'],
      { cwd: wt, env, stdio: 'ignore' },
    );
  } catch {}
}

export function currentHead(repo) {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', env: sanitizedGitEnv() }).trim();
}
