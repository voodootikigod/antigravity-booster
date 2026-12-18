// Persistent Warm `agy acp` JSON-RPC 2.0 Daemon Pool (Wave 3).
//
// Maintains bounded read-only `agy acp` worker processes communicating over
// newline-delimited JSON-RPC 2.0 (`initialize`, `session/new`,
// `session/set_config_option`, `session/prompt`, `session/cancel`) so multi-lens
// reviews and prosecutors avoid cold-starting `agy --print` per lens.
//
// Degrades cleanly (`{ ok: false, fallback: true }`) when disabled
// (`AGB_ACP_POOL=0`) or when the `agy` binary cannot speak ACP.

import { spawn } from 'node:child_process';
import { resolveAgyBinary } from './plugin-paths.mjs';

const DEFAULT_MAX_WORKERS = 2;
const DEFAULT_INIT_TIMEOUT_MS = 10_000;
const DEFAULT_PROMPT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_UNCLOSED_SESSIONS = 8;
const KILL_GRACE_MS = 500;

/**
 * Return true unless `AGB_ACP_POOL` explicitly disables the warm ACP daemon pool.
 */
export function isAcpPoolEnabled(env = process.env) {
  const raw = String(env?.AGB_ACP_POOL ?? '').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}

function extractPromptText(result) {
  if (!result || typeof result !== 'object') return '';
  if (typeof result.text === 'string') return result.text;
  if (typeof result.output === 'string') return result.output;
  if (Array.isArray(result.content)) {
    return result.content
      .map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

class AcpWorker {
  constructor({ id, agyBin, cwd, env, initTimeoutMs, args }) {
    this.id = id;
    this.agyBin = agyBin;
    this.cwd = cwd;
    this.env = env;
    this.initTimeoutMs = initTimeoutMs;
    this.args = Array.isArray(args) ? args : ['acp'];
    this.child = null;
    this.busy = false;
    this.ready = false;
    this.closed = false;
    this.sessionId = null;
    this.currentModel = null;
    this.currentEffort = null;
    this.currentMode = null;
    this.activeTurn = null;
    this.nextReqId = 1;
    this.pending = new Map();
    this.buf = '';
    this.stderrBuf = '';
  }

  async start() {
    if (this.closed) throw new Error('ACP worker already closed');
    this.currentModel = null;
    this.currentEffort = null;
    this.currentMode = null;
    this.buf = '';
    const child = spawn(this.agyBin, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stdout.on('data', (chunk) => {
      this.buf += chunk.toString('utf8');
      let nl;
      while ((nl = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!msg || typeof msg !== 'object') continue;
        if (msg.id !== undefined && msg.method === undefined && this.pending.has(msg.id)) {
          const waiter = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(waiter.timer);
          if (msg.error) {
            const err = new Error(msg.error.message || `ACP error ${msg.error.code ?? ''}`.trim());
            if (typeof msg.error.code === 'number') err.code = msg.error.code;
            waiter.reject(err);
          } else {
            waiter.resolve(msg.result);
          }
        } else if (typeof msg.method === 'string' && msg.id === undefined) {
          const turn = this.activeTurn;
          if (
            msg.method === 'session/update' &&
            turn &&
            (!msg.params?.sessionId || msg.params.sessionId === turn.sessionId) &&
            msg.params?.update?.sessionUpdate === 'agent_message_chunk' &&
            typeof msg.params?.update?.content?.text === 'string'
          ) {
            turn.chunks.push(msg.params.update.content.text);
          }
        } else if (typeof msg.method === 'string' && msg.id !== undefined) {
          if (msg.method === 'session/request_permission') {
            const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
            const rejectOpt = options.find(
              (o) => o && typeof o.optionId === 'string' && typeof o.kind === 'string' && o.kind.startsWith('reject')
            );
            const outcome = rejectOpt
              ? { outcome: 'selected', optionId: rejectOpt.optionId }
              : { outcome: 'cancelled' };
            this.writeFrame({ jsonrpc: '2.0', id: msg.id, result: { outcome } });
          } else {
            this.writeFrame({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: 'Unsupported client method: ' + msg.method },
            });
          }
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      this.stderrBuf = (this.stderrBuf + chunk.toString('utf8')).slice(-2048);
    });

    const onTerminate = (reason) => {
      if (this.child !== child) return;
      child.stdout?.removeAllListeners('data');
      child.stderr?.removeAllListeners('data');
      this.ready = false;
      this.sessionId = null;
      this.child = null;
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
      }
      this.pending.clear();
    };

    child.once('error', (err) => onTerminate(`ACP spawn error: ${err.message}`));
    child.once('close', (code, signal) => {
      onTerminate(`ACP worker exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
    });

    const initRes = await this.sendRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'antigravity-booster', version: '2.0.0' },
        capabilities: { fs: { readTextFile: false, writeTextFile: false } },
      },
      this.initTimeoutMs
    );

    const sessionRes = await this.sendRequest(
      'session/new',
      { cwd: this.cwd, mcpServers: [] },
      this.initTimeoutMs
    );
    this.sessionId = sessionRes?.sessionId || `acp-${this.id}`;
    const caps = initRes?.agentCapabilities;
    this.canCloseSession = Boolean(caps?.sessionCapabilities?.close || caps?.session_capabilities?.close);
    this.promptCount = 0;
    this.ready = true;
    return initRes;
  }

  sendRequest(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this.child || this.child.killed || !this.child.stdin?.writable) {
        reject(new Error('ACP worker stdin unavailable'));
        return;
      }
      const id = this.nextReqId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  writeFrame(frame) {
    if (!this.child || this.child.killed || !this.child.stdin?.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch {}
  }

  sendNotification(method, params) {
    if (!this.child || this.child.killed || !this.child.stdin?.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {}
  }

  async ensureConfig({ model, effort, timeoutMs }) {
    if (this.currentMode !== 'plan') {
      await this.sendRequest(
        'session/set_config_option',
        { sessionId: this.sessionId, configId: 'mode', value: 'plan' },
        timeoutMs
      );
      this.currentMode = 'plan';
    }
    if (model && model !== this.currentModel) {
      await this.sendRequest(
        'session/set_config_option',
        { sessionId: this.sessionId, configId: 'model', value: model },
        timeoutMs
      );
      this.currentModel = model;
    }
    const normEffort = effort === 'max' ? 'xhigh' : effort;
    if (normEffort && normEffort !== this.currentEffort) {
      await this.sendRequest(
        'session/set_config_option',
        { sessionId: this.sessionId, configId: 'thought_level', value: normEffort },
        timeoutMs
      );
      this.currentEffort = normEffort;
    }
  }

  async runPrompt({ prompt, model = null, effort = null, timeoutMs = DEFAULT_PROMPT_TIMEOUT_MS }) {
    const setupTimeout = Math.min(timeoutMs, this.initTimeoutMs);
    if (this.promptCount >= 1) {
      if (this.canCloseSession && this.sessionId) {
        await this.sendRequest('session/close', { sessionId: this.sessionId }, setupTimeout).catch(() => {});
      }
      const sessionRes = await this.sendRequest('session/new', { cwd: this.cwd, mcpServers: [] }, setupTimeout);
      this.sessionId = sessionRes?.sessionId || `acp-${this.id}-${this.promptCount + 1}`;
      this.currentModel = null;
      this.currentEffort = null;
      this.currentMode = null;
    }
    this.promptCount += 1;
    await this.ensureConfig({ model, effort, timeoutMs: setupTimeout });
    const turn = { sessionId: this.sessionId, chunks: [] };
    this.activeTurn = turn;
    try {
      const res = await this.sendRequest(
        'session/prompt',
        {
          sessionId: this.sessionId,
          prompt: [{ type: 'text', text: String(prompt ?? '') }],
        },
        timeoutMs
      );
      const streamed = turn.chunks.join('');
      const output = streamed.length > 0 ? streamed : extractPromptText(res);
      const stopReason = res?.stopReason ?? 'end_turn';
      if (stopReason !== 'end_turn') {
        return {
          ok: false,
          fallback: true,
          error: `ACP prompt ended with stopReason '${stopReason}'`,
          output,
          usage: res?.usage ?? null,
          stopReason,
          model: this.currentModel ?? model,
          effort: this.currentEffort ?? effort,
          workerId: this.id,
          sessionId: this.sessionId,
        };
      }
      return {
        ok: true,
        output,
        usage: res?.usage ?? null,
        stopReason,
        model: this.currentModel ?? model,
        effort: this.currentEffort ?? effort,
        workerId: this.id,
        sessionId: this.sessionId,
      };
    } catch (err) {
      if (/timed out/i.test(err.message) && this.sessionId) {
        this.sendNotification('session/cancel', { sessionId: this.sessionId });
      }
      throw err;
    } finally {
      if (this.activeTurn === turn) this.activeTurn = null;
    }
  }

  async close() {
    this.closed = true;
    this.ready = false;
    const child = this.child;
    this.child = null;
    child?.stdout?.removeAllListeners('data');
    child?.stderr?.removeAllListeners('data');
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('ACP worker shutting down'));
    }
    this.pending.clear();
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        resolve();
      }, KILL_GRACE_MS);
      killTimer.unref?.();
      child.once('close', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        child.stdin?.end();
      } catch {}
      try {
        child.kill('SIGTERM');
      } catch {}
    });
  }
}

/**
 * Bounded pool of warm read-only `agy acp` JSON-RPC 2.0 workers.
 */
export class AcpReviewPool {
  constructor(opts = {}) {
    this.agyBin = opts.agyBin || opts.env?.AGB_AGY_BIN || resolveAgyBinary() || 'agy';
    this.cwd = opts.cwd || process.cwd();
    this.env = opts.env ? { ...opts.env } : { ...process.env };
    this.maxWorkers = Math.max(1, Math.min(8, Number(opts.maxWorkers) || DEFAULT_MAX_WORKERS));
    this.initTimeoutMs = Math.max(100, Number(opts.initTimeoutMs) || DEFAULT_INIT_TIMEOUT_MS);
    this.promptTimeoutMs = Math.max(100, Number(opts.promptTimeoutMs) || DEFAULT_PROMPT_TIMEOUT_MS);
    this.maxUnclosedSessions = Math.max(1, Number(opts.maxUnclosedSessions) || DEFAULT_MAX_UNCLOSED_SESSIONS);
    this.args = Array.isArray(opts.args) ? opts.args : ['acp'];
    this.workers = [];
    this.waitQueue = [];
    this.nextWorkerId = 1;
    this.shuttingDown = false;
  }

  stats() {
    return {
      maxWorkers: this.maxWorkers,
      activeWorkers: this.workers.filter((w) => w.ready).length,
      busyWorkers: this.workers.filter((w) => w.busy).length,
      queued: this.waitQueue.length,
    };
  }

  async acquireWorker() {
    if (this.shuttingDown) {
      throw new Error('ACP pool is shutting down');
    }
    const idle = this.workers.find((w) => !w.busy && w.ready && !w.closed);
    if (idle) {
      idle.busy = true;
      return idle;
    }
    // Prune dead workers before checking capacity
    this.workers = this.workers.filter((w) => !w.closed && (w.ready || w.busy));
    if (this.workers.length < this.maxWorkers) {
      const worker = new AcpWorker({
        id: this.nextWorkerId++,
        agyBin: this.agyBin,
        cwd: this.cwd,
        env: this.env,
        initTimeoutMs: this.initTimeoutMs,
        args: this.args,
      });
      worker.busy = true;
      this.workers.push(worker);
      try {
        await worker.start();
        return worker;
      } catch (err) {
        worker.busy = false;
        await worker.close();
        this.workers = this.workers.filter((w) => w !== worker);
        throw err;
      }
    }
    return new Promise((resolve, reject) => {
      this.waitQueue.push({ resolve, reject });
    });
  }

  releaseWorker(worker) {
    if (this.shuttingDown || !worker.ready || worker.closed) {
      worker.busy = false;
      this.workers = this.workers.filter((w) => w !== worker);
      if (this.waitQueue.length > 0 && !this.shuttingDown) {
        const next = this.waitQueue.shift();
        this.acquireWorker().then(next.resolve, next.reject);
      }
      return;
    }
    if (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next.resolve(worker);
      return;
    }
    worker.busy = false;
  }

  /**
   * Execute a read-only prompt on a warm ACP worker. Never throws; degrades with
   * `{ ok: false, fallback: true, error }` so callers can fall back to `runAgy`.
   */
  async prompt({ prompt, model = null, effort = null, timeoutMs } = {}) {
    if (!isAcpPoolEnabled(this.env)) {
      return { ok: false, fallback: true, error: 'ACP pool disabled via AGB_ACP_POOL=0' };
    }
    if (this.shuttingDown) {
      return { ok: false, fallback: true, error: 'ACP pool is shutting down' };
    }
    const effectiveTimeout = Math.max(50, Number(timeoutMs) || this.promptTimeoutMs);
    let worker;
    try {
      worker = await this.acquireWorker();
    } catch (err) {
      return {
        ok: false,
        fallback: true,
        error: err.message,
        ...(typeof err.code === 'number' ? { errorCode: err.code } : {}),
      };
    }
    const t0 = Date.now();
    try {
      const res = await worker.runPrompt({ prompt, model, effort, timeoutMs: effectiveTimeout });
      if (!worker.canCloseSession && worker.promptCount >= this.maxUnclosedSessions) {
        await worker.close();
        worker.busy = false;
        this.workers = this.workers.filter((w) => w !== worker);
        if (this.waitQueue.length > 0 && !this.shuttingDown) {
          const next = this.waitQueue.shift();
          this.acquireWorker().then(next.resolve, next.reject);
        }
      } else {
        this.releaseWorker(worker);
      }
      return { ...res, ms: Date.now() - t0 };
    } catch (err) {
      await worker.close();
      this.releaseWorker(worker);
      return {
        ok: false,
        fallback: true,
        error: err.message,
        ...(typeof err.code === 'number' ? { errorCode: err.code } : {}),
        ms: Date.now() - t0,
      };
    }
  }

  async shutdown() {
    this.shuttingDown = true;
    while (this.waitQueue.length > 0) {
      const waiter = this.waitQueue.shift();
      waiter.reject(new Error('ACP pool shutting down'));
    }
    const toClose = [...this.workers];
    this.workers = [];
    await Promise.all(toClose.map((w) => w.close()));
  }
}

export function createAcpReviewPool(opts = {}) {
  return new AcpReviewPool(opts);
}
