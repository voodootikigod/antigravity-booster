import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const IS_MAIN = process.argv[1] && (
  resolve(process.argv[1]) === fileURLToPath(import.meta.url) ||
  process.argv[1].endsWith('/mcp/server.mjs') ||
  process.argv[1].endsWith('/dist/mcp-server.mjs')
);

const activeProcesses = new Map();
const cancelledRequests = new Set();

function readPackageVersion() {
  try {
    return JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version;
  } catch (err) {
    logDiagnostic(`could not read package.json version: ${err.message}`);
    return 'unknown';
  }
}

// Resolution of the agb CLI entry point (spec §4.1):
// 1. Bundled (`dist/mcp-server.mjs`, built with --define:__AGB_BUNDLED__=true):
//    the sibling bundle `dist/agb.mjs` in the same staged plugin directory.
// 2. Source checkout (`mcp/server.mjs`): the repository's `bin/agb.mjs`.
// 3. Otherwise fall back to an `agb` on PATH.
const IS_BUNDLED = typeof __AGB_BUNDLED__ !== 'undefined' && __AGB_BUNDLED__ === true;

export function resolveAgbEntry(dir = __dirname, bundled = IS_BUNDLED) {
  const candidate = bundled ? join(dir, 'agb.mjs') : join(dir, '..', 'bin', 'agb.mjs');
  if (bundled || existsSync(candidate)) return { cmd: process.execPath, args: [candidate] };
  return { cmd: 'agb', args: [] };
}

const { cmd: agbCmd, args: baseArgs } = resolveAgbEntry();

/** Diagnostics go to stderr only: stdout is reserved for JSON-RPC traffic. */
function logDiagnostic(message) {
  try {
    process.stderr.write(`[agb-mcp] ${message}\n`);
  } catch {}
}

const TOOLS = [
  {
    name: 'agb_shape',
    description: 'Pre-analyze a structured spec or brain plan for DAG validity, scope overlaps, rails, and static import coupling before agb plan',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'string', description: 'Path to spec.md or brain conversation ID/prefix' },
        repo: { type: 'string', description: 'Absolute path to the target repository' },
        syncBrain: { type: 'boolean', description: 'Sync formatted plan artifact to .booster/agb_plan_artifact.md and active brain session' },
        maxTicketScope: { type: 'number', description: 'Maximum recommended file scope per ticket before emitting a scope warning (default 12)' },
        strict: { type: 'boolean', description: 'Fail closed on coupling or scope warnings' }
      },
      required: ['spec', 'repo']
    }
  },
  {
    name: 'agb_plan',
    description: 'Compile an Antigravity brain plan or spec file into plan.json',
    inputSchema: {
      type: 'object',
      properties: {
        spec: { type: 'string', description: 'Brain ID, prefix, or spec.md path to compile' },
        repo: { type: 'string', description: 'Absolute path to the target repository' },
        estimate: { type: 'boolean', description: 'Forecast wave-by-wave quota burn without writing plan.json or running Stage B LLM gates' },
        out: { type: 'string', description: 'Custom output file path (default plan.json)' },
        force: { type: 'boolean', description: 'Force overwrite the output file if it exists' },
        decompose: { type: 'boolean', description: 'Automatically split wide tickets exceeding maxTicketScope' },
        maxTicketScope: { type: 'number', description: 'Maximum files per ticket when decompose is enabled (default 3)' },
        noFastPath: { type: 'boolean', description: 'Disable zero-LLM structured Markdown fast-path and force LLM conversion' },
        noColdstart: { type: 'boolean', description: 'Skip coldstart plan gate' },
        noParallax: { type: 'boolean', description: 'Skip parallax spec ambiguity check' },
        noPremortem: { type: 'boolean', description: 'Skip premortem advisory risk gate' },
        emitWorkflow: { type: 'string', description: 'Optional output path for compiled run_workflow Python script' }
      },
      required: ['spec', 'repo']
    }
  },
  {
    name: 'agb_distill',
    description: 'Scan repository review and prosecution logs for recurring finding patterns and stage or apply learned ADLC defenses',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Path to target repository' },
        apply: { type: 'boolean', description: 'Write compacted defenses to .agents/rules/adlc-learned.md' },
        compileChecks: { type: 'boolean', description: 'Compile recurring findings into declarative .adlc/learned-checks.json invariants' }
      },
      required: ['repo']
    }
  },
  {
    name: 'agb_run',
    description: 'Execute a compiled ticket DAG plan.json',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Path to plan.json file' },
        concurrency: {
          type: 'integer',
          minimum: 1,
          description: 'Optional maximum concurrent workers cap (-c <n>)'
        },
        resume: {
          type: 'boolean',
          description: 'Resume from previously merged tickets'
        },
        resetRescue: {
          type: 'boolean',
          description: 'Clear active or preserved rescue locks before running'
        }
      },
      required: ['plan']
    }
  },
  {
    name: 'agb_preflight',
    description: 'Run plan-level coldstart probes and forecast scope overlaps',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Path to plan.json file' },
        noColdstart: { type: 'boolean', description: 'Skip coldstart plan gate' },
        forceColdstart: { type: 'boolean', description: 'Ignore cached coldstart provenance hashes and re-run coldstart probes' }
      },
      required: ['plan']
    }
  },
  {
    name: 'agb_status',
    description: 'Get execution status of a booster run in the target repository',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Path to target repository' },
        json: { type: 'boolean', description: 'Emit machine-readable JSON status output' },
        compact: { type: 'boolean', description: 'Emit compact phase-count summary' }
      },
      required: ['repo']
    }
  },
  {
    name: 'agb_doctor',
    description: 'Run diagnostic health check for tools, auth, and sandbox setup',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Optional path to target repository' },
        fix: { type: 'boolean', description: 'Automatically repair missing .adlc store, .gitignore, or companion plugin' }
      }
    }
  },
  {
    name: 'agb_init',
    description: 'Initialize a target repository for ADLC and Antigravity Booster (.adlc/config.json, specs/feature-template.md, .gitignore)',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Path to target repository' },
        withCodegraph: { type: 'boolean', description: 'Add .codegraph/ to .gitignore, run codegraph init if available, and enable accelerators.codegraph in .adlc/config.json' },
        decisionProvider: {
          type: 'string',
          enum: ['jev', 'gemini-decisions', 'kev'],
          description: 'Configure opt-in System-1 decision engine provider in .adlc/config.json'
        }
      },
      required: ['repo']
    }
  },
  {
    name: 'agb_review',
    description: 'Deploy a read-only fleet of models to audit changes or a plan specification',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Path to target repository' },
        ref: { type: 'string', description: 'Optional diff reference range (e.g. main...HEAD)' },
        plan: { type: 'string', description: 'Optional spec.md path to run 5-lens Plan ARL instead of diff review' },
        loop: { type: 'boolean', description: 'Run iterative Plan ARL up to 3 rounds' },
        fiveLens: { type: 'boolean', description: 'Run 5-lens Code ARL (Correctness, Simplicity, Security, Evidence, Anti-Slop)' },
        arbiter: { type: 'boolean', description: 'Enable neutral arbiter triage (default true; pass false for --no-arbiter)' },
        thorough: { type: 'boolean', description: 'Enable multi-dry convergence over static diffs' },
        dryRounds: { type: 'integer', minimum: 1, description: 'Consecutive dry rounds required for convergence' },
        seamsOnly: { type: 'boolean', description: 'Review cross-ticket integration seams only' },
        planFile: { type: 'string', description: 'Optional path to plan.json used to load ticketScopes for seamsOnly review' },
        delta: { type: 'string', description: 'Base git ref for delta fix-round review' },
        priorFindings: { type: 'string', description: 'Optional path to persisted prior findings JSON file' },
        codegraph: { type: 'boolean', description: 'Enable CodeGraph context slicing (default true; pass false for --no-codegraph)' },
        decisionEngine: { type: 'boolean', description: 'Enable System-1 decision engine (default true; pass false for --no-decision-engine)' }
      },
      required: ['repo']
    }
  },
  {
    name: 'agb_accept',
    description: 'Emit candidate diff hunks, external-caller blast radius, and gate manifest evidence as JSON for ADLC P6 sign-off',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Optional path to target repository (defaults to cwd)' },
        base: { type: 'string', description: 'Optional git base ref (defaults to HEAD)' }
      }
    }
  },
  {
    name: 'agb_holdout',
    description: 'List metadata, execute sanitized P5 checks, or clean sealed Dark-Factory holdout scenarios',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'run', 'clean'],
          description: 'Holdout operation to perform'
        },
        repo: { type: 'string', description: 'Path to target repository' },
        ticketId: { type: 'string', description: 'Optional ticket ID filter' },
        runId: { type: 'string', description: 'Optional run ID filter' }
      },
      required: ['action', 'repo']
    }
  }
];

function requireNonFlagString(args, key) {
  const val = args?.[key];
  if (typeof val !== 'string' || !val.trim()) {
    return { ok: false, error: `Invalid or missing string parameter '${key}'` };
  }
  const trimmed = val.trim();
  if (trimmed.startsWith('-')) {
    return { ok: false, error: `Parameter '${key}' must not start with '-'` };
  }
  return { ok: true, value: trimmed };
}

function sendResult(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

function handleCancelNotification(params) {
  const targetId = params?.id;
  if (targetId !== undefined && activeProcesses.has(targetId)) {
    cancelledRequests.add(targetId);
    try {
      activeProcesses.get(targetId).kill('SIGTERM');
    } catch (e) {
      logDiagnostic(`cancel ${targetId}: ${e.message}`);
    }
  }
}

function cleanup() {
  for (const [id, child] of activeProcesses.entries()) {
    try {
      child.kill('SIGTERM');
    } catch (e) {
      logDiagnostic(`cleanup ${id}: ${e.message}`);
    }
  }
  activeProcesses.clear();
}

function buildCliArgs(name, args = {}) {
  let targetCwd = null;
  const cliArgs = [...baseArgs];

  if (name === 'agb_shape') {
    const specCheck = requireNonFlagString(args, 'spec');
    if (!specCheck.ok) return { error: specCheck.error };
    const repoCheck = requireNonFlagString(args, 'repo');
    if (!repoCheck.ok) return { error: repoCheck.error };
    targetCwd = resolve(repoCheck.value);
    cliArgs.push('shape', specCheck.value, targetCwd, '--analyze', '--json');
    if (args.syncBrain) cliArgs.push('--sync-brain');
    if (typeof args.maxTicketScope === 'number' && Number.isFinite(args.maxTicketScope) && args.maxTicketScope > 0) {
      cliArgs.push('--max-ticket-scope', String(Math.floor(args.maxTicketScope)));
    }
    if (args.strict) cliArgs.push('--strict');
  } else if (name === 'agb_plan') {
    const specCheck = requireNonFlagString(args, 'spec');
    if (!specCheck.ok) return { error: specCheck.error };
    const repoCheck = requireNonFlagString(args, 'repo');
    if (!repoCheck.ok) return { error: repoCheck.error };
    targetCwd = resolve(repoCheck.value);
    cliArgs.push('plan', specCheck.value, targetCwd, '--json');
    if (args.estimate) cliArgs.push('--estimate');
    if (args.out !== undefined) {
      const outCheck = requireNonFlagString(args, 'out');
      if (!outCheck.ok) return { error: outCheck.error };
      cliArgs.push('--out', outCheck.value);
    }
    if (args.force) cliArgs.push('--force');
    if (args.decompose) cliArgs.push('--decompose');
    if (typeof args.maxTicketScope === 'number' && Number.isFinite(args.maxTicketScope) && args.maxTicketScope > 0) {
      cliArgs.push('--max-ticket-scope', String(Math.floor(args.maxTicketScope)));
    }
    if (args.noFastPath) cliArgs.push('--no-fast-path');
    if (args.noColdstart) cliArgs.push('--no-coldstart');
    if (args.noParallax) cliArgs.push('--no-parallax');
    if (args.noPremortem) cliArgs.push('--no-premortem');
    if (args.emitWorkflow !== undefined) {
      const wfCheck = requireNonFlagString(args, 'emitWorkflow');
      if (!wfCheck.ok) return { error: wfCheck.error };
      cliArgs.push('--emit-workflow', wfCheck.value);
    }
  } else if (name === 'agb_distill') {
    const repoCheck = requireNonFlagString(args, 'repo');
    if (!repoCheck.ok) return { error: repoCheck.error };
    targetCwd = resolve(repoCheck.value);
    cliArgs.push('distill', targetCwd, '--json');
    if (args.apply) cliArgs.push('--apply');
    if (args.compileChecks) cliArgs.push('--compile-checks');
  } else if (name === 'agb_run') {
    const planCheck = requireNonFlagString(args, 'plan');
    if (!planCheck.ok) return { error: planCheck.error };
    const planPath = resolve(planCheck.value);
    targetCwd = dirname(planPath);
    cliArgs.push('run', planPath);
    if (args.concurrency !== undefined) {
      if (!Number.isInteger(args.concurrency) || args.concurrency < 1) {
        return { error: `Invalid concurrency '${String(args.concurrency)}': must be an integer >= 1` };
      }
      cliArgs.push('-c', String(args.concurrency));
    }
    if (args.resume) cliArgs.push('--resume');
    if (args.resetRescue) cliArgs.push('--reset-rescue');
  } else if (name === 'agb_preflight') {
    const planCheck = requireNonFlagString(args, 'plan');
    if (!planCheck.ok) return { error: planCheck.error };
    const planPath = resolve(planCheck.value);
    targetCwd = dirname(planPath);
    cliArgs.push('preflight', planPath);
    if (args.noColdstart) cliArgs.push('--no-coldstart');
    if (args.forceColdstart) cliArgs.push('--force-coldstart');
  } else if (name === 'agb_status') {
    const repoCheck = requireNonFlagString(args, 'repo');
    if (!repoCheck.ok) return { error: repoCheck.error };
    targetCwd = resolve(repoCheck.value);
    cliArgs.push('status', targetCwd);
    if (args.json) cliArgs.push('--json');
    if (args.compact) cliArgs.push('--compact');
  } else if (name === 'agb_doctor') {
    cliArgs.push('doctor');
    if (args.repo !== undefined) {
      const repoCheck = requireNonFlagString(args, 'repo');
      if (!repoCheck.ok) return { error: repoCheck.error };
      targetCwd = resolve(repoCheck.value);
      if (!existsSync(targetCwd)) {
        return { error: `Repository path does not exist: ${targetCwd}` };
      }
      cliArgs.push(targetCwd);
    }
    if (args.fix) cliArgs.push('--fix');
  } else if (name === 'agb_init') {
    const repoCheck = requireNonFlagString(args, 'repo');
    if (!repoCheck.ok) return { error: repoCheck.error };
    targetCwd = resolve(repoCheck.value);
    cliArgs.push('init', targetCwd);
    if (args.withCodegraph) cliArgs.push('--with-codegraph');
    if (args.decisionProvider !== undefined) {
      const dpCheck = requireNonFlagString(args, 'decisionProvider');
      if (!dpCheck.ok || !['jev', 'gemini-decisions', 'kev'].includes(dpCheck.value)) {
        return { error: `Invalid decisionProvider '${String(args.decisionProvider)}'` };
      }
      cliArgs.push('--decision-provider', dpCheck.value);
    }
  } else if (name === 'agb_review') {
    const repoCheck = requireNonFlagString(args, 'repo');
    if (!repoCheck.ok) return { error: repoCheck.error };
    targetCwd = resolve(repoCheck.value);
    cliArgs.push('review', targetCwd);
    if (args.ref !== undefined) {
      const refCheck = requireNonFlagString(args, 'ref');
      if (!refCheck.ok) return { error: refCheck.error };
      cliArgs.push(refCheck.value);
    }
    if (args.plan !== undefined) {
      const planCheck = requireNonFlagString(args, 'plan');
      if (!planCheck.ok) return { error: planCheck.error };
      cliArgs.push('--plan', planCheck.value);
    }
    if (args.loop) cliArgs.push('--loop');
    if (args.fiveLens) cliArgs.push('--five-lens');
    if (args.arbiter === false || args.noArbiter === true) cliArgs.push('--no-arbiter');
    if (args.thorough) cliArgs.push('--thorough');
    if (Number.isInteger(args.dryRounds) && args.dryRounds > 0) cliArgs.push('--dry-rounds', String(args.dryRounds));
    if (args.seamsOnly) cliArgs.push('--seams-only');
    if (args.planFile !== undefined) {
      const pfCheck = requireNonFlagString(args, 'planFile');
      if (!pfCheck.ok) return { error: pfCheck.error };
      cliArgs.push('--plan-file', resolve(targetCwd, pfCheck.value));
    }
    if (args.delta !== undefined) {
      const dCheck = requireNonFlagString(args, 'delta');
      if (!dCheck.ok) return { error: dCheck.error };
      cliArgs.push('--delta', dCheck.value);
    }
    if (args.priorFindings !== undefined) {
      const priorCheck = requireNonFlagString(args, 'priorFindings');
      if (!priorCheck.ok) return { error: priorCheck.error };
      cliArgs.push('--prior-findings', resolve(targetCwd, priorCheck.value));
    }
    if (args.codegraph === false || args.noCodegraph === true) cliArgs.push('--no-codegraph');
    if (args.decisionEngine === false || args.noDecisionEngine === true) cliArgs.push('--no-decision-engine');
    cliArgs.push('--json');
  } else if (name === 'agb_accept') {
    targetCwd = args.repo ? resolve(String(args.repo)) : process.cwd();
    cliArgs.push('accept', targetCwd, '--json');
    if (args.base !== undefined) {
      const baseCheck = requireNonFlagString(args, 'base');
      if (!baseCheck.ok) return { error: baseCheck.error };
      cliArgs.push('--base', baseCheck.value);
    }
  } else if (name === 'agb_holdout') {
    const actionCheck = requireNonFlagString(args, 'action');
    if (!actionCheck.ok || !['list', 'run', 'clean'].includes(actionCheck.value)) {
      return { error: `Invalid holdout action '${String(args.action)}'` };
    }
    const repoCheck = requireNonFlagString(args, 'repo');
    if (!repoCheck.ok) return { error: repoCheck.error };
    targetCwd = resolve(repoCheck.value);
    cliArgs.push('holdout', actionCheck.value, targetCwd, '--json');
    if (args.ticketId !== undefined) {
      const tCheck = requireNonFlagString(args, 'ticketId');
      if (!tCheck.ok) return { error: tCheck.error };
      cliArgs.push('--ticket', tCheck.value);
    }
    if (args.runId !== undefined) {
      const rCheck = requireNonFlagString(args, 'runId');
      if (!rCheck.ok) return { error: rCheck.error };
      cliArgs.push('--run-id', rCheck.value);
    }
  } else {
    return { error: `Unknown tool: ${name}` };
  }

  return { cliArgs, targetCwd };
}

async function handleRequest(request) {
  const { id, method, params } = request;

  if (method === 'initialize') {
    sendResult(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: {
        name: 'antigravity-booster-mcp',
        version: readPackageVersion()
      }
    });
    return;
  }

  if (method === 'ping') {
    sendResult(id, {});
    return;
  }

  if (method === 'tools/list') {
    sendResult(id, { tools: TOOLS });
    return;
  }

  if (method !== 'tools/call') {
    sendError(id, -32601, `Method not found: ${method}`);
    return;
  }

  const name = params?.name;
  const args = params?.arguments ?? {};
  const built = buildCliArgs(name, args);
  if (built.error) {
    sendError(id, -32602, built.error);
    return;
  }

  try {
    const spawnOpts = {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(built.targetCwd ? { cwd: built.targetCwd } : {}),
    };
    const child = spawn(agbCmd, built.cliArgs, spawnOpts);
    activeProcesses.set(id, child);

    let stdout = '';
    let stderr = '';
    let responded = false;

    child.stdout.on('data', (data) => { stdout += data; });
    child.stderr.on('data', (data) => { stderr += data; });

    child.on('close', (code) => {
      activeProcesses.delete(id);
      if (responded) return;
      responded = true;
      if (cancelledRequests.has(id)) {
        cancelledRequests.delete(id);
        sendError(id, -32800, 'Request cancelled');
        return;
      }
      const output = stdout.trim() + (stderr ? '\nStderr:\n' + stderr.trim() : '');
      const text = output || (code === 0 ? 'Executed successfully' : `Command failed with exit code ${code}`);
      sendResult(id, {
        content: [{ type: 'text', text }],
        isError: code !== 0,
      });
    });

    child.on('error', (err) => {
      activeProcesses.delete(id);
      if (responded) return;
      responded = true;
      if (cancelledRequests.has(id)) cancelledRequests.delete(id);
      sendResult(id, {
        content: [{ type: 'text', text: `Failed to execute: ${err.message}` }],
        isError: true,
      });
    });
  } catch (err) {
    sendResult(id, {
      content: [{ type: 'text', text: `Spawn error: ${err.message}` }],
      isError: true,
    });
  }
}

if (IS_MAIN) {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    try {
      const request = JSON.parse(line);
      if (request.jsonrpc !== '2.0') {
        sendError(request.id, -32600, 'Invalid Request');
        return;
      }
      if (request.method === 'notifications/cancelled' || request.method === '$/cancel') {
        handleCancelNotification({ id: request.params?.requestId ?? request.params?.id });
        return;
      }
      if (request.id === undefined || request.id === null) {
        return;
      }
      await handleRequest(request);
    } catch (err) {
      logDiagnostic(`parse error: ${err.message}`);
      sendError(null, -32700, `Parse error: ${err.message}`);
    }
  });
  rl.on('close', () => { cleanup(); process.exit(0); });
  process.on('uncaughtException', (err) => logDiagnostic(`uncaught exception: ${err?.stack || err}`));
  process.on('unhandledRejection', (err) => logDiagnostic(`unhandled rejection: ${err?.stack || err}`));
  process.on('exit', cleanup);
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });
}
