import { z } from 'zod';
import type { Router, Task, TaskResult, ToolHandler } from '../core/run.ts';
import {
  checkSchema,
  runChecks,
  type Check,
  type CheckInput,
  type CheckResult,
  type CustomCheck,
} from '../eval/checks.ts';
import type { SpanRow, TraceStore } from './store.ts';

export interface ReplayOptions {
  /** Pin the replay to this model. Unset: route it again. */
  readonly model?: string | undefined;
  readonly system?: string | undefined;
  readonly prompt?: string | undefined;
  /**
   * `recorded` (the default) answers tool calls the original run made with the same input from the
   * trace, so a replay sees the same world; a call the original never made runs the real tool.
   * `live` runs every tool again.
   */
  readonly tools?: 'recorded' | 'live' | undefined;
  /** Let the replay escalate. Off by default when a model is pinned, so the diff is about that model. */
  readonly escalate?: boolean | undefined;
  readonly checks?: Readonly<Record<string, CustomCheck>> | undefined;
  /**
   * The grading checks to apply to both sides. Unset: the ones the eval stored with the task, which
   * are masked like everything else when the trace is redacted; pass the suite's own to grade exactly.
   */
  readonly expect?: readonly Check[] | undefined;
}

/** One side of a replay: what the task did. */
export interface Side {
  readonly model: string;
  readonly status: string;
  readonly text: string;
  readonly tools: readonly string[];
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
  readonly modelCalls: number;
  /** The eval's grading, when the task came from an eval and the trace kept its checks. */
  readonly expect?: readonly CheckResult[] | undefined;
}

export type DiffLine = readonly [' ' | '-' | '+', string];

export interface ReplayResult {
  readonly original: Side;
  readonly replay: Side;
  readonly result: TaskResult;
  readonly textDiff: readonly DiffLine[];
  readonly toolDiff: readonly DiffLine[];
  readonly runId?: string | undefined;
  /** Tool calls answered from the recording, and calls that had to run live. */
  readonly recordedTools: number;
  readonly liveTools: number;
}

export class ReplayError extends Error {
  override name = 'ReplayError';
}

const storedTask = z.object({
  id: z.string(),
  system: z.string().optional(),
  prompt: z.string(),
  tags: z.array(z.string()).optional(),
  tools: z.array(z.string()).optional(),
  accept: z.array(checkSchema).optional(),
  maxLatencyMs: z.number().optional(),
  model: z.string().optional(),
});

/** Runs a stored task again, changed as asked, and compares the two. */
export async function replay(
  router: Router,
  store: TraceStore,
  taskSpanId: string,
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const spans = store.subtree(taskSpanId);
  const root = spans[0];
  if (!root)
    throw new ReplayError(`No span with the id "${taskSpanId}" (or it matches more than one).`);
  if (root.kind !== 'task') throw new ReplayError(`Span ${root.id} is a ${root.kind}, not a task.`);
  const parsed = storedTask.safeParse(root.input);
  if (!parsed.success) {
    throw new ReplayError(
      'This task was stored without its content (trace.content is "none"), so it cannot be replayed.',
    );
  }
  const stored = parsed.data;
  const storedChecks = z.array(checkSchema).safeParse(root.attrs['expectChecks']);
  const expectChecks = options.expect ?? (storedChecks.success ? storedChecks.data : undefined);

  const task: Task = {
    ...stored,
    system: options.system ?? stored.system,
    prompt: options.prompt ?? stored.prompt,
    model: options.model ?? stored.model,
  };

  const recorded = new Map<string, { content: string; isError: boolean }[]>();
  for (const s of spans) {
    if (s.kind !== 'tool_call' || s.attrs['source'] === 'router') continue;
    const key = callKey(s.name, s.input);
    const list = recorded.get(key) ?? [];
    list.push({
      content: typeof s.output === 'string' ? s.output : JSON.stringify(s.output),
      isError: s.status === 'error',
    });
    recorded.set(key, list);
  }
  let recordedTools = 0;
  let liveTools = 0;
  const handler: ToolHandler = (call) => {
    const hit = recorded.get(callKey(call.name, call.input))?.shift();
    if (hit) recordedTools++;
    else liveTools++;
    return hit;
  };

  const runId = store.startRun(
    'replay',
    `replay ${stored.id} on ${options.model ?? 'routed'}`,
    options,
    root.runId,
  );
  const result = await router.runTask(task, {
    runId,
    escalate: options.escalate ?? options.model === undefined,
    toolHandler: options.tools === 'live' ? undefined : handler,
  });
  if (options.tools === 'live') liveTools = result.toolCalls.length;

  const replayExpect = expectChecks
    ? runChecks(expectChecks, { text: result.text, toolCalls: result.toolCalls }, options.checks)
    : undefined;
  if (result.spanId && expectChecks) {
    store.annotate(result.spanId, {
      expectChecks,
      expect: replayExpect,
      pass: result.status !== 'failed' && (replayExpect ?? []).every((e) => e.pass),
    });
  }
  store.finishRun(runId, { replayOf: root.id, status: result.status, costUsd: result.costUsd });

  const original = sideOf(root, spans, (input) =>
    options.expect ? runChecks(options.expect, input, options.checks) : undefined,
  );
  const replayed: Side = {
    model: result.model,
    status: result.status,
    text: result.text,
    tools: result.toolCalls.map(
      (c) => `${c.name}(${stable(c.input)})${c.isError ? ' !error' : ''}`,
    ),
    costUsd: result.costUsd,
    inputTokens:
      result.usage.inputTokens + result.usage.cacheReadTokens + result.usage.cacheWriteTokens,
    outputTokens: result.usage.outputTokens,
    durationMs: result.durationMs,
    modelCalls: result.attempts.reduce((n, a) => n + a.calls, 0),
    expect: replayExpect,
  };
  return {
    original,
    replay: replayed,
    result,
    textDiff: diffLines(original.text.split('\n'), replayed.text.split('\n')),
    toolDiff: diffLines(original.tools, replayed.tools),
    runId,
    recordedTools,
    liveTools,
  };
}

function sideOf(
  root: SpanRow,
  spans: readonly SpanRow[],
  regrade: (input: CheckInput) => CheckResult[] | undefined,
): Side {
  const output = z.object({ text: z.string(), status: z.string() }).safeParse(root.output);
  const expect = z
    .array(z.object({ pass: z.boolean(), check: z.string(), reason: z.string().optional() }))
    .safeParse(root.attrs['expect']);
  const lastAttempt = spans.filter((s) => s.kind === 'attempt' && s.parentId === root.id).at(-1);
  const toolSpans = lastAttempt
    ? spans.filter((s) => s.parentId === lastAttempt.id && s.kind === 'tool_call')
    : [];
  const text = output.success ? output.data.text : '';
  const regraded = regrade({
    text,
    toolCalls: toolSpans.map((s) => ({
      name: s.name,
      input: s.input,
      isError: s.status === 'error',
    })),
  });
  return {
    model: root.model ?? '?',
    status: output.success ? output.data.status : root.status,
    text,
    tools: toolSpans.map(
      (s) => `${s.name}(${stable(s.input)})${s.status === 'error' ? ' !error' : ''}`,
    ),
    costUsd: root.costUsd ?? 0,
    inputTokens:
      (root.usage?.inputTokens ?? 0) +
      (root.usage?.cacheReadTokens ?? 0) +
      (root.usage?.cacheWriteTokens ?? 0),
    outputTokens: root.usage?.outputTokens ?? 0,
    durationMs: root.durationMs,
    modelCalls: spans.filter((s) => s.kind === 'model_call').length,
    expect: regraded ?? (expect.success ? expect.data : undefined),
  };
}

function callKey(name: string, input: unknown): string {
  return `${name}\u0000${stable(input)}`;
}

/** JSON with object keys sorted, so equal inputs give equal strings. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/** A line diff by longest common subsequence: enough for answers a screen or two long. */
export function diffLines(a: readonly string[], b: readonly string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  const table = new Int32Array((n + 1) * (m + 1));
  const lcs = (i: number, j: number) => table[i * (m + 1) + j] ?? 0;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * (m + 1) + j] =
        a[i] === b[j] ? lcs(i + 1, j + 1) + 1 : Math.max(lcs(i + 1, j), lcs(i, j + 1));
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    const x = a[i];
    const y = b[j];
    if (x !== undefined && x === y) {
      out.push([' ', x]);
      i++;
      j++;
    } else if (x !== undefined && (y === undefined || lcs(i + 1, j) >= lcs(i, j + 1))) {
      out.push(['-', x]);
      i++;
    } else if (y !== undefined) {
      out.push(['+', y]);
      j++;
    }
  }
  return out;
}
