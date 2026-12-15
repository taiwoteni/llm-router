import { z } from 'zod';
import { addUsage, type Router, type TaskResult } from '../core/run.ts';
import type { Usage } from '../core/types.ts';
import type { TraceStore } from '../trace/store.ts';
import { checkSchema, runChecks, type CheckResult, type CustomCheck } from './checks.ts';

const caseSchema = z
  .object({
    id: z.string().regex(/^[\w.-]+$/, 'use letters, digits, dots, dashes and underscores'),
    prompt: z.string().min(1),
    system: z.string().optional(),
    tags: z.array(z.string()).default([]),
    tools: z.array(z.string()).default([]),
    /** Checks the router may run without the answer; failing one escalates. */
    accept: z.array(checkSchema).default([]),
    /** The grading: checks against the right answer. Never shown to the router. */
    expect: z.array(checkSchema).min(1),
    maxLatencyMs: z.number().int().positive().optional(),
  })
  .strict();

export const suiteSchema = z
  .object({
    name: z.string(),
    description: z.string().optional(),
    /** A system prompt for every case that doesn't set its own. */
    system: z.string().optional(),
    cases: z.array(caseSchema).min(1),
  })
  .strict();

export type Suite = z.infer<typeof suiteSchema>;
export type Case = z.infer<typeof caseSchema>;

export function parseSuite(input: unknown): Suite {
  const parsed = suiteSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(
      `The suite is not valid:\n${parsed.error.issues.map((i) => `  ${i.path.join('.') || '(top)'}: ${i.message}`).join('\n')}`,
    );
  }
  const seen = new Set<string>();
  for (const c of parsed.data.cases) {
    if (seen.has(c.id)) throw new Error(`The suite has two cases with the id "${c.id}".`);
    seen.add(c.id);
  }
  return parsed.data;
}

export interface CaseOutcome {
  readonly id: string;
  readonly tags: readonly string[];
  /** Every `expect` check passed. */
  readonly pass: boolean;
  readonly expect: readonly CheckResult[];
  readonly status: TaskResult['status'];
  readonly error?: string | undefined;
  /** The model that gave the final answer, and where the router started. */
  readonly model: string;
  readonly startedOn: string;
  readonly escalated: boolean;
  readonly costUsd: number;
  readonly usage: Usage;
  readonly durationMs: number;
  readonly spanId?: string | undefined;
}

export interface Summary {
  readonly cases: number;
  readonly passed: number;
  readonly passRate: number;
  readonly costUsd: number;
  readonly costPerCase: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly escalated: number;
  readonly p50Ms: number;
  readonly p90Ms: number;
}

export interface SuiteReport {
  readonly suite: string;
  readonly label: string;
  /** "routed", or the model every case was pinned to. */
  readonly mode: string;
  readonly runId?: string | undefined;
  readonly cases: readonly CaseOutcome[];
  readonly summary: Summary;
  readonly byTag: Readonly<Record<string, Summary>>;
  /** Cases answered by each model. */
  readonly byModel: Readonly<Record<string, Summary>>;
}

export interface SuiteOptions {
  /** Pin every case to this model instead of routing. */
  readonly model?: string | undefined;
  readonly label?: string | undefined;
  /** Cases run at once. */
  readonly concurrency?: number | undefined;
  readonly store?: TraceStore | undefined;
  readonly checks?: Readonly<Record<string, CustomCheck>> | undefined;
  /** Only cases with any of these tags, or these ids. */
  readonly only?: readonly string[] | undefined;
  readonly onCase?: ((outcome: CaseOutcome, done: number, total: number) => void) | undefined;
}

/** Runs every case through the router and grades the answers with the `expect` checks. */
export async function runSuite(
  router: Router,
  suite: Suite,
  options: SuiteOptions = {},
): Promise<SuiteReport> {
  const mode = options.model ?? 'routed';
  const label = options.label ?? `${suite.name} (${mode})`;
  const runId = options.store?.startRun('eval', label, {
    suite: suite.name,
    mode,
    config: router.config,
  });
  const only = options.only;
  const cases = only?.length
    ? suite.cases.filter((c) => only.includes(c.id) || c.tags.some((t) => only.includes(t)))
    : suite.cases;

  const outcomes = new Array<CaseOutcome>(cases.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    for (let i = next++; i < cases.length; i = next++) {
      const c = cases[i];
      if (!c) continue;
      const result = await router.runTask(
        {
          id: c.id,
          system: c.system ?? suite.system,
          prompt: c.prompt,
          tags: c.tags,
          tools: c.tools,
          accept: c.accept,
          maxLatencyMs: c.maxLatencyMs,
          model: options.model,
        },
        { runId },
      );
      const expect = runChecks(
        c.expect,
        { text: result.text, toolCalls: result.toolCalls },
        options.checks,
      );
      const outcome: CaseOutcome = {
        id: c.id,
        tags: c.tags,
        pass: result.status !== 'failed' && expect.every((e) => e.pass),
        expect,
        status: result.status,
        error: result.error,
        model: result.model,
        startedOn: result.decision.model,
        escalated: result.attempts.length > 1,
        costUsd: result.costUsd,
        usage: result.usage,
        durationMs: result.durationMs,
        spanId: result.spanId,
      };
      if (result.spanId)
        options.store?.annotate(result.spanId, {
          expectChecks: c.expect,
          expect,
          pass: outcome.pass,
        });
      outcomes[i] = outcome;
      options.onCase?.(outcome, ++done, cases.length);
    }
  };
  const lanes = Math.max(1, Math.min(options.concurrency ?? 4, cases.length));
  await Promise.all(Array.from({ length: lanes }, worker));

  const byTag: Record<string, CaseOutcome[]> = {};
  const byModel: Record<string, CaseOutcome[]> = {};
  for (const o of outcomes) {
    for (const t of o.tags) (byTag[t] ??= []).push(o);
    (byModel[o.model] ??= []).push(o);
  }
  const summarise = (groups: Record<string, CaseOutcome[]>) =>
    Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, summary(v)]));
  const report: SuiteReport = {
    suite: suite.name,
    label,
    mode,
    runId,
    cases: outcomes,
    summary: summary(outcomes),
    byTag: summarise(byTag),
    byModel: summarise(byModel),
  };
  if (runId)
    options.store?.finishRun(runId, { mode, summary: report.summary, byModel: report.byModel });
  return report;
}

export function summary(outcomes: readonly CaseOutcome[]): Summary {
  const passed = outcomes.filter((o) => o.pass).length;
  const cost = outcomes.reduce((s, o) => s + o.costUsd, 0);
  const usage = outcomes.reduce((s, o) => addUsage(s, o.usage), {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });
  const times = outcomes.map((o) => o.durationMs).sort((a, b) => a - b);
  const at = (p: number) => times[Math.max(0, Math.ceil(p * times.length) - 1)] ?? 0;
  return {
    cases: outcomes.length,
    passed,
    passRate: outcomes.length ? passed / outcomes.length : 0,
    costUsd: cost,
    costPerCase: outcomes.length ? cost / outcomes.length : 0,
    inputTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
    outputTokens: usage.outputTokens,
    escalated: outcomes.filter((o) => o.escalated).length,
    p50Ms: at(0.5),
    p90Ms: at(0.9),
  };
}

export interface Comparison {
  readonly routed: SuiteReport;
  readonly baseline: SuiteReport;
  /** Routed cost as a share of the baseline's. */
  readonly costRatio: number;
  /** Routed pass rate minus the baseline's, in points (0.03 = 3 points). */
  readonly passRateDelta: number;
  /** Cases where the two disagree on pass or fail. */
  readonly disagreements: readonly {
    id: string;
    routed: boolean;
    baseline: boolean;
    routedModel: string;
  }[];
}

export function compare(routed: SuiteReport, baseline: SuiteReport): Comparison {
  const base = new Map(baseline.cases.map((c) => [c.id, c]));
  const disagreements = routed.cases.flatMap((r) => {
    const b = base.get(r.id);
    return b && b.pass !== r.pass
      ? [{ id: r.id, routed: r.pass, baseline: b.pass, routedModel: r.model }]
      : [];
  });
  return {
    routed,
    baseline,
    costRatio:
      baseline.summary.costUsd > 0 ? routed.summary.costUsd / baseline.summary.costUsd : NaN,
    passRateDelta: routed.summary.passRate - baseline.summary.passRate,
    disagreements,
  };
}
