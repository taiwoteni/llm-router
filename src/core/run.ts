import { Ajv, type ValidateFunction } from 'ajv';
import { runChecks, type Check, type CheckResult, type CustomCheck } from '../eval/checks.ts';
import type { Tool, ToolRegistry } from '../tools/tools.ts';
import type { SpanKind, SpanStatus, TraceStore } from '../trace/store.ts';
import type { RouterConfig } from './config.ts';
import { costOf, estimateTokens, priceKey, type Pricing } from './pricing.ts';
import { BudgetError, chooseStart, escalation, type Decision } from './route.ts';
import {
  ProviderError,
  RETRYABLE,
  textOf,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type Part,
  type Provider,
  type ToolCallPart,
  type ToolSpec,
  type Usage,
} from './types.ts';

/** One piece of work for the router: a prompt, the tools it may use, and how to tell it went well. */
export interface Task {
  readonly id: string;
  readonly system?: string | undefined;
  readonly prompt: string;
  readonly tags?: readonly string[] | undefined;
  /** Names of tools in the registry that the model may call. */
  readonly tools?: readonly string[] | undefined;
  /** Checks that need no right answer. A result that fails one is escalated to the next tier. */
  readonly accept?: readonly Check[] | undefined;
  readonly maxLatencyMs?: number | undefined;
  /** Start on this model, skipping the rules. */
  readonly model?: string | undefined;
}

export interface ToolCallRecord {
  readonly name: string;
  readonly input: unknown;
  readonly output: string;
  readonly isError: boolean;
}

/**
 * How one attempt ended: `ok` (the model finished), `max_tokens` (cut off), `max_turns` (the tool loop
 * ran out of turns), `over_budget` (the per-task budget ran out mid-attempt), `failed` (no model in the
 * fallback chain answered).
 */
export type AttemptStatus = 'ok' | 'max_tokens' | 'max_turns' | 'over_budget' | 'failed';

/** A run of the task on one tier, from its first model call to its answer. */
export interface Attempt {
  /** The model the attempt started on. */
  readonly model: string;
  readonly reason: string;
  /** Models that answered, in order: more than one when a fallback took over. */
  readonly servedBy: readonly string[];
  readonly status: AttemptStatus;
  readonly error?: string | undefined;
  readonly text: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly accept: readonly CheckResult[];
  readonly usage: Usage;
  readonly costUsd: number;
  /** Model calls made, failed ones included. */
  readonly calls: number;
  readonly durationMs: number;
}

export interface TaskResult {
  readonly taskId: string;
  /** `ok`: finished and passed its acceptance checks; `rejected`: finished but didn't; `failed`: no answer. */
  readonly status: 'ok' | 'rejected' | 'failed';
  readonly error?: string | undefined;
  readonly decision: Decision;
  /** The model that gave the final answer. */
  readonly model: string;
  readonly text: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly accept: readonly CheckResult[];
  readonly attempts: readonly Attempt[];
  readonly notes: readonly string[];
  readonly usage: Usage;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly runId?: string | undefined;
  readonly spanId?: string | undefined;
}

/** Answers a tool call in place of the registry. Returning undefined runs the real tool. */
export type ToolHandler = (call: {
  readonly name: string;
  readonly input: unknown;
}) =>
  | Promise<{ content: string; isError: boolean } | undefined>
  | { content: string; isError: boolean }
  | undefined;

export interface RunOptions {
  /** Add the task's spans to this trace run instead of starting one. */
  readonly runId?: string | undefined;
  readonly parentSpanId?: string | undefined;
  /** Set false to stay on the starting model even when the acceptance checks fail. */
  readonly escalate?: boolean | undefined;
  readonly toolHandler?: ToolHandler | undefined;
}

export interface RouterOptions {
  readonly config: RouterConfig;
  readonly pricing: Pricing;
  /** Keyed by the provider names in the config. */
  readonly providers: Readonly<Record<string, Provider>>;
  readonly tools?: ToolRegistry | undefined;
  readonly checks?: Readonly<Record<string, CustomCheck>> | undefined;
  readonly store?: TraceStore | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

const ZERO: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
const MAX_RETRY_DELAY_MS = 60_000;

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

interface Span {
  readonly id: string | undefined;
  end(result: {
    status: SpanStatus;
    output?: unknown;
    error?: string | undefined;
    usage?: Usage | undefined;
    costUsd?: number | undefined;
    model?: string | undefined;
    attrs?: Record<string, unknown>;
  }): void;
}

interface CallOutcome {
  readonly response?: ModelResponse | undefined;
  readonly error?: string | undefined;
  readonly usage: Usage;
  readonly costUsd: number;
  readonly calls: number;
}

/**
 * Runs tasks: picks the starting model by the config's rules, drives the tool loop, retries and falls
 * back when a provider fails or refuses, checks the answer, and escalates a tier when the check fails.
 * Every model call and tool call is a span in the trace store, when there is one.
 */
export class Router {
  readonly config: RouterConfig;
  readonly pricing: Pricing;
  readonly #providers: Readonly<Record<string, Provider>>;
  readonly #tools: ToolRegistry;
  readonly #checks: Readonly<Record<string, CustomCheck>>;
  readonly #store: TraceStore | undefined;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #ajv = new Ajv({ allErrors: true, strict: false });
  readonly #validators = new WeakMap<Tool, ValidateFunction>();

  constructor(options: RouterOptions) {
    this.config = options.config;
    this.pricing = options.pricing;
    this.#providers = options.providers;
    this.#tools = options.tools ?? {};
    this.#checks = options.checks ?? {};
    this.#store = options.store;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = options.now ?? (() => performance.now());
  }

  /** The tool specs a task offers the model. Throws on a tool name the registry doesn't have. */
  toolSpecs(task: Task): ToolSpec[] {
    return (task.tools ?? []).map((name) => {
      const tool = this.#tools[name];
      if (!tool) throw new Error(`Task "${task.id}" uses a tool that doesn't exist: "${name}".`);
      return { name: tool.name, description: tool.description, inputSchema: tool.inputSchema };
    });
  }

  async runTask(task: Task, options: RunOptions = {}): Promise<TaskResult> {
    const started = this.#now();
    const specs = this.toolSpecs(task);
    const features = {
      tags: task.tags ?? [],
      hasTools: specs.length > 0,
      inputTokens: estimateTokens((task.system ?? '') + task.prompt + JSON.stringify(specs)),
      maxLatencyMs: task.maxLatencyMs,
    };
    const runId = options.runId ?? this.#store?.startRun('task', task.id);
    const span = this.#span(runId, options.parentSpanId, 'task', task.id, { input: task });

    let decision: Decision;
    try {
      decision = chooseStart(this.config, this.pricing, features, task.model);
    } catch (error) {
      if (!(error instanceof BudgetError)) throw error;
      decision = {
        model: task.model ?? this.config.default,
        reason: 'over budget',
        notes: [error.message],
      };
      span.end({ status: 'error', error: error.message, attrs: { decision } });
      return {
        taskId: task.id,
        status: 'failed',
        error: error.message,
        decision,
        model: decision.model,
        text: '',
        toolCalls: [],
        accept: [],
        attempts: [],
        notes: decision.notes,
        usage: ZERO,
        costUsd: 0,
        durationMs: this.#now() - started,
        runId,
        spanId: span.id,
      };
    }

    const attempts: Attempt[] = [];
    const notes = [...decision.notes];
    const maxSteps = options.escalate === false ? 0 : this.config.escalate.maxSteps;
    let model = decision.model;
    let reason = decision.reason;
    let spent = 0;
    for (let step = 0; ; step++) {
      const attempt = await this.#attempt(
        task,
        specs,
        model,
        reason,
        spent,
        runId,
        span.id,
        options.toolHandler,
      );
      attempts.push(attempt);
      spent += attempt.costUsd;
      if (passed(attempt) || step >= maxSteps) break;
      const next = escalation(this.config, this.pricing, model, features.inputTokens, spent);
      notes.push(next.note);
      if (next.model === null) break;
      reason = `escalated: ${shortfall(attempt)}`;
      model = next.model;
    }

    const last = attempts.at(-1);
    if (!last) throw new Error('unreachable: no attempt was made');
    const status = passed(last) ? 'ok' : last.status === 'failed' ? 'failed' : 'rejected';
    const usage = attempts.reduce((sum, a) => addUsage(sum, a.usage), ZERO);
    const result: TaskResult = {
      taskId: task.id,
      status,
      error: status === 'ok' ? undefined : shortfall(last),
      decision,
      model: last.servedBy.at(-1) ?? last.model,
      text: last.text,
      toolCalls: last.toolCalls,
      accept: last.accept,
      attempts,
      notes,
      usage,
      costUsd: spent,
      durationMs: this.#now() - started,
      runId,
      spanId: span.id,
    };
    span.end({
      status: status === 'ok' ? 'ok' : status === 'failed' ? 'error' : 'rejected',
      error: result.error,
      output: { text: result.text, status },
      usage,
      costUsd: spent,
      model: result.model,
      attrs: { decision, notes, attempts: attempts.length },
    });
    return result;
  }

  async #attempt(
    task: Task,
    specs: readonly ToolSpec[],
    start: string,
    reason: string,
    spentBefore: number,
    runId: string | undefined,
    parentId: string | undefined,
    toolHandler: ToolHandler | undefined,
  ): Promise<Attempt> {
    const began = this.#now();
    const span = this.#span(runId, parentId, 'attempt', start, { model: start, attrs: { reason } });
    const chain = [start, ...(this.config.fallbacks[start] ?? [])];
    const allowed = new Set(specs.map((s) => s.name));
    const messages: Message[] = [{ role: 'user', content: [{ type: 'text', text: task.prompt }] }];
    const toolCalls: ToolCallRecord[] = [];
    const servedBy: string[] = [];
    const fallbackNotes: string[] = [];
    const cap = this.config.budget.perTaskUsd;
    let link = 0;
    let usage = ZERO;
    let cost = 0;
    let calls = 0;
    let text = '';
    let status: AttemptStatus = 'max_turns';
    let error: string | undefined;

    for (let turn = 0; turn < this.config.maxTurns; turn++) {
      if (cap !== undefined && spentBefore + cost >= cap) {
        status = 'over_budget';
        error = `spent $${(spentBefore + cost).toFixed(4)} of the $${String(cap)} budget`;
        break;
      }
      // Walk the fallback chain until a model answers without refusing. A fallback carries on the
      // same conversation; it does not start the task again.
      let response: ModelResponse | undefined;
      for (let name = chain[link]; name !== undefined; name = chain[++link]) {
        const outcome = await this.#call(name, task.system, messages, specs, runId, span.id);
        calls += outcome.calls;
        usage = addUsage(usage, outcome.usage);
        cost += outcome.costUsd;
        if (outcome.response && outcome.response.stop !== 'refusal') {
          response = outcome.response;
          if (servedBy.at(-1) !== name) servedBy.push(name);
          break;
        }
        error = outcome.error ?? `${name} declined to answer`;
        const next = chain[link + 1];
        fallbackNotes.push(next ? `${error}; falling back to ${next}` : error);
      }
      if (!response) {
        status = 'failed';
        break;
      }
      error = undefined;
      messages.push({ role: 'assistant', content: response.parts, raw: response.raw });
      text = textOf(response.parts);
      if (response.stop === 'max_tokens') {
        status = 'max_tokens';
        error = 'the answer was cut off at max_tokens';
        break;
      }
      const requested = response.parts.filter((p): p is ToolCallPart => p.type === 'tool_call');
      if (requested.length === 0) {
        status = 'ok';
        break;
      }
      const results: Part[] = [];
      for (const call of requested) {
        const r = await this.#tool(call, allowed, runId, span.id, toolHandler);
        toolCalls.push({
          name: call.name,
          input: call.input,
          output: r.content,
          isError: r.isError,
        });
        results.push({
          type: 'tool_result',
          callId: call.id,
          content: r.content,
          ...(r.isError ? { isError: true } : {}),
        });
      }
      messages.push({ role: 'user', content: results });
    }
    if (status === 'max_turns')
      error = `no answer after ${String(this.config.maxTurns)} model calls`;

    const accept =
      status === 'failed' ? [] : runChecks(task.accept ?? [], { text, toolCalls }, this.#checks);
    const attempt: Attempt = {
      model: start,
      reason,
      servedBy,
      status,
      error,
      text,
      toolCalls,
      accept,
      usage,
      costUsd: cost,
      calls,
      durationMs: this.#now() - began,
    };
    span.end({
      status: passed(attempt) ? 'ok' : status === 'failed' ? 'error' : 'rejected',
      error: passed(attempt) ? undefined : shortfall(attempt),
      output: { text, status },
      usage,
      costUsd: cost,
      attrs: { servedBy, accept, fallbacks: fallbackNotes },
    });
    return attempt;
  }

  /** One model, with retries for failures worth retrying. Each try is its own span. */
  async #call(
    name: string,
    system: string | undefined,
    messages: readonly Message[],
    specs: readonly ToolSpec[],
    runId: string | undefined,
    parentId: string | undefined,
  ): Promise<CallOutcome> {
    const m = this.config.models[name];
    if (!m) return { error: `no model named "${name}"`, usage: ZERO, costUsd: 0, calls: 0 };
    const provider = this.#providers[m.provider];
    const price = this.pricing.models[priceKey(m.provider, m.model)];
    const request: ModelRequest = {
      model: m.model,
      system,
      messages: [...messages],
      tools: specs.length > 0 ? specs : undefined,
      maxTokens: this.config.maxTokens,
      effort: m.effort,
    };
    const traced = {
      system,
      messages: messages.map((msg) => ({ role: msg.role, content: msg.content })),
      tools: specs.map((s) => s.name),
      maxTokens: request.maxTokens,
      effort: m.effort,
    };
    let usage = ZERO;
    let costUsd = 0;
    let calls = 0;
    let lastError = '';
    for (let attempt = 0; attempt <= this.config.retry.attempts; attempt++) {
      const span = this.#span(runId, parentId, 'model_call', name, {
        model: m.model,
        provider: m.provider,
        input: traced,
        attrs: { try: attempt + 1 },
      });
      calls++;
      if (!provider) {
        lastError = `${name}: provider "${m.provider}" is not set up`;
        span.end({ status: 'error', error: lastError });
        break;
      }
      try {
        const response = await provider.complete(request);
        const cost = price ? costOf(price, response.usage) : 0;
        usage = addUsage(usage, response.usage);
        costUsd += cost;
        span.end({
          status: response.stop === 'refusal' ? 'refused' : 'ok',
          output: { parts: response.parts, stop: response.stop },
          usage: response.usage,
          costUsd: cost,
          attrs: { servedModel: response.servedModel },
        });
        return {
          response,
          error: response.stop === 'refusal' ? `${name} declined to answer` : undefined,
          usage,
          costUsd,
          calls,
        };
      } catch (error) {
        if (!(error instanceof ProviderError)) {
          span.end({
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
        lastError = `${name}: ${error.kind}${error.status ? ` (HTTP ${String(error.status)})` : ''}: ${error.message}`;
        span.end({
          status: 'error',
          error: lastError,
          attrs: { kind: error.kind, httpStatus: error.status },
        });
        if (!RETRYABLE.has(error.kind) || attempt === this.config.retry.attempts) break;
        const delay =
          error.retryAfter !== undefined
            ? error.retryAfter * 1000
            : this.config.retry.baseDelayMs * 2 ** attempt;
        await this.#sleep(Math.min(delay, MAX_RETRY_DELAY_MS));
      }
    }
    return { error: lastError, usage, costUsd, calls };
  }

  /** Runs one tool call. Bad input and tool failures go back to the model as error results. */
  async #tool(
    call: ToolCallPart,
    allowed: ReadonlySet<string>,
    runId: string | undefined,
    parentId: string | undefined,
    handler: ToolHandler | undefined,
  ): Promise<{ content: string; isError: boolean }> {
    const span = this.#span(runId, parentId, 'tool_call', call.name, { input: call.input });
    const done = (content: string, isError: boolean, source: string) => {
      span.end({ status: isError ? 'error' : 'ok', output: content, attrs: { source } });
      return { content, isError };
    };
    const tool = allowed.has(call.name) ? this.#tools[call.name] : undefined;
    if (!tool) return done(`There is no tool named "${call.name}".`, true, 'router');
    let validate = this.#validators.get(tool);
    if (!validate) {
      validate = this.#ajv.compile(tool.inputSchema);
      this.#validators.set(tool, validate);
    }
    if (!validate(call.input)) {
      return done(
        `The input does not match the tool's schema: ${this.#ajv.errorsText(validate.errors, { separator: '; ' })}`,
        true,
        'router',
      );
    }
    if (handler) {
      const recorded = await handler(call);
      if (recorded) return done(recorded.content, recorded.isError, 'recorded');
    }
    try {
      return done(await tool.run(call.input), false, 'live');
    } catch (error) {
      return done(error instanceof Error ? error.message : String(error), true, 'live');
    }
  }

  #span(
    runId: string | undefined,
    parentId: string | undefined,
    kind: SpanKind,
    name: string,
    more: {
      model?: string;
      provider?: string;
      input?: unknown;
      attrs?: Record<string, unknown>;
    } = {},
  ): Span {
    if (!this.#store || runId === undefined) return { id: undefined, end: () => undefined };
    const open = this.#store.start({ runId, parentId: parentId ?? null, kind, name, ...more });
    return { id: open.id, end: (r) => void open.end(r) };
  }
}

/** Finished, and every acceptance check passed. */
export function passed(attempt: Attempt): boolean {
  return attempt.status === 'ok' && attempt.accept.every((c) => c.pass);
}

function shortfall(attempt: Attempt): string {
  if (attempt.status !== 'ok') return attempt.error ?? attempt.status;
  const failed = attempt.accept.filter((c) => !c.pass);
  return `failed ${failed.map((c) => (c.reason ? `${c.check} (${c.reason})` : c.check)).join(', ')}`;
}
