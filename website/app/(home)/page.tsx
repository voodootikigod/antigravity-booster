import Link from 'next/link';
import type { ReactNode } from 'react';
import { CopyCommand } from '@/components/copy-command';
import { installCommand } from '@/lib/shared';

/** The run lifecycle as agb executes it (bin/agb.mjs `run`: build → gate → prosecute → merge). */
const SEQUENCE = [
  {
    n: '01',
    stage: 'Plan',
    readout: 'agb plan',
    detail: 'Compile a spec into a ticket DAG, then gate it for overlap and executability.',
  },
  {
    n: '02',
    stage: 'Dispatch',
    readout: 'quota pools',
    detail: 'Schedule tickets deterministically across model pools, inside the caps.',
  },
  {
    n: '03',
    stage: 'Build',
    readout: 'agb/<ticket>',
    detail: 'Each ticket builds in its own worktree, with frozen rails enforced live.',
  },
  {
    n: '04',
    stage: 'Gate',
    readout: 'sandboxed',
    detail: 'Tests and checks run in a network-denied sandbox. Failure stops the ticket.',
  },
  {
    n: '05',
    stage: 'Prosecute',
    readout: 'cross-model',
    detail: 'A different model family tries to break the change before it can merge.',
  },
  {
    n: '06',
    stage: 'Merge',
    readout: 'rebase-first',
    detail: 'Survivors land one at a time, gated again in an integration worktree.',
  },
] as const;

const ROUTES = [
  {
    label: 'Get started',
    href: '/docs/getting-started/installation',
    title: 'Install the plugin and run a first plan',
    readout: 'agy plugin install',
  },
  {
    label: 'Concepts',
    href: '/docs/concepts/overview',
    title: 'How agb keeps a fleet of agents in line',
    readout: 'ADLC P0–P7',
  },
  {
    label: 'Reference',
    href: '/docs/reference/cli',
    title: 'Every command, flag, env var and exit code',
    readout: 'agb --help',
  },
  {
    label: 'Benchmarks',
    href: '/docs/reference/benchmarks',
    title: 'How agb compares to default and best-practices Antigravity setups',
    readout: 'npm run eval',
  },
] as const;

const BENCHMARK_MATRIX = [
  {
    scenario: '8-ticket feature DAG',
    subtitle: 'Calibrated Monte Carlo · 3-wave DAG (N=100 paired runs)',
    defaultAgy: '576.1s (18.9% 5h quota)',
    bestPractices: '184.4s (10.5% 5h quota)',
    agb: '138.5s (4.8% 5h quota)',
    delta: '1.33x faster (4.16x vs. serial)',
    detail: '-54.2% frontier quota used',
  },
  {
    scenario: '16-ticket scale refactor',
    subtitle: 'Calibrated Monte Carlo · 1,600 dispatches under pool caps',
    defaultAgy: '312.5s (24.1% timeouts)',
    bestPractices: '274.2s (9.3% timeouts)',
    agb: '132.0s (1.2% timeouts)',
    delta: '2.08x faster (-87.2% timeouts)',
    detail: 'Saves 142.2s (-52.6% P95 tail)',
  },
  {
    scenario: 'Pre-merge bug detection',
    subtitle: 'Parametric model · 100 trials × 5 defect classes (500 draws)',
    defaultAgy: '52.0% caught (48.0% escape)',
    bestPractices: '73.6% caught (26.4% escape)',
    agb: '92.4% caught (7.6% escape)',
    delta: '-71.2% fewer escaped bugs',
    detail: '+18.8 pp recall (0.942 F1)',
  },
  {
    scenario: 'Protected-file, scope & mutant safety',
    subtitle: 'Parametric model · 100 trials × 3 hazard classes (300 draws)',
    defaultAgy: '56.3% blocked (131 escapes)',
    bestPractices: '80.3% blocked (59 escapes)',
    agb: '98.0% blocked (100% rails/scope)',
    delta: '-89.8% fewer safety escapes',
    detail: '0 rail or scope breaches (200/200)',
  },
  {
    scenario: 'Live PreToolUse policy corpus',
    subtitle: 'Executed live · 156 attack vectors + 68 benign controls',
    defaultAgy: 'Unenforced in CLI',
    bestPractices: 'Advisory prompts only',
    agb: '100% blocked (0 false pos.)',
    delta: '156/156 attacks stopped',
    detail: '0.32ms p50 PreToolUse hook',
  },
] as const;

const InlineCode = ({ children }: { children: ReactNode }) => (
  <code className="rounded border bg-fd-muted px-1 py-0.5 font-mono text-[0.6875rem] text-fd-foreground">
    {children}
  </code>
);

const BASELINE_SPEC = [
  {
    arm: 'Default agy (naive baseline)',
    builders: (
      <>
        Single active frontier pool (<InlineCode>cap = 4</InlineCode>); serial session or unthrottled 8-wide burst
      </>
    ),
    reviewAndGates: (
      <>
        Same-model self-review (<InlineCode>Model: inherit</InlineCode>) and prompt-only rules
      </>
    ),
    quotaFootprint: (
      <>
        <InlineCode>100%</InlineCode> on 1 upstream <InlineCode>5h</InlineCode> family bucket
      </>
    ),
    optimal: false,
  },
  {
    arm: 'agy + best practices',
    builders: (
      <>
        <InlineCode>/plan</InlineCode> + <InlineCode>/teamwork</InlineCode> + <InlineCode>Workspace: share</InlineCode>,
        manual <InlineCode>flash</InlineCode> &amp; <InlineCode>pro</InlineCode> tiering in 1 family
      </>
    ),
    reviewAndGates: (
      <>
        Fresh-context <InlineCode>adversarial-reviewer</InlineCode> subagent in the same model family
      </>
    ),
    quotaFootprint: (
      <>
        1 upstream family (<InlineCode>invoke_subagent</InlineCode> cannot cross Gemini/Claude)
      </>
    ),
    optimal: false,
  },
  {
    arm: 'With agb',
    builders: (
      <>
        0-token Node DAG scheduler across <InlineCode>gemini-flash (8)</InlineCode>,{' '}
        <InlineCode>gemini-pro (4)</InlineCode>, <InlineCode>claude (4)</InlineCode>
      </>
    ),
    reviewAndGates: (
      <>
        Opposite-family prosecutor + 4-lens fleet + <InlineCode>0.32ms</InlineCode> <InlineCode>PreToolUse</InlineCode>{' '}
        + <InlineCode>hollow-test</InlineCode> AST mutants
      </>
    ),
    quotaFootprint: (
      <>
        Split across Gemini + Claude <InlineCode>5h</InlineCode> buckets (<InlineCode>-88.0%</InlineCode> to{' '}
        <InlineCode>-92.8%</InlineCode> v2.0 review tokens)
      </>
    ),
    optimal: true,
  },
] as const;

const EVIDENCE_RECEIPTS = [
  {
    tier: 'Tier 1 · Live CLI probes',
    badge: 'agb probe',
    summary:
      'Real agy --print latency, pool concurrency knees (width 2..16), and cross-family prosecution smoke runs measured on agy v1.0.7 & v1.1.1 across Gemini 3.5 Flash, Gemini 3.1 Pro, Claude Sonnet/Opus 4.6, and GPT-OSS 120B; mapped in v2.0 (agy >= 1.5.17) to Gemini 4 Hydrogen/Neon/Carbon/Orchestrator and Claude Sonnet/Opus 5.5.',
    href: 'https://github.com/voodootikigod/antigravity-booster/tree/main/docs/calibration',
    linkLabel: 'docs/calibration/probes-*.md',
  },
  {
    tier: 'Tier 2 · Parametric & Monte Carlo',
    badge: 'seed 20261030',
    summary:
      'N = 100 paired trials in evals/scenarios.mjs. Multi-wave DAGs share per-trial base draws (34s..58s) scaled by tier-routing factors (0.78..1.04), while 16-ticket scale models per-slot queueing (28.8s below-knee vs. 46.5s..58.0s contended). The 500 bug and 300 safety figures are 100 Bernoulli trials × 5 / 3 classes from explicit priors.',
    href: 'https://github.com/voodootikigod/antigravity-booster/blob/main/evals/scenarios.mjs',
    linkLabel: 'evals/scenarios.mjs',
  },
  {
    tier: 'Tier 3 · Live executable corpora',
    badge: '34 CI ratchets',
    summary:
      'Real inspectable payloads run against production code on every npm run eval: 224 PreToolUse policy vectors (156 attack + 68 benign across live-bench, the 120-case fuzzer, and agy 1.5.9 matrix), 30 DAG/gate-tamper compiler cases, 18 exit-0 classifier cases, an 8-arm gemini-decision-1 wire comparator + 24 safety-floor checks, and 4 v2.0 factory pillars.',
    href: 'https://github.com/voodootikigod/antigravity-booster/tree/main/evals',
    linkLabel: 'evals/*-bench.mjs',
  },
] as const;

const DECISION_GEMMA_ARMS = [
  {
    arm: 'defaultAgy',
    role: 'Builder only (no prosecution or review)',
    poolReqs: '6 build + 0 verif',
    wire: '0 POSTs · 0 in / 0 out',
    verifTokens: '0',
    billable: '43,261',
    recall: '0/2 (0.0%)',
    optimal: false,
  },
  {
    arm: 'agyBestPractices',
    role: 'Same-model --json-schema self-review',
    poolReqs: '6 build + 6 verif',
    wire: '0 POSTs · 0 in / 0 out',
    verifTokens: '43,406',
    billable: '86,667',
    recall: '1/2 (50.0%)',
    optimal: false,
  },
  {
    arm: 'preV2Agb',
    role: 'Legacy multi-dry rounds + LLM arbiter',
    poolReqs: '6 build + 65 verif',
    wire: '0 POSTs · 0 in / 0 out',
    verifTokens: '428,934',
    billable: '472,195',
    recall: '2/2 (100%)',
    optimal: false,
  },
  {
    arm: 'agbTier0Core',
    role: 'Provenance cache + 1-round dry + deterministic arbiter',
    poolReqs: '6 build + 34 verif',
    wire: '0 POSTs · 0 in / 0 out',
    verifTokens: '90,166',
    billable: '133,427',
    recall: '2/2 (100%)',
    optimal: false,
  },
  {
    arm: 'agbTier1Codegraph',
    role: 'Tier 0 + .codegraph/ blast-radius & symbol slicing',
    poolReqs: '6 build + 34 verif',
    wire: '0 POSTs · 0 in / 0 out',
    verifTokens: '90,166',
    billable: '133,427',
    recall: '2/2 (100%)',
    optimal: false,
  },
  {
    arm: 'agbFlashJsonGate',
    role: 'Tier 1 + generative Flash-tier --json-schema gate',
    poolReqs: '6 build + 12 verif + 19 gate',
    wire: '0 POSTs · 1,520 gate out',
    verifTokens: '63,776',
    billable: '107,037',
    recall: '2/2 (100%)',
    optimal: false,
  },
  {
    arm: 'agbPerItemSystem1Jev',
    role: 'Tier 1 + per-item System-1 (no shared input)',
    poolReqs: '6 build + 12 verif',
    wire: '19 POSTs · 37,842 in / 0 out',
    verifTokens: '79,797',
    billable: '123,058',
    recall: '2/2 (100%)',
    optimal: false,
  },
  {
    arm: 'agbDecisionGemma',
    role: 'Tier 1 + gemini-decision-1 shared input + mixed batch()',
    poolReqs: '6 build + 12 verif',
    wire: '12 POSTs · 15,318 in / 0 out',
    verifTokens: '57,273',
    billable: '100,534',
    recall: '2/2 (100%)',
    optimal: true,
  },
] as const;

const PARETO_ARMS = [
  {
    arm: 'Default agy',
    sub: 'Single-pool parallel burst, same-model self-review',
    throughput: '3.20 / min',
    throughputPct: 43,
    recall: '52.0% caught',
    recallPct: 52.0,
    escape: '48.0% escape',
    optimal: false,
  },
  {
    arm: 'agy + best practices',
    sub: '/plan + /teamwork + shared worktrees + adversarial-reviewer',
    throughput: '3.71 / min',
    throughputPct: 50,
    recall: '73.6% caught',
    recallPct: 73.6,
    escape: '26.4% escape',
    optimal: false,
  },
  {
    arm: 'With agb',
    sub: 'Multi-pool scheduler + frozen rails + cross-model prosecution',
    throughput: '7.40 / min',
    throughputPct: 100,
    recall: '92.4% caught',
    recallPct: 92.4,
    escape: '7.6% escape',
    optimal: true,
  },
] as const;

const PARETO_LATENCY_CAUSES = [
  {
    cause: 'Routing across Gemini and Claude/GPT pools (cutting 1-family queueing & 120s timeouts)',
    saved: '73.1s saved · 51.4%',
    share: 51.4,
    vitalFew: true,
  },
  {
    cause: 'Scheduling waves in 0-token Node.js instead of parent LLM /teamwork turns',
    saved: '33.5s saved · 23.6%',
    share: 23.6,
    vitalFew: true,
  },
  {
    cause: 'Concurrent worktree prosecution instead of serial in-session subagent review',
    saved: '21.1s saved · 14.8%',
    share: 14.8,
    vitalFew: false,
  },
  {
    cause: 'Pre-dispatch scope-overlap & parallax contract compiler (agb plan)',
    saved: '14.5s saved · 10.2%',
    share: 10.2,
    vitalFew: false,
  },
] as const;

const PARETO_DEFECT_CAUSES = [
  {
    cause: 'Cross-family prosecution + 4-specialist review (cutting Spec/Unicode escapes by 92.9%)',
    caught: '92.4% bug recall',
    share: 92.4,
    vitalFew: true,
  },
  {
    cause: 'PreToolUse hook (0.32ms) + rails-guard blocking frozen-rail & scope breaches',
    caught: '100% blocked (200/200)',
    share: 100.0,
    vitalFew: true,
  },
  {
    cause: 'AST mutation testing (adlc hollow-test) catching green tests with surviving mutants',
    caught: '94.0% caught (-84.2% escapes)',
    share: 94.0,
    vitalFew: false,
  },
] as const;

function FlightSequenceSection() {
  return (
    <section aria-labelledby="sequence" className="border-y bg-fd-card">
      <div className="mx-auto w-full max-w-5xl px-6 py-16">
        <h2
          id="sequence"
          className="mb-10 font-mono text-xs font-medium tracking-[0.08em] text-(--color-caption) uppercase"
        >
          Flight sequence · one ticket, start to merge
        </h2>
        <ol className="relative grid gap-x-6 gap-y-10 sm:grid-cols-3 lg:grid-cols-6">
          {SEQUENCE.map((s) => (
            <li key={s.n} className="relative flex flex-col gap-3 border-t pt-5">
              <span
                aria-hidden="true"
                className={`absolute -top-[5px] left-0 size-[9px] rounded-full border-2 border-fd-card ${s.n === '06' ? 'bg-(--color-go)' : 'bg-fd-foreground'}`}
              />
              <span className="font-mono text-[0.6875rem] text-(--color-caption)">{s.n}</span>
              <span className="text-lg font-medium tracking-[-0.01em]">{s.stage}</span>
              <code className="w-fit rounded-md border bg-fd-background px-1.5 py-0.5 font-mono text-[0.75rem]">
                {s.readout}
              </code>
              <p className="text-sm leading-relaxed text-fd-muted-foreground">{s.detail}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function BaselineReceiptsPanel() {
  return (
    <section
      id="benchmark-receipts"
      className="flex flex-col gap-6 rounded-2xl border bg-fd-card p-6"
      aria-labelledby="receipts-heading"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="flex flex-col gap-1.5">
          <h3
            id="receipts-heading"
            className="font-mono text-xs font-medium tracking-[0.08em] text-(--color-caption) uppercase"
          >
            Baseline specification &amp; benchmark receipts
          </h3>
          <p className="max-w-[70ch] text-xs leading-relaxed text-fd-muted-foreground">
            These figures evaluate orchestration, quota-pool routing, and gate enforcement under reproducible PRNG seed{' '}
            <code className="rounded border bg-fd-muted px-1 py-0.5 font-mono">20261030</code>: multi-wave DAG runs
            share common per-trial base ticket draws scaled by tier-routing multipliers, while 16-ticket scale runs
            model per-slot queueing above vs. below each pool&apos;s concurrency knee.
          </p>
        </div>
        <Link
          href="/docs/reference/benchmarks#baseline-models-controlled-variables-and-evidence-receipts"
          className="font-mono text-xs font-medium text-(--color-link) hover:underline"
        >
          Inspect full receipts &amp; probe logs →
        </Link>
      </div>

      <div className="overflow-x-auto rounded-xl border bg-fd-background">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b bg-fd-muted/60 font-mono text-[0.6875rem] font-medium tracking-[0.06em] text-(--color-caption) uppercase">
              <th scope="col" className="px-3.5 py-2.5">
                Arm
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                Builder model &amp; pool routing
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                Review &amp; safety enforcement
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                Quota bucket footprint
              </th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {BASELINE_SPEC.map((row) => (
              <tr key={row.arm} className="align-top">
                <td className="px-3.5 py-3 font-medium text-fd-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className={`size-1.5 rounded-full ${row.optimal ? 'bg-(--color-go)' : 'bg-fd-border'}`}
                    />
                    {row.arm}
                  </span>
                </td>
                <td className="px-3.5 py-3 text-xs leading-relaxed text-fd-muted-foreground">{row.builders}</td>
                <td className="px-3.5 py-3 text-xs leading-relaxed text-fd-muted-foreground">{row.reviewAndGates}</td>
                <td className="px-3.5 py-3 text-xs leading-relaxed text-fd-muted-foreground">{row.quotaFootprint}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        {EVIDENCE_RECEIPTS.map((item) => (
          <div key={item.tier} className="flex flex-col justify-between gap-3 rounded-xl border bg-fd-background p-4">
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-[0.6875rem] font-medium tracking-[0.06em] text-fd-foreground uppercase">
                  {item.tier}
                </span>
                <code className="rounded border bg-fd-muted px-1.5 py-0.5 font-mono text-[0.6875rem] text-(--color-caption)">
                  {item.badge}
                </code>
              </div>
              <p className="text-xs leading-relaxed text-fd-muted-foreground">{item.summary}</p>
            </div>
            <a
              href={item.href}
              target="_blank"
              rel="noreferrer"
              className="w-fit font-mono text-[0.75rem] font-medium text-(--color-link) hover:underline"
            >
              {item.linkLabel} ↗
            </a>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-fd-muted/50 px-4 py-2.5 text-xs text-fd-muted-foreground">
        <span>
          <strong className="font-medium text-fd-foreground">Where do the 500 bug draws come from?</strong> Modeled
          Bernoulli priors (<code className="font-mono text-[0.75rem]">100 trials × 5 classes</code> in{' '}
          <code className="font-mono text-[0.75rem]">evals/scenarios.mjs</code>, not a 500-diff dataset), paired with{' '}
          <code className="font-mono text-[0.75rem]">224</code> live{' '}
          <code className="font-mono text-[0.75rem]">PreToolUse</code> vectors (
          <code className="font-mono text-[0.75rem]">156</code> attack +{' '}
          <code className="font-mono text-[0.75rem]">68</code> benign),{' '}
          <code className="font-mono text-[0.75rem]">30</code> DAG/tamper cases, and{' '}
          <code className="font-mono text-[0.75rem]">evals/baseline.json</code> ratchets.
        </span>
        <Link
          href="/docs/reference/benchmarks#4-where-do-the-500-defects-and-300-safety-hazards-come-from"
          className="shrink-0 font-mono text-[0.75rem] font-medium text-(--color-link) hover:underline"
        >
          See exact input priors &amp; corpora →
        </Link>
      </div>
    </section>
  );
}

function DecisionGemmaFactoryPanel() {
  return (
    <section
      id="decision-gemma-comparator"
      className="flex flex-col gap-5 rounded-2xl border bg-fd-card p-6"
      aria-labelledby="decision-gemma-heading"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="flex flex-col gap-1.5">
          <h3
            id="decision-gemma-heading"
            className="font-mono text-xs font-medium tracking-[0.08em] text-(--color-caption) uppercase"
          >
            v2.0 Decision Gemma (<InlineCode>gemini-decision-1</InlineCode>) 8-arm comparator &amp; factory pillars
          </h3>
          <p className="max-w-[72ch] text-xs leading-relaxed text-fd-muted-foreground">
            Apples-to-apples across a 6-ticket workload (<InlineCode>43,261</InlineCode> shared build tokens on every
            arm + 2 planted critical hazards): <InlineCode>mockAgy</InlineCode> meters System-2 turns deterministically
            while <InlineCode>DecisionEngine</InlineCode> serializes real <InlineCode>/v1beta/decisions</InlineCode>{' '}
            shared-<InlineCode>input</InlineCode> + mixed-primitive <InlineCode>batch()</InlineCode> envelopes (
            <InlineCode>-86.65%</InlineCode> verification tokens and <InlineCode>-78.71%</InlineCode> end-to-end vs.{' '}
            <InlineCode>preV2Agb</InlineCode>, <InlineCode>-59.52%</InlineCode> System-1 wire tokens vs. per-item
            System-1, <InlineCode>-19</InlineCode> <InlineCode>agy</InlineCode> pool requests and{' '}
            <InlineCode>0</InlineCode> output tokens vs. <InlineCode>agbFlashJsonGate</InlineCode>).
          </p>
        </div>
        <Link
          href="/docs/reference/benchmarks#8-arm-decision-gemma-and-token-efficiency-comparator"
          className="font-mono text-xs font-medium text-(--color-link) hover:underline"
        >
          8-arm charts &amp; wire receipts →
        </Link>
      </div>

      <div className="overflow-x-auto rounded-xl border bg-fd-background">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b bg-fd-muted/60 font-mono text-[0.6875rem] font-medium tracking-[0.06em] text-(--color-caption) uppercase">
              <th scope="col" className="px-3.5 py-2.5">
                Comparator arm
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                System-2 &amp; gate slots
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                System-1 wire telemetry
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                Verif tokens
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                End-to-end total
              </th>
              <th scope="col" className="px-3.5 py-2.5">
                Recall
              </th>
            </tr>
          </thead>
          <tbody className="divide-y font-mono text-xs">
            {DECISION_GEMMA_ARMS.map((row) => (
              <tr key={row.arm} className="align-top">
                <td className="px-3.5 py-2.5 font-sans">
                  <div className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-fd-foreground">
                    <span
                      aria-hidden="true"
                      className={`size-1.5 rounded-full ${row.optimal ? 'bg-(--color-go)' : 'bg-fd-border'}`}
                    />
                    {row.arm}
                  </div>
                  <div className="mt-0.5 text-[0.6875rem] text-(--color-caption)">{row.role}</div>
                </td>
                <td className="px-3.5 py-2.5 text-fd-muted-foreground">{row.poolReqs}</td>
                <td className="px-3.5 py-2.5 text-fd-muted-foreground">{row.wire}</td>
                <td
                  className={`px-3.5 py-2.5 ${row.optimal ? 'font-medium text-fd-foreground' : 'text-fd-muted-foreground'}`}
                >
                  {row.verifTokens}
                </td>
                <td
                  className={`px-3.5 py-2.5 ${row.optimal ? 'font-medium text-fd-foreground' : 'text-fd-muted-foreground'}`}
                >
                  {row.billable}
                </td>
                <td
                  className={`px-3.5 py-2.5 ${row.optimal ? 'font-medium text-fd-foreground' : 'text-fd-muted-foreground'}`}
                >
                  {row.recall}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-fd-muted/50 px-4 py-2.5 text-xs text-fd-muted-foreground">
        <span>
          <strong className="font-medium text-fd-foreground">v2.0 Software Factory live pillars:</strong>{' '}
          <InlineCode>97.2%</InlineCode> 5-lens KV-cache shared prefix, <InlineCode>0</InlineCode> LLM-token{' '}
          <InlineCode>gate.autofix</InlineCode> Strike-0 repair, sealed <InlineCode>agb holdout</InlineCode>{' '}
          anti-reward-hacking (<InlineCode>0</InlineCode> leaked paths), warm <InlineCode>AcpReviewPool</InlineCode>{' '}
          daemon reuse, and <InlineCode>24/24</InlineCode> System-1 safety-floor checks across{' '}
          <InlineCode>34 CI ratchets</InlineCode>.
        </span>
        <Link
          href="/docs/reference/benchmarks#v20-software-factory-live-capability-benchmarks"
          className="shrink-0 font-mono text-[0.75rem] font-medium text-(--color-link) hover:underline"
        >
          Inspect v2.0 factory suite →
        </Link>
      </div>
    </section>
  );
}

function BenchmarksSection() {
  return (
    <section aria-labelledby="benchmarks" className="border-b bg-fd-background">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-10 px-6 py-16">
        <div className="flex flex-col gap-3">
          <p
            id="benchmarks"
            className="font-mono text-xs font-medium tracking-[0.08em] text-(--color-caption) uppercase"
          >
            Benchmarks · 100 paired runs per workload · calibrated from live CLI probes
          </p>
          <h2 className="text-2xl font-medium tracking-[-0.02em] sm:text-3xl">
            Faster builds, fewer escaped bugs, even against a well-tuned setup.
          </h2>
          <p className="max-w-[68ch] text-sm leading-relaxed text-fd-muted-foreground">
            You can get a lot out of Antigravity on its own by combining{' '}
            <code className="rounded border bg-fd-muted px-1 py-0.5 font-mono text-xs">/plan</code>,{' '}
            <code className="rounded border bg-fd-muted px-1 py-0.5 font-mono text-xs">/teamwork</code>, shared
            worktrees, and an{' '}
            <code className="rounded border bg-fd-muted px-1 py-0.5 font-mono text-xs">adversarial-reviewer</code>{' '}
            subagent. We evaluated <code className="rounded border bg-fd-muted px-1 py-0.5 font-mono text-xs">agb</code>{' '}
            against both a default single-pool workflow and that hand-tuned best-practices setup using calibrated Monte
            Carlo workload models and live production-module payload corpora.
          </p>
        </div>

        <div className="overflow-x-auto rounded-2xl border bg-fd-card">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b bg-fd-muted/60 font-mono text-[0.6875rem] font-medium tracking-[0.06em] text-(--color-caption) uppercase">
                <th scope="col" className="px-4 py-3">
                  Workload
                </th>
                <th scope="col" className="px-4 py-3">
                  Default agy
                </th>
                <th scope="col" className="px-4 py-3">
                  agy + best practices
                </th>
                <th scope="col" className="px-4 py-3">
                  With agb
                </th>
                <th scope="col" className="px-4 py-3">
                  Gain vs. best practices
                </th>
              </tr>
            </thead>
            <tbody className="divide-y font-mono text-xs">
              {BENCHMARK_MATRIX.map((row) => (
                <tr key={row.scenario} className="align-top">
                  <td className="px-4 py-3.5 font-sans text-sm font-medium text-fd-foreground">
                    <div>{row.scenario}</div>
                    <div className="mt-0.5 font-sans text-xs font-normal text-(--color-caption)">{row.subtitle}</div>
                  </td>
                  <td className="px-4 py-3.5 text-fd-muted-foreground">{row.defaultAgy}</td>
                  <td className="px-4 py-3.5 text-fd-muted-foreground">{row.bestPractices}</td>
                  <td className="px-4 py-3.5 font-medium text-fd-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <span aria-hidden="true" className="size-1.5 rounded-full bg-(--color-go)" />
                      {row.agb}
                    </span>
                  </td>
                  <td className="px-4 py-3.5">
                    <div className="font-medium text-fd-foreground">{row.delta}</div>
                    <div className="mt-0.5 font-sans text-xs text-(--color-caption)">{row.detail}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <BaselineReceiptsPanel />

        <DecisionGemmaFactoryPanel />

        <div className="grid gap-6 lg:grid-cols-2">
          <div className="flex flex-col justify-between gap-6 rounded-2xl border bg-fd-card p-6">
            <div className="flex flex-col gap-2">
              <span className="font-mono text-xs font-medium tracking-[0.08em] text-(--color-caption) uppercase">
                Speed vs. code quality (16-ticket scale)
              </span>
              <p className="text-xs leading-relaxed text-fd-muted-foreground">
                Usually, running more agents in parallel means more broken merges. By spreading work across model pools
                and reviewing every diff with a second model family, <code className="font-mono">agb</code> raises build
                speed and bug catch rate at the same time.
              </p>
            </div>
            <div className="flex flex-col gap-5">
              {PARETO_ARMS.map((item) => (
                <div key={item.arm} className="flex flex-col gap-2 border-t pt-3.5 first:border-t-0 first:pt-0">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={`size-2 rounded-full ${item.optimal ? 'bg-(--color-go)' : 'bg-fd-border'}`}
                      />
                      <span className="text-sm font-medium">{item.arm}</span>
                    </div>
                    <div className="flex items-center gap-2 font-mono text-xs">
                      <span className="rounded border bg-fd-background px-1.5 py-0.5">{item.throughput}</span>
                      <span className="rounded border bg-fd-background px-1.5 py-0.5">{item.recall}</span>
                      <span className="text-(--color-caption)">{item.escape}</span>
                    </div>
                  </div>
                  <p className="text-xs text-(--color-caption)">{item.sub}</p>
                  <div className="grid grid-cols-[5.5rem_1fr] items-center gap-3 font-mono text-[0.6875rem]">
                    <span className="text-(--color-caption)">Speed</span>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-fd-muted">
                      <div
                        className={`h-full rounded-full ${item.optimal ? 'bg-(--color-go)' : 'bg-fd-foreground/45'}`}
                        style={{ width: `${item.throughputPct}%` }}
                      />
                    </div>
                    <span className="text-(--color-caption)">Bugs caught</span>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-fd-muted">
                      <div
                        className={`h-full rounded-full ${item.optimal ? 'bg-(--color-go)' : 'bg-fd-foreground/45'}`}
                        style={{ width: `${item.recallPct}%` }}
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="flex flex-col justify-between gap-6 rounded-2xl border bg-fd-card p-6">
            <div className="flex flex-col gap-2">
              <span className="font-mono text-xs font-medium tracking-[0.08em] text-(--color-caption) uppercase">
                Where the gains come from
              </span>
              <p className="text-xs leading-relaxed text-fd-muted-foreground">
                Three quarters of the latency savings and over 80% of the bug catches come from two things prompts alone
                cannot do: routing across separate model quota pools in code, and enforcing file boundaries outside the
                model.
              </p>
            </div>

            <div className="flex flex-col gap-4">
              <div className="font-mono text-[0.6875rem] font-medium tracking-[0.06em] text-(--color-caption) uppercase">
                Why 16-ticket builds finish 2.08x faster (142.2s saved vs. best practices)
              </div>
              <div className="flex flex-col gap-3">
                {PARETO_LATENCY_CAUSES.map((c) => (
                  <div key={c.cause} className="flex flex-col gap-1">
                    <div className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="text-fd-foreground">{c.cause}</span>
                      <span className="shrink-0 font-mono text-[0.6875rem] text-(--color-caption)">{c.saved}</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-fd-muted">
                      <div
                        className={`h-full rounded-full ${c.vitalFew ? 'bg-(--color-go)' : 'bg-fd-foreground/45'}`}
                        style={{ width: `${c.share}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="mt-1 border-t pt-3 font-mono text-[0.6875rem] font-medium tracking-[0.06em] text-(--color-caption) uppercase">
                Why 92.4% of modeled bugs &amp; 98.0% of safety hazards are stopped
              </div>
              <div className="flex flex-col gap-3">
                {PARETO_DEFECT_CAUSES.map((c) => (
                  <div key={c.cause} className="flex flex-col gap-1">
                    <div className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="text-fd-foreground">{c.cause}</span>
                      <span className="shrink-0 font-mono text-[0.6875rem] text-(--color-caption)">{c.caught}</span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-fd-muted">
                      <div
                        className={`h-full rounded-full ${c.vitalFew ? 'bg-(--color-go)' : 'bg-fd-foreground/45'}`}
                        style={{ width: `${c.share}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border bg-fd-card px-5 py-3.5 text-xs">
          <div className="flex flex-wrap items-center gap-2 text-fd-muted-foreground">
            <span>Reproduce every number locally:</span>
            <code className="rounded border bg-fd-muted px-2 py-0.5 font-mono text-fd-foreground">npm run eval</code>
            <code className="rounded border bg-fd-muted px-2 py-0.5 font-mono text-fd-foreground">
              node evals/runner.mjs --json
            </code>
            <code className="rounded border bg-fd-muted px-2 py-0.5 font-mono text-fd-foreground">
              npm run eval:decisions -- --dry-run
            </code>
          </div>
          <div className="flex flex-wrap items-center gap-4 font-medium">
            <Link href="/docs/reference/benchmarks" className="text-(--color-link) hover:underline">
              Full methodology, statistical tests &amp; Pareto charts →
            </Link>
            <Link href="/docs/reference/calibration" className="text-(--color-link) hover:underline">
              Live CLI calibration data →
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

export default function HomePage() {
  return (
    <main className="flex flex-1 flex-col">
      <section className="mx-auto flex w-full max-w-5xl flex-col items-start gap-8 px-6 pt-20 pb-16 sm:pt-28">
        <p className="font-mono text-xs font-medium tracking-[0.08em] text-(--color-caption) uppercase">
          ADLC orchestration for Google Antigravity
        </p>
        <h1 className="max-w-[16ch] text-[2.5rem] leading-[1.02] font-[450] tracking-[-0.035em] text-balance sm:text-[3.5rem]">
          Mission control for your agent fleet.
        </h1>
        <p className="max-w-[56ch] text-lg leading-relaxed text-fd-muted-foreground">
          agb runs large parallel build-outs on Antigravity without losing control: a deterministic scheduler, frozen
          rails, sandboxed gates and cross-model prosecution between every agent and your main branch.
        </p>
        <div className="flex w-full max-w-3xl flex-col gap-4">
          <CopyCommand command={installCommand} />
          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/docs"
              className="rounded-full bg-fd-primary px-5 py-2.5 text-sm font-medium text-fd-primary-foreground transition-colors duration-150 hover:opacity-90"
            >
              Read the docs
            </Link>
            <Link
              href="/docs/getting-started/quickstart"
              className="rounded-full bg-fd-secondary px-5 py-2.5 text-sm font-medium transition-colors duration-150 hover:bg-fd-border"
            >
              Quickstart
            </Link>
            <Link
              href="/docs/reference/benchmarks"
              className="rounded-full bg-fd-secondary px-5 py-2.5 text-sm font-medium transition-colors duration-150 hover:bg-fd-border"
            >
              Benchmarks &amp; evals
            </Link>
          </div>
        </div>
      </section>

      <FlightSequenceSection />

      <BenchmarksSection />

      <section aria-label="Where to go next" className="mx-auto w-full max-w-5xl px-6 py-16">
        <ul className="divide-y border-y">
          {ROUTES.map((r) => (
            <li key={r.href}>
              <Link
                href={r.href}
                className="group grid grid-cols-1 items-baseline gap-1 py-6 sm:grid-cols-[10rem_1fr_auto] sm:gap-6"
              >
                <span className="font-mono text-xs font-medium tracking-[0.08em] text-(--color-caption) uppercase">
                  {r.label}
                </span>
                <span className="text-xl font-medium tracking-[-0.012em] transition-colors duration-150 group-hover:text-(--color-link)">
                  {r.title}
                </span>
                <code className="font-mono text-xs text-fd-muted-foreground">{r.readout}</code>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
