// Cross-model prosecution of a ticket branch (ADLC P5, phase-1 cut:
// one refute pass + structural verification of the verdict; loop-until-dry
// arrives in phase 2).

import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { extractJson } from '@adlc/core/llm';
import { createReadonlyRuntimeScratch, familyOf, resolveUserHome, runAgy, PROSECUTION_VERDICT_SCHEMA, validateJsonSchema } from './agy.mjs';
import { deriveDeterministicFenceTag, prosecutionPrompt } from './charters.mjs';
import { runAdlcTool, scrubDeterministicAdlcEnv } from './adlc-tool.mjs';
import { wrapConsensusGateCommand } from './scheduler-verify.mjs';
import {
  cleanEmptyNodeModules,
  cleanupAdlcInflightAndRestoreHead,
  forceRemoveTree,
  isEphemeralAgbWorktree,
} from './worktrees.mjs';
import { deriveImpactedTests } from './test-impact.mjs';
import { buildReviewContextPack, computeDiffBlastRadius } from './context-slice.mjs';
import { DecisionEngine, resolveDecisionConfig, screenTicketFastShip } from './decision-engine.mjs';
import { callDirectLlm, isDirectLlmAvailable } from './direct-llm.mjs';

const MAX_DIFF_CHARS = 120_000;
const HOLLOW_TEST_TIMEOUT_MS = 300_000;
const SLOW_HOLLOW_TESTS = new Set([
  'test/evals.test.mjs',
  'test/hook-runner.test.mjs',
  'test/orchestrator-routing.test.mjs',
]);

function toNonNegInt(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.round(val) : 0;
}

function zeroTelemetry(system1Calls = 0) {
  return {
    uncachedInputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    inputTokens: 0,
    system1Calls: toNonNegInt(system1Calls),
  };
}

function aggregateTelemetry(agyTelemetry, precheckTelemetry) {
  const agy = agyTelemetry && typeof agyTelemetry === 'object' ? agyTelemetry : {};
  const pre = precheckTelemetry && typeof precheckTelemetry === 'object' ? precheckTelemetry : {};
  return {
    uncachedInputTokens: toNonNegInt(agy.uncachedInputTokens) + toNonNegInt(pre.uncachedInputTokens),
    cachedTokens: toNonNegInt(agy.cachedTokens) + toNonNegInt(pre.cachedTokens),
    outputTokens: toNonNegInt(agy.outputTokens) + toNonNegInt(pre.outputTokens),
    inputTokens: toNonNegInt(agy.inputTokens) + toNonNegInt(pre.inputTokens),
    system1Calls: toNonNegInt(agy.system1Calls) + toNonNegInt(pre.system1Calls),
  };
}

function buildHollowSurvivorFinding(hollowTest) {
  return {
    severity: 'critical',
    charge: 'tests',
    claim: `adlc hollow-test: ${hollowTest.survived}/${hollowTest.total} mutant(s) survived — the test suite does not actually constrain the changed lines`,
    evidence: JSON.stringify(hollowTest.mutants),
  };
}

function resolvePrecheckDecisionEngine(decisionEngine, repo) {
  if (decisionEngine === false || decisionEngine === null) return null;
  if (decisionEngine && typeof decisionEngine.evaluate === 'function') {
    return decisionEngine;
  }
  try {
    if (decisionEngine && typeof decisionEngine === 'object') {
      if (decisionEngine.enabled === false) return null;
      if (decisionEngine.provider) {
        return DecisionEngine.fromConfig({ enabled: true, ...decisionEngine });
      }
      const cfg = resolveDecisionConfig({
        repo,
        enabled: typeof decisionEngine.enabled === 'boolean' ? decisionEngine.enabled : undefined,
      });
      return DecisionEngine.fromConfig(cfg);
    }
    const cfg = resolveDecisionConfig({
      repo,
      enabled: decisionEngine === true ? true : undefined,
    });
    return DecisionEngine.fromConfig(cfg);
  } catch {
    return null;
  }
}

function isCompatibleNodeTestCmd(testCmd) {
  if (typeof testCmd !== 'string') return false;
  const trimmed = testCmd.trim();
  if (!trimmed || /[;&|`$()<>]/.test(trimmed)) return false;
  return /^npm\s+test$/.test(trimmed) || /^node\s+--test(?:\s+.*)?$/.test(trimmed);
}

export function resolveHollowTestCommand(changedFiles, { repo, fallbackTestCmd }) {
  if (
    !repo ||
    !Array.isArray(changedFiles) ||
    changedFiles.length === 0 ||
    !isCompatibleNodeTestCmd(fallbackTestCmd)
  ) {
    return fallbackTestCmd;
  }
  const nonFixture = changedFiles.filter(
    (p) => typeof p === 'string' && !/^test\/fixtures\//.test(p) && !/^dist\//.test(p),
  );
  const targetFiles = nonFixture.length > 0 ? nonFixture : changedFiles;
  const impact = deriveImpactedTests(targetFiles, { repo, fallbackTestCmd });
  if (impact.fast && Array.isArray(impact.testFiles) && impact.testFiles.length > 0 && impact.testCmd) {
    const kept = new Set(impact.testFiles.filter((tf) => !SLOW_HOLLOW_TESTS.has(tf)));
    if (kept.size > 0) {
      const mutableChanged = targetFiles.filter(
        (p) => !p.startsWith('test/') && /\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx)$/i.test(p) && !/\.d\.[mc]?ts$/i.test(p),
      );
      for (const f of mutableChanged) {
        const single = deriveImpactedTests([f], { repo, fallbackTestCmd, maxSliceFiles: 12 });
        if (
          single.fast &&
          Array.isArray(single.testFiles) &&
          single.testFiles.length > 0 &&
          single.testFiles.every((tf) => SLOW_HOLLOW_TESTS.has(tf))
        ) {
          for (const tf of single.testFiles) kept.add(tf);
        }
      }
      return `node --test ${[...kept].sort().join(' ')}`;
    }
    return impact.testCmd;
  }
  const directTests = targetFiles.filter((p) => /^test\/[A-Za-z0-9_./-]+\.test\.mjs$/.test(p));
  const scoped = new Set(directTests.filter((p) => !SLOW_HOLLOW_TESTS.has(p)));
  const scopedSources = [...scoped].map((tf) => {
    try {
      const full = join(repo, tf);
      return existsSync(full) ? readFileSync(full, 'utf8') : '';
    } catch {
      return '';
    }
  });
  for (const f of targetFiles) {
    if (f.startsWith('test/')) continue;
    const alreadyDirectTested = scopedSources.some((src) => src.includes(f));
    if (alreadyDirectTested) continue;
    const single = deriveImpactedTests([f], { repo, fallbackTestCmd, maxSliceFiles: 5 });
    if (single.fast && Array.isArray(single.testFiles)) {
      for (const tf of single.testFiles) {
        if (!SLOW_HOLLOW_TESTS.has(tf) || scoped.size === 0) scoped.add(tf);
      }
    }
  }
  if (scoped.size > 0) {
    return `node --test ${[...scoped].sort().join(' ')}`;
  }
  if (directTests.length > 0) {
    return `node --test ${[...new Set(directTests)].sort().join(' ')}`;
  }
  return fallbackTestCmd;
}

function normalizeFindingSeverity(finding) {
  return String(finding?.severity || '').trim().toLowerCase();
}

function tryRecoverMixedCaseSeverity(res) {
  if (res?.kind !== 'schema_violation' || typeof res.output !== 'string' || !res.output.trim()) return null;
  try {
    const raw = JSON.parse(res.output);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    let structured = raw.structured_output !== undefined ? raw.structured_output : raw;
    if (typeof structured === 'string') structured = JSON.parse(structured);
    if (!structured || typeof structured !== 'object' || !Array.isArray(structured.findings)) return null;
    const normalized = {
      ...structured,
      findings: structured.findings.map((f) =>
        f && typeof f === 'object' && typeof f.severity === 'string'
          ? { ...f, severity: f.severity.trim().toLowerCase() }
          : f
      ),
    };
    if (validateJsonSchema(normalized, PROSECUTION_VERDICT_SCHEMA).valid) {
      return normalized;
    }
  } catch {
    // Not recoverable as a case-only severity schema violation
  }
  return null;
}

/**
 * Run `adlc hollow-test` against a ticket's already-committed worktree —
 * mutates the changed lines and confirms the gate command actually catches
 * every mutant. Evidence-backed prosecution (ADLC P5): this is machine-
 * checked, not a model's self-report, and its survivors are an automatic
 * prosecution hit the model cannot overrule (see prosecute() below).
 *
 * Never throws: an operational failure (adlc missing, dirty tree, timeout)
 * degrades to { ok: false, error } — evidence is surfaced as UNAVAILABLE in
 * the prompt, never hidden, but does not itself block the cross-model pass.
 */
export async function runHollowTest({
  worktree,
  rootRepo = null,
  testCmd,
  base = 'main',
  adlcBin,
  changedFiles = null,
  fastHollowTest = true,
  codegraph = true,
  purgeRootNodeModules,
  sandbox = true,
  env,
} = {}) {
  if (!testCmd) return { ok: false, error: 'no gate test command configured — hollow-test skipped' };
  let effectiveTestCmd = testCmd;
  try {
    if (
      fastHollowTest !== false &&
      worktree &&
      Array.isArray(changedFiles) &&
      changedFiles.length > 0 &&
      isCompatibleNodeTestCmd(testCmd)
    ) {
      const impact = deriveImpactedTests(changedFiles, {
        repo: worktree,
        rootRepo: rootRepo ?? worktree,
        fallbackTestCmd: testCmd,
        enabled: codegraph,
      });
      if (impact.fast && Array.isArray(impact.testFiles) && impact.testFiles.length > 0 && impact.testCmd) {
        effectiveTestCmd = impact.testCmd;
      }
    }
  } catch {}
  const isBundled = typeof __AGB_BUNDLED__ !== 'undefined' && Boolean(__AGB_BUNDLED__);
  const effectiveEnv = env ? { ...process.env, ...env } : process.env;
  const useSandbox = sandbox !== false && effectiveEnv.AGB_SANDBOX_GATES !== '0';
  const shouldPurgeRootNm =
    purgeRootNodeModules ??
    (typeof worktree === 'string' && Boolean(worktree) && !/^agb-integration-/i.test(basename(resolve(worktree))));
  let hollowSandboxDir;
  try {
    if (useSandbox) {
      hollowSandboxDir = createReadonlyRuntimeScratch(
        'agb-prosecute-ht-sbx-',
        resolveUserHome({ env: effectiveEnv, bundled: isBundled }),
      );
    }
    cleanupAdlcInflightAndRestoreHead(worktree, {
      resetTrackedHead: true,
      purgeRootNodeModules: shouldPurgeRootNm,
      trustedRepoRoot: rootRepo,
    });
    const htWtAdlcDir = worktree ? join(resolve(worktree), '.adlc') : null;
    const htPreAdlcSt = htWtAdlcDir ? lstatSync(htWtAdlcDir, { throwIfNoEntry: false }) : null;
    const htHadAdlc = Boolean(htPreAdlcSt);
    const htPreAdlcTmp = new Set();
    if (htWtAdlcDir && htPreAdlcSt && !htPreAdlcSt.isSymbolicLink() && htPreAdlcSt.isDirectory()) {
      try {
        for (const e of readdirSync(htWtAdlcDir)) {
          if (e.startsWith('tmp-')) htPreAdlcTmp.add(e);
        }
      } catch {}
    }
    let hollowTestCmd = effectiveTestCmd;
    try {
    if (useSandbox) {
      if (!worktree) {
        return {
          ok: false,
          error: 'hollow-test skipped: gate sandbox requires a worktree path (set AGB_SANDBOX_GATES=0 to bypass)',
        };
      }
      const wrapped = wrapConsensusGateCommand(effectiveTestCmd, worktree, {
        repo: rootRepo,
        env: scrubDeterministicAdlcEnv(effectiveEnv),
        sandboxTmpDir: hollowSandboxDir,
        sanitizePostRunWorktree: true,
        purgeNestedAlongPaths: Array.isArray(changedFiles) ? changedFiles : [],
      });
      if (!wrapped.ok) {
        return {
          ok: false,
          error: `hollow-test skipped: gate sandbox unavailable (${wrapped.error ?? 'OS sandbox required unless AGB_SANDBOX_GATES=0'})`,
        };
      }
      hollowTestCmd = wrapped.cmd;
    }
    // In @adlc/hollow-test (lib/targets.mjs:105), --test-glob adds globs to the
    // non-mutable exclusion list so generated esbuild dist/** bundles are excluded
    // from AST mutation while changed source files (lib/**, hooks/**, etc.) remain mutated.
    const res = await runAdlcTool({
      tool: 'hollow-test',
      args: ['--test-cmd', hollowTestCmd, '--base', base, '--test-glob', 'dist/**', '--json'],
      cwd: worktree,
      timeoutMs: HOLLOW_TEST_TIMEOUT_MS,
      adlcBin,
      repo: rootRepo ?? worktree,
      env: effectiveEnv,
    });
    if (!res.ok || (res.exitCode !== 0 && res.exitCode !== 2)) {
      return { ok: false, error: res.error || `hollow-test exited with code ${res.exitCode}` };
    }
    const parsed = res.parsed;
    const survivors = (parsed.mutants ?? []).filter((m) => m.status === 'survived');
    return {
      ok: true,
      total: parsed.summary?.total ?? 0,
      killed: parsed.summary?.killed ?? 0,
      survived: survivors.length,
      mutants: survivors,
    };
    } finally {
      if (htWtAdlcDir) {
        try {
          const postSt = lstatSync(htWtAdlcDir, { throwIfNoEntry: false });
          if (postSt && !postSt.isSymbolicLink() && postSt.isDirectory()) {
            for (const e of readdirSync(htWtAdlcDir)) {
              if (e.startsWith('tmp-') && !htPreAdlcTmp.has(e)) {
                forceRemoveTree(join(htWtAdlcDir, e));
              }
            }
            if (!htHadAdlc && readdirSync(htWtAdlcDir).length === 0) {
              rmdirSync(htWtAdlcDir);
            }
          }
        } catch {}
      }
    }
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  } finally {
    try {
      cleanupAdlcInflightAndRestoreHead(worktree, {
        resetTrackedHead: true,
        purgeRootNodeModules: shouldPurgeRootNm,
        trustedRepoRoot: rootRepo,
      });
      if (worktree && !isEphemeralAgbWorktree(worktree)) {
        cleanEmptyNodeModules(worktree);
      }
    } catch {}
    if (hollowSandboxDir) {
      try { forceRemoveTree(hollowSandboxDir); } catch {}
    }
  }
}

export function resolveProsecutionMode(prosecutorModel, builderModel) {
  try {
    return familyOf(prosecutorModel) === familyOf(builderModel)
      ? 'same-family-fallback'
      : 'cross-family';
  } catch {
    return 'cross-family';
  }
}

/**
 * Run zero-LLM pre-prosecution checks (hollow-test mutation gate, diff blast-radius
 * scoring, bounded context pack, and opt-in System-1 fast-ship screening) before
 * acquiring a System-2 quota pool lease or spawning `agy`.
 */
export async function prepareProsecutionPrecheck({
  ticket,
  diff = '',
  worktree,
  rootRepo,
  testCmd,
  base,
  adlcBin,
  changedFiles = null,
  decisionEngine,
  shortCircuitHollowTest = true,
  codegraph = true,
  seed,
  hollowTest: hollowTestOpt,
  purgeRootNodeModules,
  env,
} = {}) {
  const diffText = typeof diff === 'string' ? diff : String(diff ?? '');
  const hollowTest = hollowTestOpt !== undefined
    ? hollowTestOpt
    : (worktree
        ? await runHollowTest({
            worktree,
            rootRepo,
            testCmd,
            base,
            adlcBin,
            changedFiles,
            codegraph,
            ...(purgeRootNodeModules !== undefined ? { purgeRootNodeModules } : {}),
            env,
          })
        : null);

  const hasTargetRepo = Boolean(worktree || rootRepo);
  let emptyFallbackDir = null;
  let blastRadius = null;
  let contextPack = null;
  try {
    const isBundled = typeof __AGB_BUNDLED__ !== 'undefined' && Boolean(__AGB_BUNDLED__);
    const precheckHome = resolveUserHome({
      env: env ? { ...process.env, ...env } : process.env,
      bundled: isBundled,
    });
    const effectiveWorktree = hasTargetRepo
      ? (worktree ?? rootRepo)
      : (emptyFallbackDir = createReadonlyRuntimeScratch('agb-prosecute-norepo-', precheckHome));
    const effectiveRootRepo = hasTargetRepo ? (rootRepo ?? worktree) : effectiveWorktree;
    const scope = Array.isArray(ticket?.scope) ? ticket.scope : [];
    const contextTag = seed ? deriveDeterministicFenceTag(seed, `callers:${diffText}`) : undefined;

    blastRadius = computeDiffBlastRadius(diffText, {
      repo: effectiveWorktree,
      rootRepo: effectiveRootRepo,
      worktree: effectiveWorktree,
      scope,
      enabled: codegraph,
    });
    contextPack = buildReviewContextPack(diffText, {
      repo: effectiveWorktree,
      rootRepo: effectiveRootRepo,
      worktree: effectiveWorktree,
      scope,
      ...(contextTag ? { tag: contextTag } : {}),
      enabled: codegraph,
    });
  } catch {
    blastRadius = null;
    contextPack = null;
  } finally {
    if (emptyFallbackDir) {
      try { forceRemoveTree(emptyFallbackDir); } catch {}
    }
  }

  let shortCircuited = null;
  let fastShipped = null;
  let decisionRes = null;
  let system1Calls = 0;

  if (shortCircuitHollowTest !== false && hollowTest?.ok && hollowTest.survived > 0) {
    shortCircuited = 'hollow-test';
  } else if (decisionEngine !== false) {
    const engine = resolvePrecheckDecisionEngine(decisionEngine, rootRepo ?? worktree);
    if (engine) {
      const trackedEngine = {
        evaluate: (primitive, queries, opts) => {
          system1Calls += 1;
          return engine.evaluate(primitive, queries, opts);
        },
        noul: (queries, opts) => {
          system1Calls += 1;
          return typeof engine.noul === 'function'
            ? engine.noul(queries, opts)
            : engine.evaluate('noul', queries, opts);
        },
      };
      decisionRes = await screenTicketFastShip(trackedEngine, {
        ticket,
        diff: diffText,
        blastRadius,
        hollowTest,
      });
      if (decisionRes?.fastShip === true) {
        fastShipped = 'system1';
      }
    }
  }

  return {
    hollowTest,
    blastRadius,
    contextPack,
    shortCircuited,
    fastShipped,
    decisionRes,
    telemetry: zeroTelemetry(system1Calls),
  };
}

/**
 * Prosecute a diff with a model from a different family than the builder (or a
 * distinct fresh-context same-family model when cross-family quota is 0).
 * Returns { verdict: 'ship'|'block'|'error', findings, model, prosecutionMode, hollowTest, blastRadius, telemetry }.
 * Severity gate: any critical/high finding forces 'block' regardless of the
 * model's own verdict field (the JSON contract, not the model, decides).
 * Evidence gate (ADLC P5): when `worktree`+`testCmd` are supplied, a
 * mutation-testing survivor from adlc hollow-test is ALSO an automatic
 * 'block' — short-circuiting with 0 LLM spawns by default unless
 * `shortCircuitHollowTest: false` is passed.
 */
export async function prosecute({
  ticket,
  diff,
  model,
  builderModel = null,
  cwd,
  bin,
  env,
  logFile,
  worktree,
  rootRepo,
  testCmd,
  base,
  project,
  onSpawn,
  adlcBin,
  seed,
  changedFiles = null,
  precheck,
  decisionEngine,
  shortCircuitHollowTest = true,
  codegraph = true,
  hollowTest: hollowTestOpt,
} = {}) {
  const prosecutionMode = resolveProsecutionMode(model, builderModel);
  const diffText = typeof diff === 'string' ? diff : String(diff ?? '');
  if (!diffText.trim()) {
    return {
      verdict: 'block',
      model,
      prosecutionMode,
      findings: [{ severity: 'critical', charge: 'spec', claim: 'empty diff — ticket produced no committed change' }],
      telemetry: zeroTelemetry(),
    };
  }
  // Never prosecute a partial view: silently truncating let a builder pad an
  // early-sorting file with ~120k of boilerplate and hide a change in a later
  // file the prosecutor never sees, then collect a 'ship' on what it did see
  // (adversarial-review MEDIUM). An over-limit diff is itself the finding.
  if (diffText.length > MAX_DIFF_CHARS) {
    return {
      verdict: 'block', model, prosecutionMode,
      findings: [{
        severity: 'critical', charge: 'scope',
        claim: `diff too large to prosecute (${diffText.length} chars > ${MAX_DIFF_CHARS}) — ` +
          `a partial review cannot certify the unseen remainder; split the ticket or shrink the change`,
      }],
      telemetry: zeroTelemetry(),
    };
  }

  const resolvedPrecheck = precheck ?? await prepareProsecutionPrecheck({
    ticket,
    diff: diffText,
    worktree,
    rootRepo,
    testCmd,
    base,
    adlcBin,
    changedFiles,
    decisionEngine,
    shortCircuitHollowTest,
    codegraph,
    seed,
    hollowTest: hollowTestOpt,
    env,
  });

  const hollowTest = resolvedPrecheck?.hollowTest ?? null;
  const blastRadius = resolvedPrecheck?.blastRadius ?? null;
  const contextPack = resolvedPrecheck?.contextPack ?? null;
  const decisionRes = resolvedPrecheck?.decisionRes ?? null;
  const precheckTelemetry = aggregateTelemetry(
    null,
    resolvedPrecheck?.telemetry ?? (resolvedPrecheck?.fastShipped === 'system1' ? zeroTelemetry(1) : zeroTelemetry(0))
  );

  const hollowBlocking = !!(hollowTest?.ok && hollowTest.survived > 0);
  if (shortCircuitHollowTest !== false && (resolvedPrecheck?.shortCircuited === 'hollow-test' || hollowBlocking)) {
    return {
      verdict: 'block',
      model,
      shortCircuited: 'hollow-test',
      findings: [
        hollowBlocking
          ? buildHollowSurvivorFinding(hollowTest)
          : {
              severity: 'critical',
              charge: 'tests',
              claim: 'adlc hollow-test short-circuit triggered — mutant survivors detected',
              evidence: JSON.stringify(hollowTest?.mutants ?? []),
            },
      ],
      hollowTest,
      blastRadius,
      telemetry: precheckTelemetry,
    };
  }

  if (resolvedPrecheck?.fastShipped === 'system1' && !hollowBlocking) {
    return {
      verdict: 'ship',
      model: decisionRes?.model ?? model,
      fastShipped: 'system1',
      findings: [],
      hollowTest,
      blastRadius,
      telemetry: precheckTelemetry,
    };
  }

  const finalProject = project ?? `agb-prosecute-${Date.now()}`;
  const basePrompt = prosecutionPrompt(ticket, diffText, undefined, hollowTest, { seed });
  const contextBlock = typeof contextPack?.contextBlock === 'string' && contextPack.contextBlock.trim()
    ? contextPack.contextBlock
    : '';
  const fullPrompt = contextBlock ? `${basePrompt}\n\n${contextBlock}` : basePrompt;

  const effEnv = { ...process.env, ...(env ?? {}) };
  const directInfo = isDirectLlmAvailable({ model, builderModel, env: effEnv });
  let res;
  if (effEnv.AGB_DIRECT_LLM === '1' && directInfo.available) {
    res = await callDirectLlm({ model, builderModel, prompt: fullPrompt, jsonSchema: PROSECUTION_VERDICT_SCHEMA, env: effEnv });
  } else {
    res = await runAgy({
      model,
      prompt: fullPrompt,
      cwd,
      bin,
      env,
      repo: worktree,
      timeout: '8m',
      logFile,
      project: finalProject,
      strike: 0,
      role: 'prosecutor',
      useRoleSettings: true,
      allowReadTools: Boolean(contextPack?.truncatedContext),
      outputFormat: 'json',
      jsonSchema: PROSECUTION_VERDICT_SCHEMA,
      worker: { mode: 'readonly' },
      onSpawn,
    });
    if (!res.ok && res.kind === 'spawn' && effEnv.AGB_DIRECT_LLM !== '0' && directInfo.available) {
      const directRes = await callDirectLlm({ model, builderModel, prompt: fullPrompt, jsonSchema: PROSECUTION_VERDICT_SCHEMA, env: effEnv });
      if (directRes.ok) res = directRes;
    }
  }
  const telemetry = aggregateTelemetry(res.telemetry, precheckTelemetry);
  let parsed = res.ok ? res.data : tryRecoverMixedCaseSeverity(res);
  if (!res.ok && !parsed) {
    return {
      verdict: 'error',
      model,
      prosecutionMode,
      findings: [],
      error: res.error,
      hollowTest,
      blastRadius,
      kind: res.kind,
      rateLimited: Boolean(res.rateLimited),
      telemetry,
    };
  }
  if (!parsed) {
    try {
      parsed = extractJson(res.output);
    } catch {
      return { verdict: 'error', model, prosecutionMode, findings: [], error: 'unparseable prosecution output', raw: res.output.slice(-500), hollowTest, blastRadius, telemetry };
    }
  }
  const findings = Array.isArray(parsed.findings)
    ? parsed.findings
        .filter((f) => f && f.claim)
        .map((f) => ({ ...f, severity: normalizeFindingSeverity(f) }))
    : [];
  const modelBlocking = findings.some((f) => {
    const sev = normalizeFindingSeverity(f);
    return sev === 'critical' || sev === 'high';
  });
  if (hollowBlocking) {
    findings.push(buildHollowSurvivorFinding(hollowTest));
  }

  // Verdict Invariant 2 (Block Justification): If verdict === 'block', findings must be non-empty.
  if (parsed.verdict === 'block' && findings.length === 0) {
    return {
      verdict: 'error',
      model,
      prosecutionMode,
      findings: [],
      error: 'Verdict block issued with empty findings array',
      kind: 'schema_violation',
      hollowTest,
      blastRadius,
      telemetry,
    };
  }

  // Verdict Invariant 3 (Verdict Integrity): Must be explicitly 'ship' or 'block'.
  if (parsed.verdict !== 'ship' && parsed.verdict !== 'block') {
    return {
      verdict: 'error',
      model,
      prosecutionMode,
      findings: [],
      error: `invalid or missing prosecution verdict: ${parsed.verdict}`,
      kind: 'schema_violation',
      hollowTest,
      blastRadius,
      telemetry,
    };
  }

  // Verdict Invariant 1 (Strict Severity Gate): Critical or high finding forces block regardless of model verdict.
  const blocking = modelBlocking || hollowBlocking;
  const verdict = blocking ? 'block' : 'ship';
  return { verdict, model, prosecutionMode, findings, hollowTest, blastRadius, telemetry };
}

/** Findings that gate the merge (forwarded to the fix round). */
export function blockingFindings(findings) {
  return (Array.isArray(findings) ? findings : []).filter((f) => {
    const sev = normalizeFindingSeverity(f);
    return sev === 'critical' || sev === 'high';
  });
}
