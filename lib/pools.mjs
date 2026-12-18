// Per-pool concurrency control + tier routing + quota coordination.
//
// Antigravity quota pools are independent (verified: 4 Gemini + 4 Claude
// concurrent with no mutual interference). The scheduler holds semaphores per pool,
// and routing spreads load across pools rather than queueing on one.
//
// Under ADLC P3/P4, this module coordinates dynamic scaling from upstream `agy usage --json`
// telemetry, durable v2 lease state, parent-mediated heartbeats, PID reuse defense,
// bi-directional v0.7/v0.8 handoff, and coordinated pool draining.

import {
  MODELS,
  poolOf,
  familyOf,
  upstreamPoolOf,
  TIER_CANDIDATES,
  PROSECUTORS,
  PROSECUTOR_CANDIDATES,
  sameFamilyProsecutorsFor,
  tierCandidates,
} from './models.mjs';
import { resolveAgyBinary } from "./plugin-paths.mjs";
import { stageReadonlyGeminiHome, resolveUserHome } from './agy.mjs';

export {
  TIER_CANDIDATES,
  PROSECUTORS,
  PROSECUTOR_CANDIDATES,
  sameFamilyProsecutorsFor,
  tierCandidates,
  poolOf,
  upstreamPoolOf,
};
import {
  writeFileSync,
  readFileSync,
  existsSync,
  renameSync,
  mkdirSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
  rmSync,
  lstatSync,
  realpathSync,
  statSync,
  constants,
  fstatSync,
  chmodSync,
  writeSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

const execFileP = promisify(execFile);

export class LegacyFleetActiveError extends Error {
  constructor(
    message = "Active legacy (v0.7) fleet detected in agb_pools_shared.json. Concurrent execution of v0.7 and v0.8 coordinators is strictly prohibited. Wait for legacy workers to complete or run 'agb pool drain' before launching v0.8."
  ) {
    super(message);
    this.name = 'LegacyFleetActiveError';
    this.code = 'ERR_LEGACY_FLEET_ACTIVE';
  }
}

export class ActiveV2LeasesPresentError extends Error {
  constructor(
    message = "Cannot run older binary while v2 leases are active. Run 'agb pool drain' or wait for workers to complete."
  ) {
    super(message);
    this.name = 'ActiveV2LeasesPresentError';
    this.code = 'ERR_ACTIVE_V2_LEASES_PRESENT';
  }
}

export const RFC3339_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const LEASE_TTL_MS = 45_000;

export const BASE_CAPS = {
  gemini: 12,
  claude_gpt: 4,
  'claude-gpt': 4,
};

// Probed ceilings (docs/calibration/probes-2026-07-14.md). Gemini Flash
// can sustain 8 concurrent requests. GPT-OSS throttles above 2.
export const DEFAULT_CAPS = {
  'gemini-flash': 8,
  'gemini-pro': 4,
  claude: 4,
  'gpt-oss': 2,
};


const IS_BUNDLED_POOLS = typeof __AGB_BUNDLED__ !== 'undefined' && __AGB_BUNDLED__ === true;

function isBundledPoolsRuntime() {
  return IS_BUNDLED_POOLS || (typeof __AGB_BUNDLED__ !== 'undefined' && __AGB_BUNDLED__ === true);
}

export function getStateFile() {
  if (!isBundledPoolsRuntime()) {
    if (process.env.AGB_QUOTA_STATE) return process.env.AGB_QUOTA_STATE;
    if (process.env.AGB_POOLS_DIR) return join(process.env.AGB_POOLS_DIR, 'agb_pools_shared.json');
  }
  return join(tmpdir(), 'agb_pools_shared.json');
}

export function getV2StateFile() {
  if (!isBundledPoolsRuntime()) {
    if (process.env.AGB_POOLS_V2) return process.env.AGB_POOLS_V2;
    if (process.env.AGB_POOLS_DIR) return join(process.env.AGB_POOLS_DIR, 'agb_pools_v2.json');
    if (process.env.AGB_QUOTA_STATE) {
      return process.env.AGB_QUOTA_STATE.endsWith('.json')
        ? process.env.AGB_QUOTA_STATE.slice(0, -5) + '_v2.json'
        : process.env.AGB_QUOTA_STATE + '_v2.json';
    }
  }
  return join(tmpdir(), 'agb_pools_v2.json');
}

export function getLockFile() {
  if (!isBundledPoolsRuntime()) {
    if (process.env.AGB_POOLS_LOCK) return process.env.AGB_POOLS_LOCK;
    if (process.env.AGB_POOLS_DIR) return join(process.env.AGB_POOLS_DIR, 'agb_pools_shared.lock');
    if (process.env.AGB_QUOTA_STATE) {
      return process.env.AGB_QUOTA_STATE.endsWith('.json')
        ? process.env.AGB_QUOTA_STATE.slice(0, -5) + '.lock'
        : process.env.AGB_QUOTA_STATE + '.lock';
    }
  }
  return join(tmpdir(), 'agb_pools_shared.lock');
}

export function getStatusLineQuotaFile() {
  return !isBundledPoolsRuntime() && process.env.AGB_STATUSLINE_QUOTA_FILE
    ? process.env.AGB_STATUSLINE_QUOTA_FILE
    : join(dirname(getV2StateFile()), 'agb_statusline_quota.json');
}

function isValidStatusLinePoolWindow(poolObj, nowMs) {
  if (!poolObj || typeof poolObj !== 'object' || Array.isArray(poolObj)) return false;
  const {
    fiveHourRemainingPercent: p5h,
    weeklyRemainingPercent: pWeekly,
    fiveHourResetTime: r5h,
    weeklyResetTime: rWeekly,
  } = poolObj;
  if (typeof p5h !== 'number' || !Number.isFinite(p5h) || p5h < 0 || p5h > 100) return false;
  if (typeof pWeekly !== 'number' || !Number.isFinite(pWeekly) || pWeekly < 0 || pWeekly > 100) return false;
  if (typeof r5h !== 'string' || !RFC3339_UTC_RE.test(r5h)) return false;
  if (typeof rWeekly !== 'string' || !RFC3339_UTC_RE.test(rWeekly)) return false;
  const t5h = Date.parse(r5h);
  const tWeekly = Date.parse(rWeekly);
  const isUnavailableZero = poolObj.unavailable === true && p5h === 0 && pWeekly === 0 && t5h === 0 && tWeekly === 0;
  if (isUnavailableZero) return true;
  if (!Number.isFinite(t5h) || (t5h < nowMs - 10_000 && !(t5h === 0 && p5h === 100))) return false;
  if (!Number.isFinite(tWeekly) || (tWeekly < nowMs - 10_000 && !(tWeekly === 0 && pWeekly === 100))) return false;
  return true;
}

function isValidNormalizedQuotaPayload(normalizedQuota, nowMs) {
  if (!normalizedQuota || typeof normalizedQuota !== 'object' || Array.isArray(normalizedQuota)) return false;
  return (
    isValidStatusLinePoolWindow(normalizedQuota.gemini, nowMs) &&
    isValidStatusLinePoolWindow(normalizedQuota.claude_gpt, nowMs)
  );
}

function hasTrustedStatusLineDir(dirStat, getuidFn = process.getuid) {
  if (typeof getuidFn !== 'function') return true;
  const uid = getuidFn();
  const isSticky = (dirStat.mode & 0o1000) !== 0;
  return isSticky || dirStat.uid === uid;
}

function hasTrustedStatusLineOwnership(fileStat, dirStat, getuidFn = process.getuid) {
  if (!hasTrustedStatusLineDir(dirStat, getuidFn)) return false;
  if (typeof getuidFn !== 'function') return true;
  return fileStat.uid === getuidFn();
}

export function writeStatusLineQuotaCache(
  normalizedQuota,
  { nowMs = Date.now(), minWriteIntervalMs = 15_000, lstatSyncFn = lstatSync, getuidFn = process.getuid } = {}
) {
  try {
    if (!Number.isFinite(nowMs) || !isValidNormalizedQuotaPayload(normalizedQuota, nowMs)) {
      return false;
    }

    const file = getStatusLineQuotaFile();
    const dir = dirname(file);

    let preDirStat = null;
    try {
      preDirStat = lstatSyncFn(dir);
      if (preDirStat.isSymbolicLink() || !preDirStat.isDirectory()) return false;
      if (!hasTrustedStatusLineDir(preDirStat, getuidFn)) return false;
    } catch (err) {
      if (err?.code !== 'ENOENT') return false;
    }

    let fileExists = false;
    try {
      const fileStat = lstatSyncFn(file);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
      if (preDirStat && !hasTrustedStatusLineOwnership(fileStat, preDirStat, getuidFn)) {
        return false;
      }
      fileExists = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') return false;
    }

    if (fileExists) {
      try {
        const existing = JSON.parse(readFileSync(file, 'utf8'));
        const eg = existing?.quota?.gemini;
        const ec = existing?.quota?.claude_gpt;
        if (
          existing &&
          typeof existing === 'object' &&
          typeof existing.updatedAt === 'number' &&
          Number.isFinite(existing.updatedAt) &&
          nowMs - existing.updatedAt >= 0 &&
          nowMs - existing.updatedAt < minWriteIntervalMs &&
          eg &&
          ec &&
          typeof eg.fiveHourRemainingPercent === 'number' &&
          Number.isFinite(eg.fiveHourRemainingPercent) &&
          typeof eg.weeklyRemainingPercent === 'number' &&
          Number.isFinite(eg.weeklyRemainingPercent) &&
          typeof ec.fiveHourRemainingPercent === 'number' &&
          Number.isFinite(ec.fiveHourRemainingPercent) &&
          typeof ec.weeklyRemainingPercent === 'number' &&
          Number.isFinite(ec.weeklyRemainingPercent) &&
          Math.abs(normalizedQuota.gemini.fiveHourRemainingPercent - eg.fiveHourRemainingPercent) < 2.0 &&
          Math.abs(normalizedQuota.gemini.weeklyRemainingPercent - eg.weeklyRemainingPercent) < 2.0 &&
          Math.abs(normalizedQuota.claude_gpt.fiveHourRemainingPercent - ec.fiveHourRemainingPercent) < 2.0 &&
          Math.abs(normalizedQuota.claude_gpt.weeklyRemainingPercent - ec.weeklyRemainingPercent) < 2.0
        ) {
          return false;
        }
      } catch {
        // Malformed existing cache file: proceed to overwrite atomically.
      }
    }

    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const postDirStat = lstatSyncFn(dir);
    if (postDirStat.isSymbolicLink() || !postDirStat.isDirectory()) return false;
    if (!hasTrustedStatusLineDir(postDirStat, getuidFn)) return false;
    try {
      const postFileStat = lstatSyncFn(file);
      if (postFileStat.isSymbolicLink() || !postFileStat.isFile()) return false;
      if (!hasTrustedStatusLineOwnership(postFileStat, postDirStat, getuidFn)) return false;
    } catch (err) {
      if (err?.code !== 'ENOENT') return false;
    }

    const payload = {
      updatedAt: nowMs,
      quota: {
        gemini: { ...normalizedQuota.gemini },
        claude_gpt: { ...normalizedQuota.claude_gpt },
        'claude-gpt': { ...normalizedQuota.claude_gpt },
      },
    };

    const tmpPath = `${file}.${process.pid}.${nowMs}.${randomUUID()}.tmp`;
    const fd = openSync(tmpPath, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(payload), 'utf8');
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, file);
    } catch {
      try { unlinkSync(tmpPath); } catch {}
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function readFreshStatusLineQuotaCache({
  maxAgeMs = 60_000,
  nowMs = Date.now(),
  lstatSyncFn = lstatSync,
  getuidFn = process.getuid,
} = {}) {
  try {
    if (!Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs)) return null;
    const file = getStatusLineQuotaFile();
    const dir = dirname(file);

    const dirStat = lstatSyncFn(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;

    const fileStat = lstatSyncFn(file);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
    if (!hasTrustedStatusLineOwnership(fileStat, dirStat, getuidFn)) return null;

    let raw;
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try {
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (typeof data.updatedAt !== 'number' || !Number.isFinite(data.updatedAt)) return null;
    if (nowMs - data.updatedAt > maxAgeMs) return null;
    if (data.updatedAt > nowMs + 10_000) return null;
    if (!isValidNormalizedQuotaPayload(data.quota, nowMs)) return null;

    if (!data.quota['claude-gpt'] || typeof data.quota['claude-gpt'] !== 'object') {
      data.quota['claude-gpt'] = { ...data.quota.claude_gpt };
    }
    return { updatedAt: data.updatedAt, quota: data.quota };
  } catch {
    return null;
  }
}

export function isProcessAlive(pid, expectedStartTime = null) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err.code !== 'EPERM') return false;
  }
  if (expectedStartTime) {
    const curStart = getProcessStartTime(pid);
    if (!curStart || curStart !== expectedStartTime) {
      return false;
    }
  }
  return true;
}

export function terminateWorkerTree(pid, expectedStartTime = null) {
  if (!pid || typeof pid !== 'number' || !expectedStartTime) return;
  if (!isProcessAlive(pid, expectedStartTime)) return;

  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {}
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
}

export function getProcessStartTime(pid) {
  if (!pid || typeof pid !== 'number') return null;
  try {
    if (process.platform === 'linux') {
      const content = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = content.lastIndexOf(')');
      if (closeParen !== -1) {
        const rest = content.slice(closeParen + 2).trim().split(/\s+/);
        return rest[19] ?? null;
      }
    } else if (process.platform === 'darwin') {
      const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return out || null;
    } else if (process.platform === 'win32') {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).StartTime.Ticks`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return out || null;
    }
  } catch {}
  return null;
}

function reclaimStaleLock(lockFile, expectedToken, expectedIno) {
  const staleMoved = `${lockFile}.stale.${process.pid}.${randomUUID()}`;
  try {
    try {
      const curStat = statSync(lockFile);
      if (expectedIno !== undefined && curStat.ino !== expectedIno) return;
      if (expectedToken) {
        const curData = JSON.parse(readFileSync(lockFile, 'utf8'));
        if (curData?.token !== expectedToken) return;
      }
    } catch {
      return;
    }

    renameSync(lockFile, staleMoved);
    let movedData = null;
    try {
      movedData = JSON.parse(readFileSync(staleMoved, 'utf8'));
    } catch {}
    if (!expectedToken || movedData?.token === expectedToken) {
      try { unlinkSync(staleMoved); } catch {}
    } else {
      try {
        if (!existsSync(lockFile)) {
          renameSync(staleMoved, lockFile);
        } else {
          try { unlinkSync(staleMoved); } catch {}
        }
      } catch {
        try { unlinkSync(staleMoved); } catch {}
      }
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      try { unlinkSync(staleMoved); } catch {}
    }
  }
}

export async function withLock(lockFile = getLockFile(), fn, { timeoutMs = 10000, retryMs = 25, startTimeLookup = getProcessStartTime } = {}) {
  const dir = dirname(lockFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockToken = `${process.pid}:${randomUUID()}`;
  // Start-time lookup first so the timeout measures only lock waiting (see withLockSync).
  const myStartTime = startTimeLookup(process.pid);
  const deadline = Date.now() + timeoutMs;

  let lockAcquired = false;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startTime: myStartTime, token: lockToken, ts: Date.now() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      lockAcquired = true;
      break;
    } catch (err) {
      if (err.code === 'EEXIST') {
        // Inspect lock for dead holder or recycled PID
        try {
          const curStat = statSync(lockFile);
          const raw = readFileSync(lockFile, 'utf8');
          const data = JSON.parse(raw);
          const ownerAlive = typeof data?.pid === 'number' && data.pid > 0 && isProcessAlive(data.pid, data.startTime ?? null);
          if (!ownerAlive) {
            reclaimStaleLock(lockFile, data?.token, curStat.ino);
            continue;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, retryMs));
      } else {
        throw err;
      }
    }
  }

  if (!lockAcquired) {
    throw new Error(`Timeout acquiring lock on ${lockFile} after ${timeoutMs}ms`);
  }

  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return await res;
    }
    return res;
  } finally {
    try {
      if (existsSync(lockFile)) {
        const raw = readFileSync(lockFile, 'utf8');
        const data = JSON.parse(raw);
        if (data.token === lockToken) {
          unlinkSync(lockFile);
        }
      }
    } catch {}
  }
}

export function withLockSync(lockFile = getLockFile(), fn, { timeoutMs = 5000, retryMs = 10, startTimeLookup = getProcessStartTime } = {}) {
  const dir = dirname(lockFile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockToken = `${process.pid}:${randomUUID()}`;
  // Look up our own start time BEFORE arming the deadline: on darwin this
  // shells out to ps, which can consume a short timeout before any lock wait.
  const myStartTime = startTimeLookup(process.pid);
  const deadline = Date.now() + timeoutMs;

  let lockAcquired = false;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, startTime: myStartTime, token: lockToken, ts: Date.now() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      lockAcquired = true;
      break;
    } catch (err) {
      if (err.code === 'EEXIST') {
        try {
          const curStat = statSync(lockFile);
          const raw = readFileSync(lockFile, 'utf8');
          const data = JSON.parse(raw);
          const ownerAlive = typeof data?.pid === 'number' && data.pid > 0 && isProcessAlive(data.pid, data.startTime ?? null);
          if (!ownerAlive) {
            reclaimStaleLock(lockFile, data?.token, curStat.ino);
            continue;
          }
        } catch {}
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryMs);
      } else {
        throw err;
      }
    }
  }

  if (!lockAcquired) {
    throw new Error(`Timeout acquiring lock on ${lockFile} after ${timeoutMs}ms`);
  }

  try {
    return fn();
  } finally {
    try {
      if (existsSync(lockFile)) {
        const raw = readFileSync(lockFile, 'utf8');
        const data = JSON.parse(raw);
        if (data.token === lockToken) {
          unlinkSync(lockFile);
        }
      }
    } catch {}
  }
}

export function durableWriteJson(
  targetPath,
  data,
  {
    lstatSyncFn = lstatSync,
    mkdirSyncFn = mkdirSync,
    openSyncFn = openSync,
    writeFileSyncFn = writeFileSync,
    fsyncSyncFn = fsyncSync,
    closeSyncFn = closeSync,
    renameSyncFn = renameSync,
    unlinkSyncFn = unlinkSync,
  } = {},
) {
  const dir = dirname(targetPath);
  try {
    const preDirStat = lstatSyncFn(dir);
    if (preDirStat.isSymbolicLink() || !preDirStat.isDirectory()) {
      throw new Error(`Refusing durableWriteJson: non-directory or symlink parent directory: ${dir}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  mkdirSyncFn(dir, { recursive: true, mode: 0o700 });
  const postDirStat = lstatSyncFn(dir);
  if (postDirStat.isSymbolicLink() || !postDirStat.isDirectory()) {
    throw new Error(`Refusing durableWriteJson: parent directory became symlink or non-directory: ${dir}`);
  }
  try {
    const targetStat = lstatSyncFn(targetPath);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      throw new Error(`Refusing durableWriteJson: target is symlink or non-regular file: ${targetPath}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);
  const fd = openSyncFn(tmpPath, openFlags, 0o600);
  try {
    writeFileSyncFn(fd, JSON.stringify(data, null, 2), 'utf8');
    try { fsyncSyncFn(fd); } catch {}
  } catch (err) {
    try { closeSyncFn(fd); } catch {}
    try { unlinkSyncFn(tmpPath); } catch {}
    throw err;
  }
  closeSyncFn(fd);
  try {
    renameSyncFn(tmpPath, targetPath);
  } catch (err) {
    try { unlinkSyncFn(tmpPath); } catch {}
    throw err;
  }
  try {
    const dirFd = openSyncFn(dir, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    try { fsyncSyncFn(dirFd); } catch {}
    closeSyncFn(dirFd);
  } catch {}
}

export function readSharedState() {
  try {
    const file = getStateFile();
    if (existsSync(file)) {
      return JSON.parse(readFileSync(file, 'utf8'));
    }
  } catch {}
  return {};
}

export function writeSharedState(state) {
  try {
    withLockSync(getLockFile(), () => {
      const file = getStateFile();
      const cur = readSharedState();
      const existing = cur[process.pid];
      const isV2 = existing?.v2Mirror || existing?.v2 || existing?.schemaVersion === 2 || state?.v2Mirror || state?.v2 || state?.schemaVersion === 2;
      cur[process.pid] = {
        ...existing,
        ...state,
        ...(isV2 ? { v2Mirror: true } : {}),
      };
      durableWriteJson(file, cur);
    });
  } catch {}
}

export function assertNoActiveLegacyFleet() {
  const file = getStateFile();
  if (!existsSync(file)) return;
  let shared;
  try {
    shared = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return;
  }
  if (!shared || typeof shared !== 'object') return;

  if (shared.status === 'DRAINING' || shared.draining) {
    throw new LegacyFleetActiveError("Fleet is currently DRAINING. Concurrent dispatch is prohibited during pool drain.");
  }

  const now = Date.now();
  let legacyActive = false;
  if (shared.activeSchemaVersion !== 2 && shared.inFlight && typeof shared.inFlight === 'object') {
    for (const count of Object.values(shared.inFlight)) {
      if (Number(count) > 0) legacyActive = true;
    }
  }
  for (const [key, val] of Object.entries(shared)) {
    if (/^\d+$/.test(key) && key !== String(process.pid) && val && typeof val === 'object') {
      if (val.v2Mirror || val.v2 || val.schemaVersion === 2) {
        continue;
      }
      if (val.inFlight && typeof val.inFlight === 'object') {
        for (const count of Object.values(val.inFlight)) {
          if (Number(count) > 0) {
            const pid = Number(key);
            if (isProcessAlive(pid, val.startTime || null) || (now - (val.ts || 0) < 60000)) {
              legacyActive = true;
            }
          }
        }
      }
    }
  }
  if (legacyActive) {
    throw new LegacyFleetActiveError();
  }
}

export function readV2State({ allowLegacy = false } = {}) {
  if (!allowLegacy) {
    assertNoActiveLegacyFleet();
  }
  const v2File = getV2StateFile();
  if (existsSync(v2File)) {
    let data;
    try {
      data = JSON.parse(readFileSync(v2File, 'utf8'));
    } catch (e) {
      throw new Error(`Failed to read authoritative v2 state at ${v2File}: ${e.message}`);
    }
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      if (!allowLegacy && data.status === 'DRAINING') {
        throw new LegacyFleetActiveError("Fleet is currently DRAINING. Concurrent dispatch is prohibited during pool drain.");
      }
      if (!data.pools || typeof data.pools !== 'object' || Array.isArray(data.pools)) {
        data.pools = {
          gemini: { baseCap: 12, scaledCap: 12, effectivePercent: 100, inFlight: 0, reserved: 0 },
          claude_gpt: { baseCap: 4, scaledCap: 4, effectivePercent: 100, inFlight: 0, reserved: 0 },
        };
      } else {
        if (!data.pools.gemini) {
          data.pools.gemini = { baseCap: 12, scaledCap: 12, effectivePercent: 100, inFlight: 0, reserved: 0 };
        }
        if (!data.pools.claude_gpt) {
          data.pools.claude_gpt = { baseCap: 4, scaledCap: 4, effectivePercent: 100, inFlight: 0, reserved: 0 };
        }
      }
      if (!data.leases || typeof data.leases !== 'object' || Array.isArray(data.leases)) {
        data.leases = {};
      }
      if (!data.activeTickets || typeof data.activeTickets !== 'object' || Array.isArray(data.activeTickets)) {
        data.activeTickets = {};
      }
      if (!data.quotaState || typeof data.quotaState !== 'object' || Array.isArray(data.quotaState)) {
        data.quotaState = {
          quotaRefreshFailures: 0,
          lastSuccessfulRefresh: null,
          circuitBreakerTripped: false,
        };
      }
      if (typeof data.status !== 'string') {
        data.status = 'ACTIVE';
      }
      return data;
    }
  }
  return {
    generation: 1,
    status: 'ACTIVE',
    pools: {
      gemini: { baseCap: 12, scaledCap: 12, effectivePercent: 100, inFlight: 0, reserved: 0 },
      claude_gpt: { baseCap: 4, scaledCap: 4, effectivePercent: 100, inFlight: 0, reserved: 0 },
    },
    leases: {},
    activeTickets: {},
    quotaState: {
      quotaRefreshFailures: 0,
      lastSuccessfulRefresh: null,
      circuitBreakerTripped: false,
    },
  };
}

export function writeV2State(v2State) {
  v2State.generation = (v2State.generation || 0) + 1;
  durableWriteJson(getV2StateFile(), v2State);

  // Publish derivative read cache to agb_pools_shared.json while preserving per-process entries
  const cur = readSharedState();
  const perProcess = {};
  for (const [key, val] of Object.entries(cur)) {
    if (String(Number(key)) === key && val && typeof val === 'object') {
      if (val.v2Mirror || val.v2 || val.schemaVersion === 2) {
        continue;
      }
      perProcess[key] = val;
    }
  }

  // Also reflect active v2 leases into per-orchestrator inFlight counts so cross-process PoolSet instances see remote work
  for (const lease of Object.values(v2State.leases || {})) {
    if (lease.state === 'ACTIVE' && Date.now() <= lease.leaseExpiryMs && lease.orchestratorPid && isProcessAlive(lease.orchestratorPid, lease.orchestratorStartTime ?? null)) {
      const pidStr = String(lease.orchestratorPid);
      if (!perProcess[pidStr]) {
        perProcess[pidStr] = { ts: Date.now(), inFlight: { 'gemini-flash': 0, 'gemini-pro': 0, claude: 0, 'gpt-oss': 0 }, v2Mirror: true };
      } else {
        perProcess[pidStr].ts = Date.now();
      }
      perProcess[pidStr].v2Mirror = true;
      const modelPool = lease.modelPool ?? (lease.pool === 'gemini' ? 'gemini-flash' : 'claude');
      if (perProcess[pidStr].inFlight[modelPool] !== undefined) {
        perProcess[pidStr].inFlight[modelPool] = Object.values(v2State.leases || {}).filter(
          (l) => l.state === 'ACTIVE' && Date.now() <= l.leaseExpiryMs && String(l.orchestratorPid) === pidStr && (l.modelPool ?? (l.pool === 'gemini' ? 'gemini-flash' : 'claude')) === modelPool
        ).length;
      }
    }
  }

  const activeCount = Object.values(v2State.leases || {}).filter(
    (l) => l.state === 'ACTIVE' && Date.now() <= l.leaseExpiryMs
  ).length;
  const totalReserved =
    (v2State.pools?.gemini?.reserved || 0) + (v2State.pools?.claude_gpt?.reserved || 0);

  const isDraining = v2State.status === 'DRAINING';
  durableWriteJson(getStateFile(), {
    ...perProcess,
    generation: v2State.generation,
    activeSchemaVersion: isDraining ? (cur.activeSchemaVersion || 1) : 2,
    ...(isDraining ? { status: 'DRAINING', draining: true } : {}),
    v2ActiveLeaseCount: activeCount,
    totalReserved,
  });
}

const AGY_QUOTA_WINDOWS = { '5h': 'fiveHour', weekly: 'weekly' };

function quotaParseFailure(message, kind = 'quota_parse_failure') {
  const err = new Error(message);
  err.kind = kind;
  return err;
}

/**
 * Maps the `agy usage --json` envelope (agy 1.5.22+:
 * `command.data.groups[].buckets[]` with `window`, `remaining_fraction`,
 * `reset_time`) onto the `pools` shape the validators below check. Every
 * structural surprise fails closed; group names/cardinality, percentages and
 * timestamps are still validated by parseQuotaProbeOutput.
 */
function poolsFromAgyEnvelope(data) {
  if (data.status !== 'SUCCESS') throw quotaParseFailure(`Quota probe envelope status is not SUCCESS: ${data.status}`);
  const groups = data.command?.data?.groups;
  if (!Array.isArray(groups)) throw quotaParseFailure('Quota probe envelope missing command.data.groups array');
  return groups.map((group) => {
    const name = group?.name;
    if (!Array.isArray(group?.buckets)) throw quotaParseFailure(`Quota group ${name} has no buckets array`);
    const unknown = group.buckets.filter((b) => !Object.hasOwn(AGY_QUOTA_WINDOWS, b?.window));
    if (unknown.length) {
      // A window booster does not model could be the exhausted one; never report quota OK past it.
      throw quotaParseFailure(`Quota group ${name} has unrecognized bucket window(s): ${JSON.stringify(unknown.map((b) => b?.window ?? null))}`);
    }
    const pool = { name };
    for (const [window, key] of Object.entries(AGY_QUOTA_WINDOWS)) {
      const matches = group.buckets.filter((b) => b?.window === window);
      if (matches.length !== 1) {
        throw quotaParseFailure(`Quota group ${name} must have exactly one '${window}' bucket, found ${matches.length}`);
      }
      const fraction = matches[0].remaining_fraction;
      if (fraction === undefined) {
        throw quotaParseFailure(`Quota info unavailable in ${name}.${window}: remaining_fraction omitted`, 'quota_unavailable');
      }
      if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        throw quotaParseFailure(`Invalid remaining_fraction in ${name}.${window}: ${fraction}`, 'invalid_quota_percentage');
      }
      pool[key] = { remainingPercent: fraction * 100, resetTime: matches[0].reset_time };
    }
    return pool;
  });
}

const GEMINI_QUOTA_GROUP_RE = /^gemini\s+models$/i;
const CLAUDE_QUOTA_GROUP_RE = /^(?:claude(?:\s+and\s+gpt)?|anthropic)\s+models$/i;

/**
 * Parses raw stdout from `agy usage --json`.
 * Fails closed if the probe fails, times out, returns unparseable data, or violates
 * semantic invariants.
 */
export function parseQuotaProbeOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) {
    const err = new Error('Quota probe output is empty or not a string');
    err.kind = 'quota_parse_failure';
    throw err;
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch (e) {
    const err = new Error(`Quota probe stdout is unparseable JSON: ${e.message}`);
    err.kind = 'quota_parse_failure';
    throw err;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const err = new Error('Quota probe output lacks an object envelope');
    err.kind = 'quota_parse_failure';
    throw err;
  }
  const isAgyEnvelope = 'command' in data || 'status' in data;
  const pools = isAgyEnvelope ? poolsFromAgyEnvelope(data) : data.pools;
  if (!Array.isArray(pools)) {
    const err = new Error('Quota probe output missing pools array');
    err.kind = 'quota_parse_failure';
    throw err;
  }

  const parseWindow = (winObj, winName, poolName) => {
    if (!winObj || typeof winObj !== 'object') {
      const err = new Error(`Missing ${winName} window for pool ${poolName}`);
      err.kind = 'quota_parse_failure';
      throw err;
    }
    const rawVal = winObj.remainingPercent;
    if (rawVal === null || rawVal === undefined || typeof rawVal === 'boolean') {
      const err = new Error(`Invalid remainingPercent in ${poolName}.${winName}: ${rawVal}`);
      err.kind = 'invalid_quota_percentage';
      throw err;
    }
    if (typeof rawVal === 'string') {
      if (!/^-?\d+(?:\.\d+)?$/.test(rawVal.trim())) {
        const err = new Error(`Invalid remainingPercent string in ${poolName}.${winName}: ${rawVal}`);
        err.kind = 'invalid_quota_percentage';
        throw err;
      }
    } else if (typeof rawVal !== 'number') {
      const err = new Error(`Invalid remainingPercent type in ${poolName}.${winName}: ${typeof rawVal}`);
      err.kind = 'invalid_quota_percentage';
      throw err;
    }
    const val = typeof rawVal === 'number' ? rawVal : Number(rawVal);
    if (Number.isNaN(val) || !Number.isFinite(val) || val < 0.0 || val > 100.0) {
      const err = new Error(`remainingPercent out of range [0, 100] in ${poolName}.${winName}: ${val}`);
      err.kind = 'invalid_quota_percentage';
      throw err;
    }

    const rawResetTime = winObj.resetTime;
    if (typeof rawResetTime !== 'string' || !RFC3339_UTC_RE.test(rawResetTime)) {
      const err = new Error(
        `resetTime in ${poolName}.${winName} does not match strict RFC 3339 UTC pattern: ${rawResetTime}`
      );
      err.kind = 'invalid_quota_timestamp';
      throw err;
    }
    const resetTimeMs = Date.parse(rawResetTime);
    // Upstream agy returns Unix epoch 0 (1970-01-01T00:00:00Z) for a 100%-full
    // quota window that has not been consumed yet in the current period.
    const isUnusedFullEpoch = resetTimeMs === 0 && val >= 99.9999;
    if (!Number.isFinite(resetTimeMs) || (!isUnusedFullEpoch && resetTimeMs < Date.now() - 10000)) {
      const err = new Error(
        `resetTime in ${poolName}.${winName} violates future ordering / clock skew limit: ${rawResetTime}`
      );
      err.kind = 'invalid_quota_timestamp';
      throw err;
    }

    return { remainingPercent: val, resetTime: rawResetTime, resetTimeMs };
  };

  // Free / Plus / Pro-Trial accounts expose only the Gemini Models quota group in `agy usage --json`.
  if (isAgyEnvelope && pools.length === 1 && GEMINI_QUOTA_GROUP_RE.test(String(pools[0]?.name ?? ''))) {
    const geminiRaw = pools[0];
    const gemini5h = parseWindow(geminiRaw.fiveHour, 'fiveHour', geminiRaw.name);
    const geminiWeekly = parseWindow(geminiRaw.weekly, 'weekly', geminiRaw.name);
    const res = {
      gemini: {
        fiveHourRemainingPercent: gemini5h.remainingPercent,
        fiveHourResetTime: gemini5h.resetTime,
        weeklyRemainingPercent: geminiWeekly.remainingPercent,
        weeklyResetTime: geminiWeekly.resetTime,
      },
      claude_gpt: {
        fiveHourRemainingPercent: 0,
        fiveHourResetTime: '1970-01-01T00:00:00Z',
        weeklyRemainingPercent: 0,
        weeklyResetTime: '1970-01-01T00:00:00Z',
        unavailable: true,
      },
    };
    res['claude-gpt'] = res.claude_gpt;
    return res;
  }

  if (pools.length !== 2) {
    const err = new Error(`Expected 2 pools in quota telemetry (or 1 Gemini-only envelope), got ${pools.length}`);
    err.kind = 'ambiguous_quota_pools';
    throw err;
  }

  const geminiMatches = pools.filter((p) => GEMINI_QUOTA_GROUP_RE.test(String(p?.name ?? '')));
  const claudeMatches = pools.filter((p) => CLAUDE_QUOTA_GROUP_RE.test(String(p?.name ?? '')));
  if (geminiMatches.length !== 1 || claudeMatches.length !== 1) {
    const foundNames = pools.map((p) => p?.name);
    const err = new Error(
      `Quota pools must contain exactly one Gemini group and one Claude/3P group, found: ${JSON.stringify(
        foundNames
      )}`
    );
    err.kind = 'ambiguous_quota_pools';
    throw err;
  }

  const geminiRaw = geminiMatches[0];
  const claudeGptRaw = claudeMatches[0];

  const gemini5h = parseWindow(geminiRaw.fiveHour, 'fiveHour', geminiRaw.name);
  const geminiWeekly = parseWindow(geminiRaw.weekly, 'weekly', geminiRaw.name);
  const claude5h = parseWindow(claudeGptRaw.fiveHour, 'fiveHour', claudeGptRaw.name);
  const claudeWeekly = parseWindow(claudeGptRaw.weekly, 'weekly', claudeGptRaw.name);

  const res = {
    gemini: {
      fiveHourRemainingPercent: gemini5h.remainingPercent,
      fiveHourResetTime: gemini5h.resetTime,
      weeklyRemainingPercent: geminiWeekly.remainingPercent,
      weeklyResetTime: geminiWeekly.resetTime,
    },
    claude_gpt: {
      fiveHourRemainingPercent: claude5h.remainingPercent,
      fiveHourResetTime: claude5h.resetTime,
      weeklyRemainingPercent: claudeWeekly.remainingPercent,
      weeklyResetTime: claudeWeekly.resetTime,
    },
  };
  res['claude-gpt'] = res.claude_gpt;
  return res;
}

export function computeEffectivePercent(fiveHourPercent, weeklyPercent) {
  return Math.min(fiveHourPercent, weeklyPercent);
}

export function canonicalPoolOf(pool) {
  if (pool === 'claude' || pool === 'gpt-oss' || pool === 'claude-gpt' || pool === 'claude_gpt') {
    return 'claude_gpt';
  }
  return 'gemini';
}

export function computeScaledCap(pool, effectivePercent) {
  const canonical = canonicalPoolOf(pool);
  const base = BASE_CAPS[canonical] ?? 12;
  if (effectivePercent >= 50) return base;
  if (effectivePercent >= 25) return Math.floor(base * 0.5);
  if (effectivePercent >= 10) return 1;
  return 0;
}

export function computeQuotaResumption(fiveHourPercent, fiveHourResetTime, weeklyPercent, weeklyResetTime) {
  if (fiveHourPercent >= 10 && weeklyPercent >= 10) return null;
  const BUFFER_MS = 30_000;
  let depletionCause;
  let resumesAtMs;

  if (fiveHourPercent < 10 && weeklyPercent >= 10) {
    depletionCause = 'five_hour_depletion';
    resumesAtMs = Date.parse(fiveHourResetTime) + BUFFER_MS;
  } else if (weeklyPercent < 10 && fiveHourPercent >= 10) {
    depletionCause = 'weekly_depletion';
    resumesAtMs = Date.parse(weeklyResetTime) + BUFFER_MS;
  } else {
    depletionCause = 'dual_depletion';
    resumesAtMs = Math.max(Date.parse(fiveHourResetTime), Date.parse(weeklyResetTime)) + BUFFER_MS;
  }

  return {
    paused: true,
    depletionCause,
    resumesAt: new Date(resumesAtMs).toISOString(),
    resumesAtMs,
  };
}

function getLeaseHeartbeatPath(repo, leaseId) {
  return join(repo, '.adlc', 'leases', `${leaseId}.heartbeat`);
}

export function safeWriteHeartbeatFile(filePath, data) {
  const content = JSON.stringify(data);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = openSync(filePath, flags, 0o600);
  } catch (err) {
    if (err.code === 'ELOOP' || (err.message && err.message.includes('symlink'))) {
      throw new Error(`refusing to write lease heartbeat through symlinked path: ${filePath}`);
    }
    throw err;
  }
  try {
    const fdStat = fstatSync(fd);
    const linkStat = lstatSync(filePath);
    if (linkStat.isSymbolicLink() || fdStat.ino !== linkStat.ino || fdStat.dev !== linkStat.dev) {
      throw new Error(`refusing to write lease heartbeat through symlinked path: ${filePath}`);
    }
    const buf = Buffer.from(content, 'utf8');
    writeSync(fd, buf, 0, buf.length, 0);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function writeLeaseHeartbeat(repo, leaseId, ownerToken, timestamp) {
  const adlcDir = join(repo, '.adlc');
  if (existsSync(adlcDir) && lstatSync(adlcDir).isSymbolicLink()) {
    throw new Error(`refusing to write lease heartbeat through symlinked .adlc: ${adlcDir}`);
  }
  const leasesDir = join(adlcDir, 'leases');
  if (existsSync(leasesDir) && lstatSync(leasesDir).isSymbolicLink()) {
    throw new Error(`refusing to write lease heartbeat through symlinked leases directory: ${leasesDir}`);
  }
  let realRepo;
  try {
    realRepo = realpathSync(repo);
  } catch {
    realRepo = resolve(repo);
  }
  if (existsSync(leasesDir)) {
    const realLeases = realpathSync(leasesDir);
    const isWin = process.platform === 'win32';
    const sep = isWin ? '\\' : '/';
    if (!realLeases.startsWith(realRepo + sep) && realLeases !== realRepo) {
      throw new Error(`refusing to write lease heartbeat outside repository: ${realLeases}`);
    }
  }

  const primaryPath = getLeaseHeartbeatPath(repo, leaseId);
  try {
    mkdirSync(dirname(primaryPath), { recursive: true, mode: 0o700 });
    if (lstatSync(adlcDir).isSymbolicLink() || lstatSync(leasesDir).isSymbolicLink()) {
      throw new Error(`refusing to write lease heartbeat through symlinked directory`);
    }
    const realLeases = realpathSync(leasesDir);
    const isWin = process.platform === 'win32';
    const sep = isWin ? '\\' : '/';
    if (!realLeases.startsWith(realRepo + sep) && realLeases !== realRepo) {
      throw new Error(`refusing to write lease heartbeat outside repository: ${realLeases}`);
    }
    safeWriteHeartbeatFile(primaryPath, { ownerToken, timestamp });
    return primaryPath;
  } catch (err) {
    if (err.message && err.message.startsWith('refusing to write lease heartbeat')) {
      throw err;
    }
    if (err.code === 'EACCES' || err.code === 'EPERM' || err.code === 'EROFS' || err.code === 'ENOENT') {
      const fallbackDir = join(tmpdir(), 'agb_fallback_leases');
      try {
        mkdirSync(fallbackDir, { recursive: true, mode: 0o700 });
        const fallbackPath = join(fallbackDir, `${leaseId}.heartbeat`);
        safeWriteHeartbeatFile(fallbackPath, { ownerToken, timestamp });
        return fallbackPath;
      } catch {}
    }
    throw err;
  }
}

function unlinkLeaseHeartbeat(repo, leaseId) {
  try {
    const adlcDir = join(repo, '.adlc');
    if (!existsSync(adlcDir) || lstatSync(adlcDir).isSymbolicLink()) {
      // refuse to follow symlink
    } else {
      const leasesDir = join(adlcDir, 'leases');
      if (existsSync(leasesDir) && !lstatSync(leasesDir).isSymbolicLink()) {
        const hb = getLeaseHeartbeatPath(repo, leaseId);
        if (existsSync(hb) || lstatSync(hb).isSymbolicLink()) unlinkSync(hb);
      }
    }
  } catch {}
  try {
    const fallback = join(tmpdir(), 'agb_fallback_leases', `${leaseId}.heartbeat`);
    if (existsSync(fallback) || lstatSync(fallback).isSymbolicLink()) unlinkSync(fallback);
  } catch {}
}

export async function acquireLease(
  repo,
  { pool, ticketId, workerPid = null, workerStartTime = null }
) {
  const canonicalPool = canonicalPoolOf(pool);
  const leaseId = randomUUID();
  const ownerToken = randomUUID();
  const startTime = workerStartTime ?? (workerPid ? getProcessStartTime(workerPid) : null);
  if (workerPid && !startTime) {
    throw new Error(`Cannot acquire lease: cannot verify worker process start time for PID ${workerPid}`);
  }
  const now = Date.now();

  return await withLock(getLockFile(), () => {
    const v2 = readV2State();
    if (v2.status === 'DRAINING') {
      throw new Error(`Cannot acquire lease: pool is DRAINING`);
    }
    if (v2.quotaState?.circuitBreakerTripped) {
      throw new Error(`Cannot acquire lease: quota circuit breaker is tripped`);
    }
    if (!v2.pools) v2.pools = {};
    if (!v2.leases) v2.leases = {};

    let poolState = v2.pools[canonicalPool] ?? {
      baseCap: BASE_CAPS[canonicalPool],
      scaledCap: BASE_CAPS[canonicalPool],
      inFlight: 0,
      reserved: 0,
    };
    if ((poolState.inFlight + poolState.reserved) >= poolState.scaledCap) {
      let reclaimed = 0;
      for (const [id, l] of Object.entries(v2.leases || {})) {
        if (l.state !== 'ACTIVE') continue;
        const expired = (now > l.leaseExpiryMs) || ((now - (l.heartbeatMs || 0)) >= LEASE_TTL_MS);
        const dead = l.orchestratorPid && !isProcessAlive(l.orchestratorPid, l.orchestratorStartTime ?? null);
        if (expired || dead) {
          if (l.workerPid && l.workerStartTime && isProcessAlive(l.workerPid, l.workerStartTime)) {
            terminateWorkerTree(l.workerPid, l.workerStartTime);
          }
          l.state = 'RECLAIMED';
          const pState = v2.pools[canonicalPoolOf(l.pool)] || v2.pools[l.pool];
          if (pState && pState.inFlight > 0) {
            pState.inFlight -= 1;
          }
          unlinkLeaseHeartbeat(l.repo || repo, id);
          reclaimed++;
        }
      }
      poolState = v2.pools[canonicalPool] ?? poolState;
      if ((poolState.inFlight + poolState.reserved) >= poolState.scaledCap) {
        const err = new Error(`Capacity exhausted for pool ${canonicalPool}`);
        err.kind = 'capacity_exhausted';
        throw err;
      }
    }

    writeLeaseHeartbeat(repo, leaseId, ownerToken, now);

    const lease = {
      leaseId,
      ownerToken,
      repo,
      orchestratorPid: process.pid,
      orchestratorStartTime: getProcessStartTime(process.pid),
      workerPid,
      workerStartTime: startTime,
      ticketId,
      pool: canonicalPool,
      modelPool: pool,
      createdAtMs: now,
      heartbeatMs: now,
      leaseExpiryMs: now + LEASE_TTL_MS,
      state: 'ACTIVE',
    };

    v2.leases[leaseId] = lease;
    poolState.inFlight = (poolState.inFlight || 0) + 1;
    v2.pools[canonicalPool] = poolState;
    writeV2State(v2);

    return { leaseId, ownerToken, lease };
  });
}

export async function renewLease(repo, leaseId, ownerToken) {
  return await withLock(getLockFile(), () => {
    const v2 = readV2State({ allowLegacy: true });
    if (v2.status === 'DRAINING') {
      return false;
    }
    const lease = v2.leases?.[leaseId];
    if (!lease || lease.ownerToken !== ownerToken || lease.state !== 'ACTIVE') {
      return false;
    }
    const now = Date.now();
    if (now > lease.leaseExpiryMs || (now - lease.heartbeatMs) >= LEASE_TTL_MS) {
      return false;
    }
    const targetRepo = lease.repo || repo;
    writeLeaseHeartbeat(targetRepo, leaseId, ownerToken, now);

    lease.heartbeatMs = now;
    lease.leaseExpiryMs = now + LEASE_TTL_MS;
    writeV2State(v2);
    return true;
  });
}

export async function releaseLease(repo, leaseId, ownerToken) {
  return await withLock(getLockFile(), () => {
    const v2 = readV2State({ allowLegacy: true });
    const lease = v2.leases[leaseId];
    if (!lease || lease.ownerToken !== ownerToken) {
      return false;
    }
    if (lease.state === 'TERMINATED' || lease.state === 'RECLAIMED') {
      return false; // Idempotent release prevents double-refund
    }

    lease.state = 'TERMINATED';
    const poolState = v2.pools[lease.pool];
    if (poolState && poolState.inFlight > 0) {
      poolState.inFlight -= 1;
    }

    const targetRepo = lease.repo || repo;
    unlinkLeaseHeartbeat(targetRepo, leaseId);

    writeV2State(v2);
    return true;
  });
}

export function isLeaseActive(repo, leaseId, ownerToken) {
  if (!leaseId || !ownerToken) return false;
  try {
    const v2 = readV2State({ allowLegacy: true });
    if (v2.status === 'DRAINING') return false;
    const lease = v2.leases?.[leaseId];
    if (!lease || lease.ownerToken !== ownerToken || lease.state !== 'ACTIVE') {
      return false;
    }
    const now = Date.now();
    if (now > lease.leaseExpiryMs || (now - lease.heartbeatMs) >= LEASE_TTL_MS) {
      return false;
    }
    if (lease.orchestratorPid && !isProcessAlive(lease.orchestratorPid, lease.orchestratorStartTime ?? null)) {
      return false;
    }
    const leaseRepo = lease.repo || repo;
    const hbPath = getLeaseHeartbeatPath(leaseRepo, leaseId);
    const fallbackHbPath = join(tmpdir(), 'agb_fallback_leases', `${leaseId}.heartbeat`);
    const activePath = existsSync(hbPath) ? hbPath : (existsSync(fallbackHbPath) ? fallbackHbPath : null);
    if (!activePath) {
      return false;
    }
    try {
      const hb = JSON.parse(readFileSync(activePath, 'utf8'));
      if (hb.ownerToken !== lease.ownerToken) {
        return false;
      }
    } catch {
      return false;
    }
    if (lease.workerPid) {
      const curStart = getProcessStartTime(lease.workerPid);
      if (!lease.workerStartTime || !curStart || curStart !== lease.workerStartTime) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function registerLeaseWorkerPid(repo, leaseId, ownerToken, workerPid) {
  if (!leaseId || !ownerToken || !workerPid) return false;
  const startTime = getProcessStartTime(workerPid);
  if (!startTime) return false;
  return await withLock(getLockFile(), () => {
    const v2 = readV2State({ allowLegacy: true });
    if (v2.status === 'DRAINING') return false;
    const lease = v2.leases?.[leaseId];
    if (lease && lease.ownerToken === ownerToken && lease.state === 'ACTIVE') {
      lease.workerPid = workerPid;
      lease.workerStartTime = startTime;
      writeV2State(v2);
      return true;
    }
    return false;
  });
}

export async function reconcileLeases(repo) {
  return await withLock(getLockFile(), () => {
    const v2 = readV2State({ allowLegacy: true });
    const now = Date.now();
    let reconciledCount = 0;

    for (const [id, lease] of Object.entries(v2.leases || {})) {
      if (lease.state !== 'ACTIVE') continue;

      let isStillActive = true;
      if (now > lease.leaseExpiryMs || (now - lease.heartbeatMs) >= LEASE_TTL_MS) {
        isStillActive = false;
      }
      if (isStillActive && !isProcessAlive(lease.orchestratorPid, lease.orchestratorStartTime ?? null)) {
        isStillActive = false;
      }

      const leaseRepo = lease.repo || repo;
      const hbPath = getLeaseHeartbeatPath(leaseRepo, id);
      const fallbackHbPath = join(tmpdir(), 'agb_fallback_leases', `${id}.heartbeat`);
      if (isStillActive) {
        try {
          const activePath = existsSync(hbPath) ? hbPath : (existsSync(fallbackHbPath) ? fallbackHbPath : null);
          if (!activePath) {
            isStillActive = false;
          } else {
            const hb = JSON.parse(readFileSync(activePath, 'utf8'));
            if (hb.ownerToken !== lease.ownerToken) {
              isStillActive = false;
            }
          }
        } catch {
          isStillActive = false;
        }
      }

      if (isStillActive && lease.workerPid) {
        const curStart = getProcessStartTime(lease.workerPid);
        if (!lease.workerStartTime || !curStart || curStart !== lease.workerStartTime) {
          isStillActive = false; // PID reuse detected or start time unverified
        }
      }

      if (!isStillActive) {
        if (lease.workerPid && lease.workerStartTime && isProcessAlive(lease.workerPid, lease.workerStartTime)) {
          terminateWorkerTree(lease.workerPid, lease.workerStartTime);
        }
        lease.state = 'RECLAIMED';
        const poolState = v2.pools[canonicalPoolOf(lease.pool)] || v2.pools[lease.pool];
        if (poolState && poolState.inFlight > 0) {
          poolState.inFlight -= 1;
        }
        unlinkLeaseHeartbeat(leaseRepo, id);
        reconciledCount++;
      }
    }

    if (reconciledCount > 0) {
      writeV2State(v2);
    }
    return reconciledCount;
  });
}

export async function drainPools(repo, { gracePeriodMs = 1000 } = {}) {
  // Step 1: Transition status to DRAINING under lock
  const legacyTargets = new Map(); // pid -> startTime
  await withLock(getLockFile(), () => {
    const v2 = readV2State({ allowLegacy: true });
    v2.status = 'DRAINING';

    // Scan shared state for active legacy processes
    const shared = readSharedState();
    const curPids = {};
    for (const [key, val] of Object.entries(shared || {})) {
      if (/^\d+$/.test(key) && val && typeof val === 'object') {
        if (!val.v2Mirror && !val.v2 && val.schemaVersion !== 2) {
          const pid = Number(key);
          if (pid !== process.pid && val.startTime && isProcessAlive(pid, val.startTime)) {
            legacyTargets.set(pid, val.startTime);
            curPids[key] = val;
          }
        }
      }
    }

    writeV2State(v2);

    // Retain legacy state and draining marker until legacy workers are confirmed stopped
    durableWriteJson(getStateFile(), {
      ...curPids,
      generation: v2.generation,
      activeSchemaVersion: 1,
      status: 'DRAINING',
      draining: true,
      v2ActiveLeaseCount: 0,
      inFlight: shared?.inFlight || { gemini: 0, claude_gpt: 0 },
    });
  });

  const deadline = Date.now() + gracePeriodMs;
  const allTargetsSignaled = new Map(); // pid -> startTime
  const legacySignaled = new Set();

  // Step 2: Loop until all active leases (with or without workerPid) are settled or grace period expires
  while (Date.now() < deadline) {
    let pendingUnsettledCount = 0;
    const newTargets = [];

    for (const [pid, startTime] of legacyTargets.entries()) {
      if (!legacySignaled.has(pid)) {
        legacySignaled.add(pid);
        allTargetsSignaled.set(pid, startTime);
        newTargets.push({ pid, startTime });
      }
    }

    await withLock(getLockFile(), () => {
      const v2 = readV2State({ allowLegacy: true });
      for (const lease of Object.values(v2.leases || {})) {
        if (lease.state === 'ACTIVE') {
          if (lease.workerPid) {
            const curStart = getProcessStartTime(lease.workerPid);
            if (!lease.workerStartTime || !curStart || curStart !== lease.workerStartTime) {
              lease.state = allTargetsSignaled.has(lease.workerPid) ? 'TERMINATED' : 'RECLAIMED';
            } else if (!allTargetsSignaled.has(lease.workerPid)) {
              allTargetsSignaled.set(lease.workerPid, lease.workerStartTime);
              newTargets.push({ pid: lease.workerPid, startTime: lease.workerStartTime });
            }
          } else {
            // Lease is active but workerPid not yet registered.
            // Check if orchestrator process is still alive. If so, signal it and wait during grace period.
            if (lease.orchestratorPid && isProcessAlive(lease.orchestratorPid, lease.orchestratorStartTime)) {
              if (lease.orchestratorPid !== process.pid) {
                const orchStart = lease.orchestratorStartTime ?? getProcessStartTime(lease.orchestratorPid);
                if (!allTargetsSignaled.has(lease.orchestratorPid)) {
                  allTargetsSignaled.set(lease.orchestratorPid, orchStart);
                  newTargets.push({ pid: lease.orchestratorPid, startTime: orchStart });
                }
              }
              pendingUnsettledCount++;
            } else {
              lease.state = allTargetsSignaled.has(lease.orchestratorPid) ? 'TERMINATED' : 'RECLAIMED';
            }
          }
        }
      }
      writeV2State(v2);
    });

    for (const t of newTargets) {
      if (isProcessAlive(t.pid, t.startTime)) {
        try {
          try { process.kill(-t.pid, 'SIGTERM'); } catch { process.kill(t.pid, 'SIGTERM'); }
        } catch {}
      }
    }

    const alive = [...allTargetsSignaled.entries()].some(([pid, startTime]) => isProcessAlive(pid, startTime));
    if (pendingUnsettledCount === 0 && !alive) {
      break;
    }
    await new Promise((r) => setTimeout(r, 25));
  }

  // Step 3: Final pass under lock - escalate to SIGKILL, mark all remaining active leases TERMINATED, reset counters, and set status to ACTIVE
  return await withLock(getLockFile(), () => {
    const v2 = readV2State({ allowLegacy: true });
    for (const [pid, startTime] of allTargetsSignaled.entries()) {
      if (isProcessAlive(pid, startTime)) {
        const curStart = getProcessStartTime(pid);
        if (curStart === startTime) {
          try {
            try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
          } catch {}
        }
      }
    }

    for (const lease of Object.values(v2.leases || {})) {
      if (lease.state === 'ACTIVE' || allTargetsSignaled.has(lease.workerPid) || allTargetsSignaled.has(lease.orchestratorPid)) {
        lease.state = 'TERMINATED';
        if (lease.orchestratorPid && lease.orchestratorPid !== process.pid) {
          const orchStart = lease.orchestratorStartTime ?? getProcessStartTime(lease.orchestratorPid);
          if (isProcessAlive(lease.orchestratorPid, orchStart)) {
            try {
              try { process.kill(-lease.orchestratorPid, 'SIGKILL'); } catch { process.kill(lease.orchestratorPid, 'SIGKILL'); }
            } catch {}
          }
        }
      }
    }

    // Clean all heartbeat files in .adlc/leases/ and fallback directory
    const leasesDir = join(repo, '.adlc', 'leases');
    try {
      rmSync(leasesDir, { recursive: true, force: true });
    } catch {}

    for (const [id, lease] of Object.entries(v2.leases || {})) {
      unlinkLeaseHeartbeat(lease.repo || repo, id);
    }
    const fallbackDir = join(tmpdir(), 'agb_fallback_leases');
    try {
      rmSync(fallbackDir, { recursive: true, force: true });
    } catch {}

    // Reset pool in-flight counters
    for (const p of Object.values(v2.pools || {})) {
      p.inFlight = 0;
    }
    v2.status = 'ACTIVE';

    writeV2State(v2);

    // Write clean downgrade tombstone to agb_pools_shared.json
    durableWriteJson(getStateFile(), {
      generation: v2.generation,
      activeSchemaVersion: 1,
      v2ActiveLeaseCount: 0,
      inFlight: { gemini: 0, claude_gpt: 0 },
    });

    return { ok: true, drainedLeases: Object.keys(v2.leases).length };
  });
}


// A real probe against agy 1.3.1 took ~5 s; 10 s left too little headroom.
const QUOTA_PROBE_TIMEOUT_MS = 30000;

function defaultAgyBin() {
  try {
    return process.env.AGB_AGY_BIN || resolveAgyBinary() || "agy";
  } catch {
    return process.env.AGB_AGY_BIN || "agy";
  }
}

function resolveEffectiveAgyBin(explicitBin, effectiveEnv, userHome, isBundled) {
  if (explicitBin) return explicitBin;
  const envBin = isBundled ? process.env.AGB_AGY_BIN : (effectiveEnv.AGB_AGY_BIN || process.env.AGB_AGY_BIN);
  if (envBin) return envBin;
  try {
    return resolveAgyBinary(userHome) || "agy";
  } catch {
    return "agy";
  }
}

export async function probeQuota(agyBin = defaultAgyBin(), { timeoutMs = QUOTA_PROBE_TIMEOUT_MS, env = process.env } = {}) {
  const explicitBin = arguments.length > 0 && arguments[0] !== undefined ? agyBin : null;
  let cleanup = null;
  try {
    const isBundled = typeof __AGB_BUNDLED__ !== 'undefined' && Boolean(__AGB_BUNDLED__);
    const effectiveEnv = env ? { ...process.env, ...env } : process.env;
    const userHome = resolveUserHome({ env: effectiveEnv, bundled: isBundled });
    const resolvedAgyBin = resolveEffectiveAgyBin(explicitBin, effectiveEnv, userHome, isBundled);
    const staged = stageReadonlyGeminiHome(userHome, { allowCodegraph: false });
    cleanup = staged.cleanup;
    const probeEnv = { ...effectiveEnv };
    for (const k of Object.keys(probeEnv)) {
      if (/^(?:home|userprofile|xdg_config_home|agb_user_home|agb_worker_mode|agb_worker_ticket|agb_worker_build_cmd)$/i.test(k)) {
        delete probeEnv[k];
      }
    }
    probeEnv.HOME = staged.agbHome;
    probeEnv.XDG_CONFIG_HOME = join(staged.agbHome, '.config');
    probeEnv.AGB_USER_HOME = userHome;
    probeEnv.AGB_WORKER_MODE = 'readonly';
    if (process.platform === 'win32') {
      probeEnv.USERPROFILE = staged.agbHome;
    }
    // agy 1.5.22+ `agy usage --output-format json` checks quota directly without
    // starting a print-mode session and emits the structured usage envelope.
    const { stdout } = await execFileP(resolvedAgyBin, ['usage', '--output-format', 'json'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: probeEnv,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseQuotaProbeOutput(stdout);
  } catch (err) {
    const upgradeHint = err?.code === 2 ? ' (requires agy >= 1.5.22; run `agy update`)' : '';
    const e = new Error(`Quota probe failed${upgradeHint}: ${err.message}`);
    e.kind = 'quota_probe_failure';
    throw e;
  } finally {
    cleanup?.();
  }
}

export class PoolSet {
  constructor(caps = DEFAULT_CAPS, { repo = process.cwd() } = {}) {
    this.repo = repo;
    this.configuredCaps = { ...DEFAULT_CAPS, ...caps };
    this.caps = { ...this.configuredCaps };
    this.inFlight = Object.fromEntries(Object.keys(MODELS).map((p) => [p, 0]));
    this.requests = Object.fromEntries(Object.keys(MODELS).map((p) => [p, 0]));
    this.reserved = Object.fromEntries(Object.keys(MODELS).map((p) => [p, 0]));
    this.waiters = Object.fromEntries(Object.keys(MODELS).map((p) => [p, []]));
    this.quota = null;
    this.quotaRefreshFailures = 0;
    this.circuitBreakerTripped = false;
    this.#remotePollTimer = null;
  }

  #remotePollTimer = null;

  abortAllWaiters(err = new Error('Quota circuit breaker is tripped; dispatch suspended')) {
    err.kind ??= 'circuit_breaker_tripped';
    for (const pool of Object.keys(this.waiters)) {
      while (this.waiters[pool].length > 0) {
        const waiter = this.waiters[pool].shift();
        if (typeof waiter === 'function') {
          waiter();
        } else if (waiter && typeof waiter.reject === 'function') {
          waiter.reject(err);
        }
      }
    }
    this.#maybeStopRemotePoll();
  }

  drainRemoteWaiters() {
    if (this.isCircuitBreakerTripped()) {
      const err = new Error('Quota circuit breaker is tripped; dispatch suspended');
      err.kind = 'circuit_breaker_tripped';
      this.abortAllWaiters(err);
      return;
    }
    for (const pool of Object.keys(this.waiters)) {
      const upstream = pool.startsWith('gemini') ? 'gemini' : 'claude_gpt';
      while (
        this.waiters[pool].length > 0 &&
        this.totalInFlight(pool) < this.caps[pool] &&
        this.familyInFlight(upstream) < this.familyCap(upstream)
      ) {
        const next = this.waiters[pool].shift();
        this.inFlight[pool] = (this.inFlight[pool] || 0) + 1;
        if (typeof next === 'function') next();
        else next.resolve();
        this.syncSharedState();
      }
    }
  }

  #ensureRemotePoll() {
    if (!this.#remotePollTimer) {
      this.#remotePollTimer = setInterval(() => {
        this.drainRemoteWaiters();
        this.#maybeStopRemotePoll();
      }, 100);
      this.#remotePollTimer.unref?.();
    }
  }

  #maybeStopRemotePoll() {
    const hasWaiters = Object.values(this.waiters).some((w) => w.length > 0);
    if (!hasWaiters && this.#remotePollTimer) {
      clearInterval(this.#remotePollTimer);
      this.#remotePollTimer = null;
    }
  }

  async refreshQuota(agyBin = defaultAgyBin(), { allowStatusCache = false, env = process.env } = {}) {
    const explicitBin = arguments.length > 0 && arguments[0] !== undefined ? agyBin : null;
    const isBundled = typeof __AGB_BUNDLED__ !== 'undefined' && Boolean(__AGB_BUNDLED__);
    const effectiveEnv = env ? { ...process.env, ...env } : process.env;
    const ignoreStatusCache =
      (isBundled ? process.env.AGB_IGNORE_STATUS_QUOTA_CACHE : effectiveEnv.AGB_IGNORE_STATUS_QUOTA_CACHE) === '1';
    const hasCallerEnvBin =
      !explicitBin && !isBundled && Boolean(env && env !== process.env && env.AGB_AGY_BIN);
    if (allowStatusCache === true && !ignoreStatusCache && !hasCallerEnvBin) {
      let bypassCache = this.circuitBreakerTripped || this.quotaRefreshFailures > 0;
      if (!bypassCache) {
        try {
          const v2 = readV2State();
          if (
            v2?.quotaState?.circuitBreakerTripped === true ||
            (v2?.quotaState?.quotaRefreshFailures ?? 0) > 0
          ) {
            bypassCache = true;
          }
        } catch {
          bypassCache = true;
        }
      }
      if (!bypassCache) {
        const cached = readFreshStatusLineQuotaCache();
        if (cached && cached.quota) {
          this.#applyQuotaInMemory(cached.quota);
          return { ok: true, quota: this.quota, fromStatusCache: true };
        }
      }
    }
    try {
      const data = explicitBin
        ? await probeQuota(explicitBin, { env: effectiveEnv })
        : await probeQuota(undefined, { env: effectiveEnv });
      this.updateFromQuota(data);
      return { ok: true, quota: this.quota };
    } catch (err) {
      this.recordQuotaFailure();
      return { ok: false, error: err.message, tripped: this.circuitBreakerTripped };
    }
  }

  #applyQuotaInMemory(quotaData) {
    const geminiEff = computeEffectivePercent(
      quotaData.gemini.fiveHourRemainingPercent,
      quotaData.gemini.weeklyRemainingPercent
    );
    const claudeEff = computeEffectivePercent(
      quotaData.claude_gpt.fiveHourRemainingPercent,
      quotaData.claude_gpt.weeklyRemainingPercent
    );

    const geminiScaled = computeScaledCap('gemini', geminiEff);
    const claudeScaled = computeScaledCap('claude_gpt', claudeEff);

    // Update pool caps from configured caps so recovering quota restores capacity
    this.caps['gemini-flash'] = Math.min(this.configuredCaps['gemini-flash'] ?? 8, geminiScaled);
    this.caps['gemini-pro'] = Math.min(this.configuredCaps['gemini-pro'] ?? 4, geminiScaled);
    this.caps['claude'] = Math.min(this.configuredCaps['claude'] ?? 4, claudeScaled);
    this.caps['gpt-oss'] = Math.min(this.configuredCaps['gpt-oss'] ?? 2, claudeScaled);

    // If pool cap dropped to 0, abort queued waiters rather than hanging forever
    for (const p of Object.keys(this.caps)) {
      if (this.caps[p] <= 0 && this.waiters[p].length > 0) {
        const err = new Error(`Pool ${p} capacity depleted; queued requests aborted`);
        err.kind = 'quota_depleted';
        while (this.waiters[p].length > 0) {
          const waiter = this.waiters[p].shift();
          if (typeof waiter === 'function') {
            waiter();
          } else {
            waiter.reject(err);
          }
        }
      }
    }
    this.#maybeStopRemotePoll();

    const geminiPause = computeQuotaResumption(
      quotaData.gemini.fiveHourRemainingPercent,
      quotaData.gemini.fiveHourResetTime,
      quotaData.gemini.weeklyRemainingPercent,
      quotaData.gemini.weeklyResetTime
    );
    const claudePause = computeQuotaResumption(
      quotaData.claude_gpt.fiveHourRemainingPercent,
      quotaData.claude_gpt.fiveHourResetTime,
      quotaData.claude_gpt.weeklyRemainingPercent,
      quotaData.claude_gpt.weeklyResetTime
    );

    this.quota = {
      gemini: { ...quotaData.gemini, effectivePercent: geminiEff, scaledCap: geminiScaled },
      claude_gpt: { ...quotaData.claude_gpt, effectivePercent: claudeEff, scaledCap: claudeScaled },
      paused: Boolean(geminiPause || claudePause),
      depletionCause: geminiPause?.depletionCause ?? claudePause?.depletionCause ?? null,
      resumesAt: geminiPause?.resumesAt ?? claudePause?.resumesAt ?? null,
    };

    return { geminiEff, claudeEff, geminiScaled, claudeScaled };
  }

  updateFromQuota(quotaData) {
    if (!quotaData || !quotaData.gemini || !quotaData.claude_gpt) return;
    const { geminiEff, claudeEff, geminiScaled, claudeScaled } = this.#applyQuotaInMemory(quotaData);

    // Persist refreshed caps in durable V2 state so other processes coordinate against updated capacity
    try {
      withLockSync(getLockFile(), () => {
        const v2 = readV2State();
        if (v2 && v2.pools) {
          if (v2.pools.gemini) {
            v2.pools.gemini.scaledCap = geminiScaled;
          }
          if (v2.pools.claude_gpt) {
            v2.pools.claude_gpt.scaledCap = claudeScaled;
          }
          v2.quotaState = {
            gemini: { scaledCap: geminiScaled, effectivePercent: geminiEff },
            claude_gpt: { scaledCap: claudeScaled, effectivePercent: claudeEff },
            circuitBreakerTripped: false,
            quotaRefreshFailures: 0,
            updatedAt: Date.now(),
          };
          writeV2State(v2);
        }
      });
    } catch {}

    this.recordQuotaSuccess();
  }

  recordQuotaFailure() {
    this.quotaRefreshFailures += 1;
    this.circuitBreakerTripped = true;
    try {
      withLockSync(getLockFile(), () => {
        const v2 = readV2State();
        if (v2) {
          v2.quotaState ??= {};
          const currentFailures = Math.max(
            (v2.quotaState.quotaRefreshFailures ?? 0) + 1,
            this.quotaRefreshFailures
          );
          v2.quotaState.quotaRefreshFailures = currentFailures;
          v2.quotaState.circuitBreakerTripped = true;
          v2.quotaState.updatedAt = Date.now();
          writeV2State(v2);
        }
      });
    } catch {}
    console.error('CRITICAL: Quota probe failed; fleet dispatch suspended');
    const err = new Error('Quota circuit breaker is tripped; dispatch suspended');
    err.kind = 'circuit_breaker_tripped';
    this.abortAllWaiters(err);
  }

  recordQuotaSuccess() {
    this.quotaRefreshFailures = 0;
    this.circuitBreakerTripped = false;
    try {
      withLockSync(getLockFile(), () => {
        const v2 = readV2State();
        if (v2?.quotaState) {
          v2.quotaState.circuitBreakerTripped = false;
          v2.quotaState.quotaRefreshFailures = 0;
          v2.quotaState.updatedAt = Date.now();
          writeV2State(v2);
        }
      });
    } catch {}
  }

  isCircuitBreakerTripped() {
    if (this.circuitBreakerTripped) return true;
    try {
      const v2 = readV2State();
      if (v2?.quotaState?.circuitBreakerTripped) {
        this.circuitBreakerTripped = true;
        const err = new Error('Quota circuit breaker is tripped; dispatch suspended');
        err.kind = 'circuit_breaker_tripped';
        this.abortAllWaiters(err);
        return true;
      }
    } catch {}
    return false;
  }

  syncSharedState() {
    writeSharedState({ ts: Date.now(), inFlight: this.inFlight, requests: this.requests, v2Mirror: true });
  }

  totalInFlight(pool) {
    let total = this.inFlight[pool] || 0;
    const shared = readSharedState();
    let remoteTotal = 0;
    const now = Date.now();
    for (const [pidStr, state] of Object.entries(shared)) {
      if (Number(pidStr) !== process.pid && state && state.inFlight && now - (state.ts || 0) < 60000) {
        remoteTotal += Number(state.inFlight[pool]) || 0;
      }
    }
    return total + remoteTotal;
  }

  familyInFlight(upstreamPool) {
    if (upstreamPool === 'gemini') {
      return this.totalInFlight('gemini-flash') + this.totalInFlight('gemini-pro');
    }
    return this.totalInFlight('claude') + this.totalInFlight('gpt-oss');
  }

  familyCap(upstreamPool) {
    if (this.quota && this.quota[upstreamPool] && typeof this.quota[upstreamPool].scaledCap === 'number') {
      return this.quota[upstreamPool].scaledCap;
    }
    return BASE_CAPS[upstreamPool] ?? (upstreamPool === 'gemini' ? 12 : 4);
  }

  isPoolViable(model) {
    return this.caps[poolOf(model)] > 0 && this.familyCap(upstreamPoolOf(model)) > 0;
  }

  hasCapacity(model) {
    if (this.isCircuitBreakerTripped()) return false;
    const pool = poolOf(model);
    const upstream = upstreamPoolOf(model);
    this.syncSharedState();
    if (this.totalInFlight(pool) >= this.caps[pool]) return false;
    if (this.familyInFlight(upstream) >= this.familyCap(upstream)) return false;
    return true;
  }

  /** Acquire a slot for `model`, waiting (FIFO) if its pool is saturated. */
  async acquire(model, options = {}) {
    if (this.isCircuitBreakerTripped()) {
      throw new Error('Quota circuit breaker is tripped; dispatch suspended');
    }
    const pool = poolOf(model);
    const upstream = upstreamPoolOf(model);
    this.syncSharedState();

    if (this.caps[pool] <= 0 || this.familyCap(upstream) <= 0) {
      const pauseMsg = this.quota?.paused && this.quota?.resumesAt
        ? ` until ${this.quota.resumesAt}`
        : '';
      const err = new Error(`Pool ${pool} has zero capacity due to quota depletion; dispatch suspended${pauseMsg}`);
      err.kind = 'quota_depleted';
      err.pool = pool;
      err.resumesAt = this.quota?.resumesAt;
      throw err;
    }

    const repo = options.repo || this.repo || process.cwd();
    const ticketId = options.ticketId || null;
    const workerPid = options.workerPid || null;
    const workerStartTime = options.workerStartTime || null;

    const canAcquireImmediately =
      this.waiters[pool].length === 0 &&
      this.totalInFlight(pool) < this.caps[pool] &&
      this.familyInFlight(upstream) < this.familyCap(upstream);

    if (canAcquireImmediately) {
      this.inFlight[pool] += 1;
      this.requests[pool] += 1;
      this.syncSharedState();
      let lease;
      try {
        lease = await acquireLease(repo, { pool, ticketId, workerPid, workerStartTime });
      } catch (err) {
        this.inFlight[pool] = Math.max(0, this.inFlight[pool] - 1);
        this.syncSharedState();
        if (err.kind !== 'capacity_exhausted' && !/capacity exhausted/i.test(err.message)) {
          throw err;
        }
      }
      if (lease) {
        const leaseInfo = { repo, leaseId: lease.leaseId, ownerToken: lease.ownerToken };
        let heartbeatTimer = null;
        if (leaseInfo?.leaseId && leaseInfo?.ownerToken && leaseInfo?.repo) {
          heartbeatTimer = setInterval(() => {
            renewLease(leaseInfo.repo, leaseInfo.leaseId, leaseInfo.ownerToken).catch(() => {});
          }, HEARTBEAT_INTERVAL_MS);
          heartbeatTimer.unref?.();
        }
        const releaser = this.#releaser(pool, leaseInfo, heartbeatTimer);
        releaser.leaseId = lease.leaseId;
        releaser.ownerToken = lease.ownerToken;
        releaser.registerWorkerPid = (pid) => registerLeaseWorkerPid(repo, lease.leaseId, lease.ownerToken, pid);
        releaser.isActive = () => isLeaseActive(repo, lease.leaseId, lease.ownerToken);
        return releaser;
      }
    }
    // Saturated or lost race: queue in FIFO waiters array
    try {
      await new Promise((resolve, reject) => {
        this.waiters[pool].push({ resolve, reject });
        this.#ensureRemotePoll();
      });
    } finally {
      this.#maybeStopRemotePoll();
    }
    if (this.isCircuitBreakerTripped()) {
      this.inFlight[pool] = Math.max(0, this.inFlight[pool] - 1);
      this.syncSharedState();
      throw new Error('Quota circuit breaker is tripped; dispatch suspended');
    }
    this.requests[pool] += 1;
    this.syncSharedState();
    let lease;
    let attempts = 0;
    while (!lease) {
      try {
        lease = await acquireLease(repo, { pool, ticketId, workerPid, workerStartTime });
      } catch (err) {
        attempts++;
        if ((err.kind === 'capacity_exhausted' || /capacity exhausted/i.test(err.message)) && attempts < 5) {
          await new Promise((r) => setTimeout(r, 50 * attempts));
          continue;
        }
        this.inFlight[pool] = Math.max(0, this.inFlight[pool] - 1);
        this.syncSharedState();
        throw err;
      }
    }
    const leaseInfo = { repo, leaseId: lease.leaseId, ownerToken: lease.ownerToken };
    let heartbeatTimer = null;
    if (leaseInfo?.leaseId && leaseInfo?.ownerToken && leaseInfo?.repo) {
      heartbeatTimer = setInterval(() => {
        renewLease(leaseInfo.repo, leaseInfo.leaseId, leaseInfo.ownerToken).catch(() => {});
      }, HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.();
    }
    const releaser = this.#releaser(pool, leaseInfo, heartbeatTimer);
    releaser.leaseId = lease.leaseId;
    releaser.ownerToken = lease.ownerToken;
    releaser.registerWorkerPid = (pid) => registerLeaseWorkerPid(repo, lease.leaseId, lease.ownerToken, pid);
    releaser.isActive = () => isLeaseActive(repo, lease.leaseId, lease.ownerToken);
    return releaser;
  }

  #releaser(pool, leaseInfo, heartbeatTimer = null) {
    let released = false;
    return () => {
      if (released) return Promise.resolve(); // idempotent — double-release must not free two slots
      released = true;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      this.#maybeStopRemotePoll();

      const next = this.waiters[pool].shift();
      if (!next) {
        this.inFlight[pool] = Math.max(0, this.inFlight[pool] - 1);
      }
      this.syncSharedState();

      return (async () => {
        // Finish durable release before waking waiters so acquireLease in the woken waiter
        // observes the terminated state and doesn't hit capacity_exhausted.
        if (leaseInfo?.leaseId && leaseInfo?.ownerToken && leaseInfo?.repo) {
          try {
            await releaseLease(leaseInfo.repo, leaseInfo.leaseId, leaseInfo.ownerToken);
          } catch {}
        }
        this.syncSharedState();

        if (next) {
          // Hand the slot directly to the next waiter; inFlight stays at cap.
          if (typeof next === 'function') next();
          else next.resolve();
        } else {
          const upstream = pool.startsWith('gemini') ? 'gemini' : 'claude_gpt';
          const siblings = pool.startsWith('gemini')
            ? ['gemini-flash', 'gemini-pro']
            : ['claude', 'gpt-oss'];
          for (const sibling of siblings) {
            if (sibling === pool) continue;
            while (
              this.waiters[sibling].length > 0 &&
              this.totalInFlight(sibling) < this.caps[sibling] &&
              this.familyInFlight(upstream) < this.familyCap(upstream)
            ) {
              const siblingWaiter = this.waiters[sibling].shift();
              this.inFlight[sibling] += 1;
              if (typeof siblingWaiter === 'function') siblingWaiter();
              else siblingWaiter.resolve();
            }
          }
          this.syncSharedState();
        }
      })();
    };
  }

  /**
   * Pick a model for a tier and RESERVE it: choose the candidate pool with
   * the lowest reserved-assignment ratio so concurrent dispatches spread
   * across pools (the cross-pool throughput multiplier). The caller must
   * call unroute(model) when the ticket reaches a terminal state.
   * pool_hint ('gemini'|'claude'|'claude-gpt') filters candidates by family.
   */
  route(tier, poolHint) {
    const candidates = tierCandidates(tier, poolHint);
    if (candidates.length === 0) throw new Error(`no candidates for tier=${tier} hint=${poolHint}`);

    // Prefer candidates whose pool and family have positive capacity (> 0)
    const withCapacity = candidates.filter((m) => {
      const pool = poolOf(m);
      const upstream = upstreamPoolOf(m);
      return (this.caps[pool] ?? 0) > 0 && this.familyCap(upstream) > 0;
    });

    const poolList = withCapacity.length > 0 ? withCapacity : candidates;
    const pick = poolList
      .map((m) => {
        const cap = this.caps[poolOf(m)] ?? 1;
        const load = cap <= 0 ? Infinity : this.reserved[poolOf(m)] / cap;
        return { m, load };
      })
      .sort((a, b) => a.load - b.load)[0].m;
    this.reserved[poolOf(pick)] += 1;
    return pick;
  }

  /** Release a builder reservation made by route(). */
  unroute(model) {
    const pool = poolOf(model);
    if (this.reserved[pool] > 0) this.reserved[pool] -= 1;
  }

  /** Candidate cross-family prosecutors for a builder model in preference order (optionally including same-family fallback). */
  prosecutorsFor(builderModel, { includeSameFamilyFallback = false } = {}) {
    const fam = familyOf(builderModel);
    const cross = PROSECUTOR_CANDIDATES[fam]
      ? [...PROSECUTOR_CANDIDATES[fam]]
      : [PROSECUTORS[fam] || PROSECUTORS.claude];
    if (!includeSameFamilyFallback) return cross;
    const sameFam = sameFamilyProsecutorsFor(builderModel);
    return [...cross, ...sameFam.filter((m) => !cross.includes(m))];
  }

  /** Prosecutor for a builder model. Prefers cross-family candidate with capacity, then distinct same-family fallback when cross-family capacity is 0. */
  prosecutorFor(builderModel) {
    const crossCandidates = this.prosecutorsFor(builderModel);
    for (const m of crossCandidates) {
      const pool = poolOf(m);
      const upstream = upstreamPoolOf(m);
      if ((this.caps[pool] ?? 0) > 0 && this.familyCap(upstream) > 0) {
        return m;
      }
    }
    const sameFamily = sameFamilyProsecutorsFor(builderModel);
    for (const m of sameFamily) {
      const pool = poolOf(m);
      const upstream = upstreamPoolOf(m);
      if ((this.caps[pool] ?? 0) > 0 && this.familyCap(upstream) > 0) {
        return m;
      }
    }
    return crossCandidates[0];
  }

  snapshot() {
    return {
      inFlight: { ...this.inFlight },
      requests: { ...this.requests },
      caps: { ...this.caps },
      quota: this.quota ? JSON.parse(JSON.stringify(this.quota)) : null,
      circuitBreakerTripped: this.circuitBreakerTripped,
    };
  }
}

const TIER_QUOTA_PRIORS = Object.freeze({
  cheap: 1.0,
  mid: 3.0,
  frontier: 7.5,
});

function partitionRunwayWaves(tickets = []) {
  const byId = new Map();
  const inDegree = new Map();
  const outgoing = new Map();

  for (const t of tickets) {
    if (!t || !t.id) continue;
    byId.set(t.id, t);
    inDegree.set(t.id, 0);
    outgoing.set(t.id, []);
  }

  for (const t of byId.values()) {
    for (const edge of t.edges || []) {
      const target = typeof edge === 'string' ? edge : edge?.to;
      if (target && byId.has(target)) {
        outgoing.get(t.id).push(target);
        inDegree.set(target, (inDegree.get(target) || 0) + 1);
      }
    }
  }

  const waves = [];
  const remaining = new Set(byId.keys());
  while (remaining.size > 0) {
    const ready = [...remaining].filter((id) => (inDegree.get(id) || 0) === 0);
    if (ready.length === 0) {
      // Graceful fallback for cyclic drafts: peel one ticket at a time
      const [firstId] = remaining;
      waves.push([byId.get(firstId)]);
      remaining.delete(firstId);
      for (const nextId of outgoing.get(firstId) || []) {
        if (remaining.has(nextId)) {
          inDegree.set(nextId, Math.max(0, (inDegree.get(nextId) || 1) - 1));
        }
      }
      continue;
    }
    waves.push(ready.map((id) => byId.get(id)));
    for (const id of ready) {
      remaining.delete(id);
      for (const nextId of outgoing.get(id) || []) {
        if (remaining.has(nextId)) {
          inDegree.set(nextId, Math.max(0, (inDegree.get(nextId) || 1) - 1));
        }
      }
    }
  }
  return waves;
}

function readEffectiveRemainingPct(poolObj) {
  if (!poolObj || typeof poolObj !== 'object') return null;
  const rawFh = poolObj.fiveHourRemainingPercent;
  const rawWk = poolObj.weeklyRemainingPercent;
  const fh = typeof rawFh === 'number' ? rawFh : NaN;
  const wk = typeof rawWk === 'number' ? rawWk : NaN;
  const vals = [fh, wk].filter((v) => Number.isFinite(v) && v >= 0 && v <= 100);
  return vals.length > 0 ? Math.min(...vals) : null;
}

function inferRecordUpstreamPool(rec) {
  if (rec?.pool === 'gemini' || rec?.pool === 'claude_gpt') return rec.pool;
  if (rec?.pool === 'claude-gpt') return 'claude_gpt';
  if (typeof rec?.model === 'string' && rec.model) {
    try {
      return upstreamPoolOf(rec.model);
    } catch {}
  }
  return null;
}

/**
 * Forecast wave-by-wave Gemini and Claude/GPT quota-% burn for a plan and detect
 * mid-run 5-hour/weekly pool exhaustion before spending build tokens.
 */
export function estimatePlanQuotaRunway(plan = {}, { quota = null, records = [] } = {}) {
  const tickets = Array.isArray(plan?.tickets) ? plan.tickets : [];
  const rawClaudeQuota = quota?.claude_gpt ?? quota?.['claude-gpt'] ?? null;
  const remaining = {
    gemini: readEffectiveRemainingPct(quota?.gemini),
    claude_gpt: readEffectiveRemainingPct(rawClaudeQuota),
  };

  const empiricalByTierPool = new Map();
  if (Array.isArray(records)) {
    for (const rec of records) {
      const qDelta = Number(rec?.quotaDeltaPct);
      if (!Number.isFinite(qDelta) || qDelta <= 0) continue;
      const recPool = inferRecordUpstreamPool(rec);
      const recTier = String(rec?.tier || 'mid').trim().toLowerCase();
      if (!recPool) continue;
      const key = `${recTier}:${recPool}`;
      if (!empiricalByTierPool.has(key)) empiricalByTierPool.set(key, []);
      empiricalByTierPool.get(key).push(qDelta);
    }
  }

  const resolveBuilderBurn = (tier, targetPool) => {
    const samples = empiricalByTierPool.get(`${tier}:${targetPool}`);
    if (samples && samples.length >= 3) {
      const sum = samples.reduce((acc, v) => acc + v, 0);
      return sum / samples.length;
    }
    return TIER_QUOTA_PRIORS[tier] ?? TIER_QUOTA_PRIORS.mid;
  };

  const resolveTargetPool = (ticket, tier) => {
    const hint = String(ticket?.pool_hint || 'auto').trim().toLowerCase();
    if (hint === 'gemini') return 'gemini';
    if (hint === 'claude' || hint === 'claude-gpt' || hint === 'claude_gpt' || hint === 'gpt-oss') {
      return 'claude_gpt';
    }
    if (remaining.gemini !== null && remaining.claude_gpt !== null) {
      return remaining.gemini >= remaining.claude_gpt ? 'gemini' : 'claude_gpt';
    }
    const cands = tierCandidates(tier);
    if (cands.length > 0) {
      try {
        return upstreamPoolOf(cands[0]);
      } catch {}
    }
    return 'gemini';
  };

  const wavesList = partitionRunwayWaves(tickets);
  let cumGemini = 0;
  let cumClaude = 0;
  let exhaustingWave = null;
  let bottleneckPool = null;

  const waves = wavesList.map((waveTickets, idx) => {
    const waveNum = idx + 1;
    let waveGemini = 0;
    let waveClaude = 0;

    for (const t of waveTickets) {
      const tier = TIER_QUOTA_PRIORS[t?.tier] ? t.tier : 'mid';
      const builderPool = resolveTargetPool(t, tier);
      const oppositePool = builderPool === 'gemini' ? 'claude_gpt' : 'gemini';
      const builderBurn = resolveBuilderBurn(tier, builderPool);

      if (builderPool === 'gemini') waveGemini += builderBurn;
      else waveClaude += builderBurn;

      const tddApplies =
        (tier === 'frontier' || t?.tdd_split === true) &&
        t?.tdd_split !== false &&
        plan?.tddSplit !== false;
      const prosBurn = 1.5 + (tddApplies ? 3.5 : 0);
      if (oppositePool === 'gemini') waveGemini += prosBurn;
      else waveClaude += prosBurn;
    }

    cumGemini += waveGemini;
    cumClaude += waveClaude;

    if (exhaustingWave === null) {
      const gemExceeded = remaining.gemini !== null && cumGemini > remaining.gemini;
      const claudeExceeded = remaining.claude_gpt !== null && cumClaude > remaining.claude_gpt;
      if (gemExceeded || claudeExceeded) {
        exhaustingWave = waveNum;
        if (gemExceeded && claudeExceeded) {
          bottleneckPool =
            cumGemini - remaining.gemini >= cumClaude - remaining.claude_gpt
              ? 'gemini'
              : 'claude_gpt';
        } else {
          bottleneckPool = gemExceeded ? 'gemini' : 'claude_gpt';
        }
      }
    }

    return {
      wave: waveNum,
      tickets: waveTickets.map((t) => t.id),
      geminiPct: Math.round(waveGemini * 10) / 10,
      claudeGptPct: Math.round(waveClaude * 10) / 10,
      cumulativeGeminiPct: Math.round(cumGemini * 10) / 10,
      cumulativeClaudeGptPct: Math.round(cumClaude * 10) / 10,
    };
  });

  const totals = {
    gemini: Math.round(cumGemini * 10) / 10,
    claude_gpt: Math.round(cumClaude * 10) / 10,
  };
  const willExhaust = exhaustingWave !== null;
  const altPool = bottleneckPool === 'gemini' ? 'claude-gpt' : 'gemini';
  const recommendation = willExhaust
    ? `Wave ${exhaustingWave} is projected to exceed ${bottleneckPool} remaining quota (${totals[bottleneckPool]}% > ${remaining[bottleneckPool]}%). Shift mid/frontier pool_hint toward '${altPool}' or run across quota reset.`
    : null;

  return {
    ok: true,
    waves,
    totals,
    remaining,
    willExhaust,
    bottleneckPool,
    exhaustingWave,
    recommendation,
  };
}
