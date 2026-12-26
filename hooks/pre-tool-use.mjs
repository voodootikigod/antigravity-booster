// agb unified PreToolUse policy guard — entry point.
//
// Invoked by bin/hook-runner.sh (never directly by agy). Reads one JSON
// payload on stdin and prints at most one line: {"decision":"deny"|"ask",
// "reason":...}. Empty stdout means neutral pass-through. It never prints
// `allow` (Appendix A D7). Any internal failure exits non-zero with empty
// stdout so the runner applies its fail-safe table; the 7 s ceiling does the
// same (Appendix A.4 item 13). Evaluation is synchronous, so the ceiling can
// only fire between I/O turns; a stalled synchronous filesystem read is
// bounded by hook-runner.sh's 9 s watchdog instead.
import { AGY_CONTROL_TOOLS, PATHLESS_HARNESS_READ_TOOLS, READ_ONLY_TOOLS } from './policy/constants.mjs';
import { evaluatePayload } from './policy/evaluate.mjs';
import { isInteractivePrompt } from './policy/verdict.mjs';

const CEILING_MS = 7000;
const PATHLESS_FASTPATH_TOOLS = new Set([
  ...AGY_CONTROL_TOOLS,
  ...PATHLESS_HARNESS_READ_TOOLS,
  'ask_question',
  'wait',
  'wait_5_seconds',
  'read_terminal',
  'command_status',
  'list_resources',
]);
const SENSITIVE_FASTPATH_RE = /holdout|settings\.json|\.\.|file:|[/\\]\.gemini|\.adlc|\/etc\/|\/proc\/|\\u0000/i;

function canFastPathRead(name, args, raw) {
  if (
    process.env.AGB_WORKER_TICKET ||
    process.env.AGB_WORKER_MODE ||
    process.env.AGB_RESCUE_TICKET
  ) {
    return false;
  }
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    return false;
  }
  if (PATHLESS_FASTPATH_TOOLS.has(name)) {
    return true;
  }
  return READ_ONLY_TOOLS.has(name) && !SENSITIVE_FASTPATH_RE.test(raw);
}

function readStdin() {
  return new Promise((resolveRead, rejectRead) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolveRead(data));
    process.stdin.on('error', rejectRead);
  });
}

async function main() {
  const ceiling = setTimeout(() => {
    process.stderr.write('agb policy guard: internal 7s ceiling reached\n');
    process.exit(1);
  }, CEILING_MS);
  ceiling.unref();

  const raw = await readStdin();
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason: 'Malformed PreToolUse payload: invalid JSON' })}\n`);
    return;
  }
  if (canFastPathRead(payload?.toolCall?.name, payload?.toolCall?.args, raw)) {
    return;
  }
  const verdict = evaluatePayload(payload);
  if (verdict.decision === 'deny' || isInteractivePrompt(verdict)) {
    process.stdout.write(`${JSON.stringify({ decision: verdict.decision, reason: verdict.reason })}\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`agb policy guard: ${err?.stack ?? err}\n`);
  process.exit(1);
});
