// Run state: atomically-written .booster/run.json + terminal dashboard.

import { writeFileSync, renameSync, mkdirSync, readFileSync, existsSync, chmodSync, rmSync, readdirSync, lstatSync, realpathSync, openSync, readSync, closeSync, fstatSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';

export function sanitizeRunId(runId) {
  return String(runId ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.\.+/g, '_');
}

function assertSafeBoosterSubdir(repo, segments) {
  const realRepo = realpathSync(resolve(repo));
  let cur = realRepo;
  for (const seg of segments) {
    cur = join(cur, seg);
    if (!existsSync(cur)) {
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          throw new Error(`Security violation: symbolic link in .booster path: ${cur}`);
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      return null;
    }
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) {
      throw new Error(`Security violation: symbolic link in .booster path: ${cur}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Security violation: expected directory in .booster path: ${cur}`);
    }
  }
  const realTarget = realpathSync(cur);
  const rel = relative(realRepo, realTarget);
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Security violation: .booster directory escapes repository root: ${cur}`);
  }
  return realTarget;
}

export function cleanOldLogs(repo, maxAgeMs = 14 * 24 * 60 * 60 * 1000) {
  let logsDir;
  try {
    logsDir = assertSafeBoosterSubdir(repo, ['.booster', 'logs']);
  } catch {
    return [];
  }
  if (!logsDir) return [];
  const removed = [];
  const now = Date.now();
  try {
    const entries = readdirSync(logsDir);
    for (const entry of entries) {
      const fullPath = join(logsDir, entry);
      try {
        const stat = lstatSync(fullPath);
        if (stat.isSymbolicLink()) continue;
        if (now - stat.mtimeMs > maxAgeMs) {
          rmSync(fullPath, { recursive: true, force: true });
          removed.push(entry);
        }
      } catch {}
    }
  } catch {}
  return removed;
}

// Node applies the `mode` option only when it CREATES the path; on one that
// already exists it is silently ignored. Anything whose path is not unique per
// run (.booster/, .booster/logs/, report.json) survives across runs, so on a
// repo that ever ran a build without this hardening the mode alone would leave
// it at 0644/0755 forever. chmod unconditionally instead of trusting creation.
// Files: write a fresh temp, then rename it into place.
const writeOwnerOnly = (file, data) => {
  try {
    if (lstatSync(file).isSymbolicLink()) {
      throw new Error(`Security violation: refusing to overwrite symbolic link: ${file}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, file);
};

// Directories cannot use that trick — .booster/ may hold a previous run's logs,
// so it is created-if-absent and tightened if it already exists at 0755.
const warned = new Set();
const ownerOnlyDir = (dir) => {
  try {
    if (lstatSync(dir).isSymbolicLink()) {
      throw new Error(`Security violation: refusing to use symbolic link directory: ${dir}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch (err) {
    if (err.code === 'ENOENT' || warned.has(dir)) return;
    warned.add(dir);
    console.error(
      `agb: warning — could not restrict ${dir} to owner-only (${err.code}). Run state and ` +
      `transcripts there can quote your repository's contents and may be readable by other ` +
      `local accounts. Check the directory's ownership, or use a filesystem that supports ` +
      `POSIX permissions.`
    );
  }
};

const assertNotSymlink = (targetPath) => {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Security violation: refusing to traverse or modify symbolic link: ${targetPath}`);
  }
};

const FORBIDDEN_SLUGS = new Set(['__proto__', 'constructor']);
const toFiniteCount = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

function createZeroTelemetryState() {
  return {
    buildTokens: 0,
    prosecutionTokens: 0,
    reviewTokens: 0,
    uncachedInputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    inputTokens: 0,
    billableTokens: 0,
    system1Calls: 0,
    hollowShortCircuits: 0,
    skippedLenses: [],
  };
}

export class RunStatus {
  constructor(repo, runId) {
    this.path = join(repo, '.booster', 'run.json');
    this.repo = repo;
    this.runId = runId;
    this.writePromise = Promise.resolve();
    this.state = {
      runId,
      repo,
      startedAt: new Date().toISOString(),
      updatedAt: null,
      done: false,
      tickets: {},
      pools: {},
      runway: null,
      runwayWarning: false,
      statsContext: null,
      modelStats: {},
      disabledModels: [],
      telemetry: createZeroTelemetryState(),
    };
    const boosterDir = join(repo, '.booster');
    const reportPath = join(boosterDir, 'report.json');
    assertNotSymlink(boosterDir);
    assertNotSymlink(reportPath);
    try {
      rmSync(reportPath, { force: true });
    } catch {}
    try {
      cleanOldLogs(repo);
    } catch {}
  }

  initModelStats(statsContext, priorState) {
    const normalizedCtx = {
      planHash: statsContext?.planHash ?? null,
      agyVersion: statsContext?.agyVersion ?? null,
    };
    this.state.statsContext = normalizedCtx;
    const matchesPrior =
      Boolean(normalizedCtx.planHash) &&
      priorState?.statsContext?.planHash === normalizedCtx.planHash &&
      priorState?.statsContext?.agyVersion === normalizedCtx.agyVersion;
    if (matchesPrior && priorState?.modelStats && typeof priorState.modelStats === 'object' && !Array.isArray(priorState.modelStats)) {
      const cloned = {};
      for (const [slug, entry] of Object.entries(priorState.modelStats)) {
        if (FORBIDDEN_SLUGS.has(slug) || !entry || typeof entry !== 'object') continue;
        cloned[slug] = {
          resolvedTickets: toFiniteCount(entry.resolvedTickets),
          builderFaultTickets: toFiniteCount(entry.builderFaultTickets),
          mergedTickets: toFiniteCount(entry.mergedTickets),
          rateLimits: toFiniteCount(entry.rateLimits),
        };
      }
      this.state.modelStats = cloned;
      const restoredDisabled = Array.isArray(priorState.disabledModels)
        ? priorState.disabledModels.filter((m) => typeof m === 'string')
        : [];
      this.state.disabledModels = [...new Set(restoredDisabled)];
      this.flush();
      return new Set(this.state.disabledModels);
    }
    this.state.modelStats = {};
    this.state.disabledModels = [];
    this.flush();
    return new Set();
  }

  updateModelStats(modelSlug, { resolved = false, builderFault = false, merged = false, rateLimited = false, disabledModels } = {}) {
    if (typeof modelSlug === 'string' && Boolean(modelSlug) && !FORBIDDEN_SLUGS.has(modelSlug)) {
      const cur = this.state.modelStats[modelSlug] ?? {
        resolvedTickets: 0,
        builderFaultTickets: 0,
        mergedTickets: 0,
        rateLimits: 0,
      };
      if (resolved) cur.resolvedTickets += 1;
      if (builderFault) cur.builderFaultTickets += 1;
      if (merged) cur.mergedTickets += 1;
      if (rateLimited) cur.rateLimits += 1;
      this.state.modelStats[modelSlug] = cur;
    }
    if (disabledModels !== undefined) {
      this.state.disabledModels = [
        ...(disabledModels instanceof Set ? disabledModels : (Array.isArray(disabledModels) ? new Set(disabledModels) : [])),
      ];
    }
    this.flush();
    return modelSlug ? this.state.modelStats[modelSlug] : null;
  }

  ticket(id, patch) {
    if (id === '__proto__' || id === 'constructor') return;
    const evt = { ts: new Date().toISOString(), runId: this.state.runId, type: 'phase', ticket: id };
    if (patch.phase !== undefined) {
      const from = this.state.tickets[id]?.phase;
      evt.to = patch.phase;
      if (from !== undefined) evt.from = from;
    }
    if (patch.detail !== undefined) evt.detail = patch.detail;
    if (patch.model !== undefined) evt.model = patch.model;
    if (patch.strikes !== undefined) evt.strikes = patch.strikes;

    this.state.tickets[id] = { ...(this.state.tickets[id] ?? {}), ...patch, updatedAt: new Date().toISOString() };
    this.flush();
    this.appendEvent(evt);
  }

  pools(snapshot) {
    this.state.pools = snapshot;
    this.flush();
    this.appendEvent({ ts: new Date().toISOString(), runId: this.state.runId, type: 'pool', pools: snapshot });
  }

  runway(runwayObj) {
    this.state.runway = runwayObj ?? null;
    this.state.runwayWarning = Boolean(runwayObj?.willExhaust);
    this.flush();
  }

  telemetry(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ...(this.state.telemetry ?? createZeroTelemetryState()) };
    }
    const prev = this.state.telemetry ?? createZeroTelemetryState();
    const next = {
      buildTokens: patch.buildTokens !== undefined ? toFiniteCount(Math.round(patch.buildTokens)) : prev.buildTokens,
      prosecutionTokens: patch.prosecutionTokens !== undefined ? toFiniteCount(Math.round(patch.prosecutionTokens)) : prev.prosecutionTokens,
      reviewTokens: patch.reviewTokens !== undefined ? toFiniteCount(Math.round(patch.reviewTokens)) : prev.reviewTokens,
      uncachedInputTokens: patch.uncachedInputTokens !== undefined ? toFiniteCount(Math.round(patch.uncachedInputTokens)) : prev.uncachedInputTokens,
      cachedTokens: patch.cachedTokens !== undefined ? toFiniteCount(Math.round(patch.cachedTokens)) : prev.cachedTokens,
      outputTokens: patch.outputTokens !== undefined ? toFiniteCount(Math.round(patch.outputTokens)) : prev.outputTokens,
      inputTokens: patch.inputTokens !== undefined ? toFiniteCount(Math.round(patch.inputTokens)) : prev.inputTokens,
      billableTokens: patch.billableTokens !== undefined ? toFiniteCount(Math.round(patch.billableTokens)) : prev.billableTokens,
      system1Calls: patch.system1Calls !== undefined ? toFiniteCount(Math.round(patch.system1Calls)) : prev.system1Calls,
      hollowShortCircuits: patch.hollowShortCircuits !== undefined ? toFiniteCount(Math.round(patch.hollowShortCircuits)) : prev.hollowShortCircuits,
      skippedLenses: patch.skippedLenses !== undefined
        ? [...new Set((Array.isArray(patch.skippedLenses) ? patch.skippedLenses : []).filter((l) => typeof l === 'string' && l.trim()).map((l) => l.trim()))]
        : [...(prev.skippedLenses ?? [])],
    };
    if (patch.inputTokens === undefined && (patch.uncachedInputTokens !== undefined || patch.cachedTokens !== undefined)) {
      next.inputTokens = next.uncachedInputTokens + next.cachedTokens;
    }
    if (patch.billableTokens === undefined) {
      const computed = Math.round(next.uncachedInputTokens + 0.1 * next.cachedTokens + 3 * next.outputTokens);
      next.billableTokens = computed > 0
        ? computed
        : next.buildTokens + next.prosecutionTokens + next.reviewTokens;
    }
    this.state.telemetry = next;
    this.flush();
    const evt = {
      ts: new Date().toISOString(),
      runId: this.state.runId,
      type: 'telemetry',
      telemetry: { ...next, skippedLenses: [...next.skippedLenses] },
      ...(typeof patch.ticketId === 'string' && patch.ticketId ? { ticket: patch.ticketId } : {}),
      ...(typeof patch.role === 'string' && patch.role ? { role: patch.role } : {}),
      ...(typeof patch.model === 'string' && patch.model ? { model: patch.model } : {}),
    };
    this.appendEvent(evt);
    return { ...next, skippedLenses: [...next.skippedLenses] };
  }

  strike(id, { model, error, strikes }) {
    this.state.tickets[id] = { ...(this.state.tickets[id] ?? {}), model, error, strikes, updatedAt: new Date().toISOString() };
    this.flush();
    this.appendEvent({ ts: new Date().toISOString(), runId: this.state.runId, type: 'strike', ticket: id, model, error, strikes });
  }

  appendEvent(evt) {
    const safeRunId = sanitizeRunId(this.state.runId);
    const eventsPath = join(this.repo, '.booster', 'logs', safeRunId, 'events.jsonl');
    ownerOnlyDir(join(this.repo, '.booster'));
    ownerOnlyDir(join(this.repo, '.booster', 'logs'));
    ownerOnlyDir(dirname(eventsPath));

    const str = JSON.stringify(evt) + '\n';
    this.writePromise = this.writePromise
      .then(() => appendFile(eventsPath, str, { mode: 0o600 }))
      .catch(() => {});
  }

  report(summary) {
    const stampedReport = summary && typeof summary === 'object' && !Array.isArray(summary)
      ? { ...summary, runId: summary.runId ?? this.runId }
      : summary;
    this.state.done = true;
    this.state.report = summary;
    this.flush();
    const boosterDir = dirname(this.path);
    writeOwnerOnly(join(boosterDir, 'report.json'), JSON.stringify(stampedReport, null, 2));
    try {
      writeOwnerOnly(join(boosterDir, 'report.md'), formatReportMarkdown(summary, this.state));
    } catch {}
    this.appendEvent({ ts: new Date().toISOString(), runId: this.state.runId, type: 'report', done: true, report: summary });
  }

  async flushEvents() {
    await this.writePromise;
  }

  flush() {
    this.state.updatedAt = new Date().toISOString();
    ownerOnlyDir(dirname(this.path));
    writeOwnerOnly(this.path, JSON.stringify(this.state, null, 2));
  }
}

export function formatReportMarkdown(summary, state = {}) {
  const safeState = state && typeof state === 'object' ? state : {};
  const merged = Array.isArray(summary?.merged) ? summary.merged : [];
  const failed = summary?.failed && typeof summary.failed === 'object' && !Array.isArray(summary.failed) ? summary.failed : {};
  const failedKeys = Object.keys(failed);
  const requests = summary?.requests && typeof summary.requests === 'object' && !Array.isArray(summary.requests) ? summary.requests : {};

  const isSuccess = failedKeys.length === 0 && !summary?.compromised;
  const alertType = isSuccess ? 'NOTE' : 'WARNING';
  const statusTitle = isSuccess ? 'Execution Succeeded' : 'Execution Completed with Failures';

  const escapeCell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

  const mergedRows = merged.length
    ? merged.map(id => `| \`${escapeCell(id)}\` | ✓ Merged | - |`).join('\n')
    : '| *(none)* | - | - |';
  const failedRows = failedKeys.length
    ? failedKeys.map(id => `| \`${escapeCell(id)}\` | ✗ Failed | ${escapeCell(failed[id])} |`).join('\n')
    : '';

  const table = [
    '| Ticket | Status | Details |',
    '| :--- | :--- | :--- |',
    mergedRows,
    ...(failedRows ? [failedRows] : []),
  ].join('\n');

  const reqEntries = Object.entries(requests);
  const reqRows = reqEntries.length
    ? reqEntries.map(([model, count]) => `| \`${escapeCell(model)}\` | ${count} |`).join('\n')
    : '| *(none)* | 0 |';
  const reqTable = [
    '| Model | Request Count |',
    '| :--- | :--- |',
    reqRows,
  ].join('\n');

  return `# AGB Execution Report: ${statusTitle}

> [!${alertType}]
> **Run ID:** \`${safeState.runId || summary?.runId || 'unknown'}\` | **Merged:** ${merged.length} | **Failed:** ${failedKeys.length}

---

## 1. Ticket Outcomes

${table}

---

## 2. Model Requests & Quota Utilization

${reqTable}
`;
}

const PHASE_ICONS = {
  pending: '·', building: '⚒', gating: '⛩', prosecuting: '⚖', fixing: '🔧',
  merging: '⇄', merged: '✓', failed: '✗', blocked: '⛔', paused: '⏸',
};

/** Render a one-shot status summary from .booster/run.json (supports options.json and options.compact). */
export function renderStatus(repo, options = {}) {
  const boosterDir = join(repo, '.booster');
  const path = join(boosterDir, 'run.json');
  assertNotSymlink(boosterDir);
  assertNotSymlink(path);
  if (!existsSync(path)) {
    return options.json
      ? JSON.stringify({ ok: false, error: 'no run found (.booster/run.json missing)' })
      : 'no run found (.booster/run.json missing)';
  }
  const s = JSON.parse(readFileSync(path, 'utf8'));
  if (options.json) {
    return JSON.stringify(s, null, 2);
  }

  const lines = [];
  lines.push(`run ${s.runId}  ${s.done ? 'DONE' : 'RUNNING'}  started ${s.startedAt}`);
  const pools = s.pools?.inFlight
    ? Object.entries(s.pools.inFlight).map(([p, n]) => `${p}:${n}/${s.pools.caps?.[p] ?? '?'} (${s.pools.requests?.[p] ?? 0} reqs)`).join('  ')
    : '';
  if (pools) lines.push(`pools  ${pools}`);
  if (s.pools?.quota) {
    const q = s.pools.quota;
    const parts = [];
    if (q.gemini?.effectivePercent !== undefined) parts.push(`gemini:${q.gemini.effectivePercent}%`);
    if (q.claude_gpt?.effectivePercent !== undefined) parts.push(`claude-gpt:${q.claude_gpt.effectivePercent}%`);
    if (parts.length > 0) lines.push(`quota  ${parts.join('  ')}`);
    if (q.paused) {
      lines.push(`PAUSED: ${q.depletionCause ?? 'quota depleted'} (resumes at ${q.resumesAt ?? 'unknown'})`);
    }
  }
  if (!options.compact) {
    lines.push('');
    const pad = (str, n) => String(str ?? '').padEnd(n).slice(0, n);
    lines.push(`${pad('ticket', 8)} ${pad('phase', 12)} ${pad('model', 30)} ${pad('strikes', 7)} detail`);
    for (const [id, t] of Object.entries(s.tickets ?? {})) {
      const icon = PHASE_ICONS[t.phase] ?? '?';
      lines.push(`${pad(id, 8)} ${icon} ${pad(t.phase, 10)} ${pad(t.model, 30)} ${pad(t.strikes ?? 0, 7)} ${t.detail ?? ''}`);
    }
  } else {
    const counts = {};
    for (const t of Object.values(s.tickets ?? {})) {
      counts[t.phase] = (counts[t.phase] ?? 0) + 1;
    }
    lines.push(`tickets  ${Object.entries(counts).map(([k, v]) => `${k}:${v}`).join('  ') || 'none'}`);
  }
  if (s.report) {
    lines.push('');
    const mergedCount = Array.isArray(s.report.merged) ? s.report.merged.length : 0;
    const failedCount = s.report.failed && typeof s.report.failed === 'object' ? Object.keys(s.report.failed).length : 0;
    lines.push(`merged ${mergedCount}  failed ${failedCount}  requests ${JSON.stringify(s.report.requests || {})}`);
  }
  return lines.join('\n');
}


