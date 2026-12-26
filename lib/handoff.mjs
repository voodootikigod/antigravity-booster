// Interactive Single-Ticket P5/P6 Gate (`agb handoff <ticket-id>` / `/agb-handoff`).
//
// Designed for Antigravity IDE, the 7 IDE Extensions (VS Code, JetBrains, Zed, etc.),
// CLI sessions, and Cloud VMs where an engineer implements a single ticket interactively:
//   1. Runs deterministic `runGateTicket` (scope, rails-guard, sandboxed tests, learned
//      checks, hollow-test, gate-manifest).
//   2. Runs single-diff cross-model `prosecute()` when `agy` + quota are available, or
//      degrades cleanly to a structured `prosecutorPrompt` in `--prompt-only` / zero-`agy`
//      mode (unless `requireProsecutor: true`, which fails closed).
//   3. Builds a targeted P6 sign-off dossier (`formatHandoffMarkdown` + optional `--html`).

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildAcceptanceDossier,
  formatUntrackedCandidateDiff,
} from './accept.mjs';
import { resolveTicket } from './active-rails.mjs';
import { createReadonlyRuntimeScratch, PROSECUTION_VERDICT_SCHEMA, resolveUserHome } from './agy.mjs';
import { prosecutionPrompt } from './charters.mjs';
import { resolveNullHooksPath, runGateTicket } from './gate-ticket.mjs';
import { PROSECUTORS } from './models.mjs';
import { resolveAgyBinary } from './plugin-paths.mjs';
import { PoolSet } from './pools.mjs';
import { prosecute } from './prosecute.mjs';
import { isDirectLlmAvailable } from './direct-llm.mjs';
import { sanitizedGitEnv } from './run-integrity.mjs';
import { recordGate } from './scheduler-verify.mjs';
import { forceRemoveTree } from './worktrees.mjs';

function readCandidateDiff(candidateDir, baseRefSha, changedPaths = []) {
  const hasScopedPaths = Array.isArray(changedPaths);
  const trackedDiff =
    hasScopedPaths && changedPaths.length === 0
      ? ''
      : execFileSync(
          'git',
          [
            '--no-replace-objects',
            '--no-pager',
            ...(hasScopedPaths ? ['--literal-pathspecs'] : []),
            '-c',
            `core.hooksPath=${resolveNullHooksPath()}`,
            '-c',
            'core.fsmonitor=',
            '-c',
            'diff.external=',
            '-c',
            'submodule.recurse=no',
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            '--no-color',
            '--src-prefix=a/',
            '--dst-prefix=b/',
            '--end-of-options',
            baseRefSha,
            ...(hasScopedPaths ? ['--', ...changedPaths] : []),
          ],
          {
            cwd: candidateDir,
            encoding: 'utf8',
            env: { ...sanitizedGitEnv(), GIT_NO_REPLACE_OBJECTS: 'yes' },
            maxBuffer: 32 * 1024 * 1024,
          },
        );
  const untrackedDiff = formatUntrackedCandidateDiff(candidateDir, changedPaths);
  if (!untrackedDiff) return trackedDiff;
  return `${trackedDiff}${trackedDiff && !trackedDiff.endsWith('\n') ? '\n' : ''}${untrackedDiff}`;
}

/**
 * Format a concise Markdown P5/P6 handoff summary suitable for IDE chat and PR descriptions.
 */
export function formatHandoffMarkdown(handoff = {}) {
  const status = handoff.ok ? 'READY FOR P6 HANDOFF' : `BLOCKED (${handoff.stage || 'failed'})`;
  const lines = [
    `# ADLC Ticket Handoff — \`${handoff.ticketId || 'unknown'}\``,
    '',
    `- **Status:** ${status}`,
  ];
  if (handoff.ticketTitle) {
    lines.push(`- **Title:** ${handoff.ticketTitle}`);
  }
  if (handoff.baseRefSha) {
    lines.push(`- **Base SHA:** \`${String(handoff.baseRefSha).slice(0, 12)}\``);
  }
  if (Array.isArray(handoff.changedPaths)) {
    lines.push(`- **Changed Files (${handoff.changedPaths.length}):** ${handoff.changedPaths.map((p) => `\`${p}\``).join(', ') || '_none_'}`);
  }
  if (handoff.prosecution) {
    const p = handoff.prosecution;
    lines.push(
      `- **Prosecution:** \`${p.mode || 'skipped'}\` — verdict=\`${p.verdict || 'n/a'}\`${p.model ? ` (model: \`${p.model}\`)` : ''}`
    );
  }
  if (handoff.error) {
    lines.push(`- **Error:** ${handoff.error}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Run the end-to-end single-ticket ADLC P5+P6 handoff pipeline.
 */
export async function runTicketHandoff(repo, ticketId, opts = {}) {
  const {
    base = 'HEAD',
    worktree = null,
    testCmd = 'npm test',
    buildCmd = null,
    skipHollow = false,
    autocommit = Boolean(worktree),
    prosecute: enableProsecute = true,
    promptOnly = false,
    requireProsecutor = false,
    builderModel = PROSECUTORS.claude,
    sandbox,
    adlcBin,
    recordManifest = true,
    agyBin,
    env = process.env,
  } = opts;

  const isBundled = typeof __AGB_BUNDLED__ !== 'undefined' && Boolean(__AGB_BUNDLED__);
  const effectiveEnv = env ? { ...process.env, ...env } : process.env;
  const userHome = resolveUserHome({ env: effectiveEnv, bundled: isBundled });

  let preGateTicket = null;
  try {
    const preRealRepo = realpathSync(resolve(repo ?? process.cwd()));
    const preFound = resolveTicket(preRealRepo, ticketId);
    if (preFound.ok) preGateTicket = structuredClone(preFound.ticket);
  } catch {}

  const gateResult = await runGateTicket(repo, ticketId, {
    base,
    worktree,
    testCmd,
    buildCmd,
    skipHollow,
    autocommit,
    sandbox,
    adlcBin,
    recordManifest,
    env: effectiveEnv,
  });

  if (!gateResult.ok) {
    return {
      ok: false,
      stage: 'gate-ticket',
      ticketId,
      baseRefSha: gateResult.baseRefSha ?? null,
      changedPaths: gateResult.changedPaths ?? [],
      error: gateResult.error,
      gateResult,
      prosecution: null,
      dossier: null,
    };
  }

  const realRepo = realpathSync(resolve(repo ?? process.cwd()));
  const candidateDir = worktree ? realpathSync(resolve(worktree)) : realRepo;
  const ticket =
    preGateTicket ??
    (() => {
      const found = resolveTicket(realRepo, ticketId);
      return found.ok ? found.ticket : { id: ticketId, title: ticketId, scope: gateResult.changedPaths };
    })();
  const diffText = readCandidateDiff(candidateDir, gateResult.baseRefSha, gateResult.changedPaths);
  const seed = randomBytes(16).toString('hex');

  let prosecution = { ok: true, mode: 'skipped', verdict: 'skipped', model: null };

  if (enableProsecute) {
    const hollowForPrompt = gateResult.stages.hollowTest?.skipped ? null : gateResult.stages.hollowTest;
    const promptText = prosecutionPrompt(ticket, diffText, undefined, hollowForPrompt, { seed });
    if (promptOnly) {
      prosecution = {
        ok: true,
        mode: 'prompt-only',
        verdict: 'pending_in_harness',
        model: PROSECUTORS.gemini,
        schema: PROSECUTION_VERDICT_SCHEMA,
        prompt: promptText,
      };
    } else {
      // Bundled CLI builds ignore per-call opts.env.AGB_AGY_BIN overrides while honoring host process.env.AGB_AGY_BIN
      // (matching lib/pools.mjs; effectiveEnv already inherits process.env unless explicitly overridden).
      const envAgyBin = isBundled ? process.env.AGB_AGY_BIN : effectiveEnv.AGB_AGY_BIN;
      const effectiveAgyBin = agyBin ?? (envAgyBin || resolveAgyBinary(userHome) || 'agy');
      const hasCustomBin = Boolean(agyBin || envAgyBin);
      const pools = new PoolSet(undefined, { repo: realRepo });
      const quotaRes = await pools.refreshQuota(effectiveAgyBin, {
        allowStatusCache: !hasCustomBin,
        env: effectiveEnv,
      });

      if (!quotaRes.ok) {
        const directInfo = isDirectLlmAvailable({
          model: PROSECUTORS.gemini,
          builderModel,
          env: effectiveEnv,
        });
        let directHandled = false;
        if (directInfo.available) {
          let prosRes;
          try {
            prosRes = await prosecute({
              ticket,
              diff: diffText,
              model: PROSECUTORS.gemini,
              builderModel,
              cwd: realRepo,
              bin: effectiveAgyBin,
              env: { ...effectiveEnv, AGB_DIRECT_LLM: '1' },
              worktree: null,
              rootRepo: realRepo,
              testCmd,
              base: gateResult.baseRefSha,
              adlcBin,
              changedFiles: gateResult.changedPaths,
              hollowTest: hollowForPrompt ?? { ok: true, total: 0, killed: 0, survived: 0, mutants: [] },
              shortCircuitHollowTest: false,
            });
          } catch (err) {
            prosRes = { verdict: 'error', error: err?.message ?? String(err) };
          }
          if (prosRes.verdict === 'ship' || prosRes.verdict === 'block') {
            directHandled = true;
            const passedPros = prosRes.verdict === 'ship';
            prosecution = {
              ok: passedPros,
              mode: 'direct-https',
              verdict: prosRes.verdict,
              model: directInfo.directModel ?? prosRes.model ?? PROSECUTORS.gemini,
              findings: prosRes.findings ?? [],
            };
            if (passedPros && recordManifest) {
              await recordGate({
                repo: realRepo,
                gateName: 'prosecute',
                ticketId,
                data: { verdict: 'ship', model: prosecution.model, mode: prosecution.mode },
                adlcBin,
                env: effectiveEnv,
              });
            }
            if (!passedPros) {
              const dossier = buildAcceptanceDossier({
                repo: candidateDir,
                controlRepo: realRepo,
                base: gateResult.baseRefSha,
                changedPaths: gateResult.changedPaths,
              });
              return {
                ok: false,
                stage: 'prosecute',
                ticketId,
                ticketTitle: ticket.title ?? null,
                baseRefSha: gateResult.baseRefSha,
                changedPaths: gateResult.changedPaths,
                error: `Prosecutor returned verdict '${prosRes.verdict}' (${(prosRes.findings ?? []).length} finding(s))`,
                gateResult,
                prosecution,
                dossier,
              };
            }
          }
        }
        if (!directHandled) {
          if (requireProsecutor) {
            return {
              ok: false,
              stage: 'prosecute_unavailable',
              ticketId,
              ticketTitle: ticket.title ?? null,
              baseRefSha: gateResult.baseRefSha,
              changedPaths: gateResult.changedPaths,
              error: `Prosecutor unavailable (${quotaRes.error}) and --require-prosecutor was specified`,
              gateResult,
              prosecution: null,
              dossier: null,
            };
          }
          prosecution = {
            ok: true,
            mode: 'prompt-only-fallback',
            verdict: 'pending_in_harness',
            reason: quotaRes.error,
            model: PROSECUTORS.gemini,
            schema: PROSECUTION_VERDICT_SCHEMA,
            prompt: promptText,
          };
        }
      } else {
        const prosModel = pools.prosecutorFor(builderModel) ?? PROSECUTORS.gemini;
        let prosecuteScratch = null;
        let prosRes;
        try {
          prosecuteScratch = createReadonlyRuntimeScratch('agb-handoff-prosecute-', userHome);
          prosRes = await prosecute({
            ticket,
            diff: diffText,
            model: prosModel,
            builderModel,
            cwd: prosecuteScratch,
            bin: effectiveAgyBin,
            env: effectiveEnv,
            worktree: null,
            rootRepo: realRepo,
            testCmd,
            base: gateResult.baseRefSha,
            adlcBin,
            changedFiles: gateResult.changedPaths,
            hollowTest: hollowForPrompt ?? { ok: true, total: 0, killed: 0, survived: 0, mutants: [] },
            shortCircuitHollowTest: false,
          });
        } catch (err) {
          prosRes = {
            verdict: 'error',
            model: prosModel,
            prosecutionMode: 'cross-family',
            findings: [],
            error: err?.message ?? String(err),
          };
        } finally {
          try {
            forceRemoveTree(prosecuteScratch);
          } catch {}
        }
        const passedPros = prosRes.verdict === 'ship';
        prosecution = {
          ok: passedPros,
          mode: prosRes.prosecutionMode || 'cross-family',
          verdict: prosRes.verdict,
          model: prosRes.model ?? prosModel,
          findings: prosRes.findings ?? [],
        };
        if (passedPros && recordManifest) {
          await recordGate({
            repo: realRepo,
            gateName: 'prosecute',
            ticketId,
            data: { verdict: 'ship', model: prosecution.model, mode: prosecution.mode },
            adlcBin,
            env: effectiveEnv,
          });
        }
        if (!passedPros) {
          const dossier = buildAcceptanceDossier({
            repo: candidateDir,
            controlRepo: realRepo,
            base: gateResult.baseRefSha,
            changedPaths: gateResult.changedPaths,
          });
          return {
            ok: false,
            stage: 'prosecute',
            ticketId,
            ticketTitle: ticket.title ?? null,
            baseRefSha: gateResult.baseRefSha,
            changedPaths: gateResult.changedPaths,
            error: `Prosecutor returned verdict '${prosRes.verdict}' (${(prosRes.findings ?? []).length} finding(s))`,
            gateResult,
            prosecution,
            dossier,
          };
        }
      }
    }
  }

  const dossier = buildAcceptanceDossier({
    repo: candidateDir,
    controlRepo: realRepo,
    base: gateResult.baseRefSha,
    changedPaths: gateResult.changedPaths,
  });

  return {
    ok: true,
    stage: 'complete',
    ticketId,
    ticketTitle: ticket.title ?? null,
    baseRefSha: gateResult.baseRefSha,
    changedPaths: gateResult.changedPaths,
    gateResult,
    prosecution,
    dossier,
  };
}
