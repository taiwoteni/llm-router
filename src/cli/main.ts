import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { ConfigError, parseConfig, type RouterConfig } from '../core/config.ts';
import { estimateTokens, pricingSchema, type Pricing } from '../core/pricing.ts';
import { BudgetError, chooseStart, estimateCost } from '../core/route.ts';
import { Router, type Task, type TaskResult } from '../core/run.ts';
import type { Provider } from '../core/types.ts';
import { checkSchema } from '../eval/checks.ts';
import { BUILTIN_CHECKS } from '../eval/custom.ts';
import { comparisonMarkdown, renderComparison, renderReport } from '../eval/report.ts';
import { compare, parseSuite, runSuite, type CaseOutcome, type Suite } from '../eval/suite.ts';
import { buildProviders } from '../providers/index.ts';
import { BUILTIN_TOOLS } from '../tools/tools.ts';
import { replay, ReplayError } from '../trace/replay.ts';
import { TraceStore } from '../trace/store.ts';
import { ms, renderTrace, usd } from '../trace/view.ts';

export const VERSION = '0.1.0';

const HELP = `Usage: llm-router <command> [options]

Commands:
  run PROMPT          Route one prompt, run it (with tools, if given) and print the answer
  estimate --suite F  Show which model each case would start on and the estimated cost; calls nothing
  eval --suite F      Run a suite and grade it
  bench --suite F     Run a suite routed and pinned to the top tier, and compare cost and pass rate
  runs                List recent trace runs
  show RUN            List the tasks in a run, with span ids for replay
  view RUN            Write a run's call tree as a self-contained HTML page
  replay SPAN         Run a stored task again on another model or prompt, and diff the two
  stats               Median and 90th-percentile call time per model, from the traces

Common options:
  --config FILE       Router config (default examples/router.json)
  --pricing FILE      Prices per model (default pricing.json)
  --db FILE           Trace store (default work/traces.db)
  --no-trace          Don't record traces
  --json              Print JSON

run:      --system TEXT  --tools a,b  --tags a,b  --model NAME  --accept JSON (a list of checks)
estimate: --baseline NAME
eval:     --model NAME (pin)  --only ids-or-tags  --concurrency N  --min-pass RATE  --out FILE
bench:    --baseline NAME (default: the top tier)  --only  --concurrency N  --out FILE (Markdown)
replay:   --model NAME  --system TEXT  --prompt TEXT  --live-tools  --escalate
          --suite FILE (grade both sides with the case's checks instead of the stored, redacted ones)
view:     --out FILE (default work/trace-<run>.html)
runs:     --limit N`;

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
  readText: (path: string) => Promise<string>;
  writeText: (path: string, text: string) => Promise<void>;
  /** Creates the directory a file will go in: SQLite won't. */
  ensureDir: (file: string) => Promise<void>;
  today: () => string;
}

export interface Deps {
  readonly io: Io;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Replaces the configured providers (tests). */
  readonly providers?: ((config: RouterConfig) => Record<string, Provider>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

const nodeIo: Io = {
  out: (t) => process.stdout.write(`${t}\n`),
  err: (t) => process.stderr.write(`${t}\n`),
  readText: (path) => readFile(path, 'utf8'),
  writeText: async (path, t) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, t);
  },
  ensureDir: async (file) => {
    await mkdir(dirname(file), { recursive: true });
  },
  today: () => new Date().toISOString().slice(0, 10),
};

class UsageError extends Error {
  override name = 'UsageError';
}

class InputError extends Error {
  override name = 'InputError';
}

/** Runs one command and returns the exit code. Free of process.exit, so it can be tested. */
export async function run(argv: string[], deps: Partial<Deps> = {}): Promise<number> {
  const io = deps.io ?? nodeIo;
  const env = deps.env ?? process.env;
  let store: TraceStore | undefined;
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        config: { type: 'string', default: 'examples/router.json' },
        pricing: { type: 'string', default: 'pricing.json' },
        db: { type: 'string', default: 'work/traces.db' },
        'no-trace': { type: 'boolean' },
        json: { type: 'boolean' },
        system: { type: 'string' },
        prompt: { type: 'string' },
        tools: { type: 'string' },
        tags: { type: 'string' },
        model: { type: 'string' },
        accept: { type: 'string' },
        suite: { type: 'string' },
        only: { type: 'string' },
        concurrency: { type: 'string' },
        'min-pass': { type: 'string' },
        baseline: { type: 'string' },
        out: { type: 'string' },
        'live-tools': { type: 'boolean' },
        escalate: { type: 'boolean' },
        limit: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
      },
    });
    if (values.version) {
      io.out(VERSION);
      return 0;
    }
    const [command, ...rest] = positionals;
    if (values.help || command === undefined || command === 'help') {
      io.out(HELP);
      return 0;
    }

    const openStore = async (config?: RouterConfig): Promise<TraceStore | undefined> => {
      if (values['no-trace']) return undefined;
      await io.ensureDir(values.db);
      store = new TraceStore(values.db, config?.trace);
      return store;
    };
    const requireStore = async (): Promise<TraceStore> => {
      const opened = await openStore();
      if (!opened) throw new UsageError('This command reads the trace store; drop --no-trace.');
      return opened;
    };
    const loadConfig = async () => {
      const pricing = await loadPricing(io, values.pricing);
      return { pricing, config: parseConfig(await readJson(io, values.config), pricing) };
    };
    const setup = async () => {
      const { pricing, config } = await loadConfig();
      const traces = await openStore(config);
      const router = new Router({
        config,
        pricing,
        providers: deps.providers ? deps.providers(config) : buildProviders(config, env),
        tools: BUILTIN_TOOLS,
        checks: BUILTIN_CHECKS,
        store: traces,
        sleep: deps.sleep,
      });
      return { config, pricing, router, traces };
    };
    const progress = (o: CaseOutcome, done: number, total: number) => {
      io.err(
        `[${String(done)}/${String(total)}] ${o.pass ? 'pass' : 'FAIL'} ${o.id} on ${o.model} ${usd(o.costUsd)}`,
      );
    };
    const concurrency = values.concurrency ? whole(values.concurrency, '--concurrency') : undefined;

    switch (command) {
      case 'run': {
        const prompt = values.prompt ?? rest.join(' ');
        if (!prompt) throw new UsageError('run needs a prompt: llm-router run "..."');
        const accept = values.accept ? checksOf(values.accept) : [];
        const { router } = await setup();
        const result = await router.runTask({
          id: 'cli',
          prompt,
          system: values.system,
          tools: list(values.tools),
          tags: list(values.tags),
          model: values.model,
          accept,
        });
        if (values.json) io.out(JSON.stringify(result, null, 2));
        else {
          io.out(result.text);
          io.err(describeResult(result));
        }
        return result.status === 'ok' ? 0 : 1;
      }

      case 'estimate': {
        const { pricing, config } = await loadConfig();
        const suite = await loadSuite(io, values.suite);
        const top = values.baseline ?? config.tiers.at(-1) ?? config.default;
        const router = new Router({ config, pricing, providers: {}, tools: BUILTIN_TOOLS });
        let routed = 0;
        let baseline = 0;
        const rows = suite.cases.map((c) => {
          const task: Task = {
            id: c.id,
            system: c.system ?? suite.system,
            prompt: c.prompt,
            tools: c.tools,
          };
          const tokens = estimateTokens(
            (task.system ?? '') + task.prompt + JSON.stringify(router.toolSpecs(task)),
          );
          const features = {
            tags: c.tags,
            hasTools: c.tools.length > 0,
            inputTokens: tokens,
            maxLatencyMs: c.maxLatencyMs,
          };
          let start = '-';
          let why: string;
          try {
            const d = chooseStart(config, pricing, features);
            start = d.model;
            why = [d.reason, ...d.notes].join('; ');
          } catch (error) {
            if (!(error instanceof BudgetError)) throw error;
            why = error.message;
          }
          const routedCost = start === '-' ? 0 : estimateCost(config, pricing, start, tokens);
          const baseCost = estimateCost(config, pricing, top, tokens);
          routed += routedCost;
          baseline += baseCost;
          return { id: c.id, start, why, tokens, routedCost, baseCost };
        });
        if (values.json) {
          io.out(JSON.stringify({ cases: rows, routed, baseline, baselineModel: top }, null, 2));
          return 0;
        }
        for (const r of rows) {
          io.out(
            `${r.id.padEnd(28)} ${r.start.padEnd(10)} ~${usd(r.routedCost).padStart(9)}  ${r.why}`,
          );
        }
        io.out(
          `\nEstimated: routed ${usd(routed)}, always ${top} ${usd(baseline)}, both ${usd(routed + baseline)}.\n` +
            `Each case is assumed to make one call that writes ${String(config.budget.expectedOutputTokens)} ` +
            'output tokens; tool turns, escalations and retries add to this.',
        );
        return 0;
      }

      case 'eval': {
        const { router, traces } = await setup();
        const suite = await loadSuite(io, values.suite);
        const report = await runSuite(router, suite, {
          model: values.model,
          only: list(values.only),
          concurrency,
          store: traces,
          checks: BUILTIN_CHECKS,
          onCase: progress,
        });
        if (values.out) await io.writeText(values.out, JSON.stringify(report, null, 2));
        io.out(values.json ? JSON.stringify(report, null, 2) : renderReport(report));
        const min = values['min-pass'] === undefined ? undefined : Number(values['min-pass']);
        if (min !== undefined && !(report.summary.passRate >= min)) {
          io.err(
            `The pass rate, ${report.summary.passRate.toFixed(2)}, is below --min-pass ${String(min)}.`,
          );
          return 1;
        }
        return 0;
      }

      case 'bench': {
        const { config, pricing, router, traces } = await setup();
        const suite = await loadSuite(io, values.suite);
        const top = values.baseline ?? config.tiers.at(-1) ?? config.default;
        const shared = {
          only: list(values.only),
          concurrency,
          store: traces,
          checks: BUILTIN_CHECKS,
          onCase: progress,
        };
        io.err('Routed:');
        const routed = await runSuite(router, suite, {
          ...shared,
          label: `${suite.name} (routed)`,
        });
        io.err(`Always ${top}:`);
        const baseline = await runSuite(router, suite, {
          ...shared,
          model: top,
          label: `${suite.name} (always ${top})`,
        });
        const comparison = compare(routed, baseline);
        if (values.out) {
          await io.writeText(
            values.out,
            `${comparisonMarkdown(comparison, { date: io.today(), pricingVerified: pricing.lastVerified })}\n`,
          );
        }
        if (values.json) io.out(JSON.stringify(comparison, null, 2));
        else {
          io.out(renderComparison(comparison));
          if (routed.runId && baseline.runId) {
            io.out(`\nTrace runs: routed ${routed.runId}, baseline ${baseline.runId}`);
          }
        }
        return 0;
      }

      case 'runs': {
        const traces = await requireStore();
        const runs = traces.runs(values.limit ? whole(values.limit, '--limit') : 20);
        if (values.json) io.out(JSON.stringify(runs, null, 2));
        else if (runs.length === 0) io.out('No trace runs yet.');
        else {
          for (const r of runs) {
            const s = summaryOf(r.result);
            io.out(
              `${r.id.slice(0, 8)}  ${r.createdAt.slice(0, 19)}  ${r.kind.padEnd(6)}  ${r.label}${s ? `  (${s})` : ''}`,
            );
          }
        }
        return 0;
      }

      case 'show': {
        const traces = await requireStore();
        const id = required(rest[0], 'a run id');
        const runRow = traces.run(id);
        if (!runRow) throw new InputError(`No single run matches "${id}".`);
        const tasks = traces.spans(runRow.id).filter((s) => s.kind === 'task');
        if (values.json) io.out(JSON.stringify(tasks, null, 2));
        else {
          io.out(`${runRow.label} (${runRow.kind}, ${runRow.createdAt})`);
          for (const t of tasks) {
            const graded =
              typeof t.attrs['pass'] === 'boolean' ? (t.attrs['pass'] ? 'pass' : 'FAIL') : '';
            io.out(
              `  ${t.id.slice(0, 12)}  ${t.name.padEnd(28)} ${t.status.padEnd(8)} ${(t.model ?? '').padEnd(10)} ` +
                `${usd(t.costUsd ?? 0).padStart(9)}  ${graded}`,
            );
          }
        }
        return 0;
      }

      case 'view': {
        const traces = await requireStore();
        const id = required(rest[0], 'a run id');
        const runRow = traces.run(id);
        if (!runRow) throw new InputError(`No single run matches "${id}".`);
        const path = values.out ?? `work/trace-${runRow.id.slice(0, 8)}.html`;
        await io.writeText(path, renderTrace(runRow, traces.spans(runRow.id)));
        io.out(path);
        return 0;
      }

      case 'replay': {
        const id = required(rest[0], 'a task span id');
        const { router, traces } = await setup();
        if (!traces) throw new UsageError('replay reads the trace store; drop --no-trace.');
        const suiteCase = values.suite
          ? (await loadSuite(io, values.suite)).cases.find((c) => c.id === traces.span(id)?.name)
          : undefined;
        if (values.suite && !suiteCase)
          throw new InputError(`${values.suite} has no case for span ${id}.`);
        const r = await replay(router, traces, id, {
          model: values.model,
          system: values.system,
          prompt: values.prompt,
          tools: values['live-tools'] ? 'live' : 'recorded',
          escalate: values.escalate,
          checks: BUILTIN_CHECKS,
          expect: suiteCase?.expect,
        });
        if (values.json) {
          io.out(JSON.stringify({ ...r, result: undefined }, null, 2));
          return 0;
        }
        const graded = (e: readonly { pass: boolean }[] | undefined) =>
          e ? (e.every((x) => x.pass) ? 'pass' : 'fail') : 'not graded';
        const row = (name: string, a: string, b: string) => {
          io.out(`  ${name.padEnd(14)} ${a.padEnd(24)} ${b}`);
        };
        const o = r.original;
        const n = r.replay;
        io.out(
          `Replay of ${id} (tool calls: ${String(r.recordedTools)} from the recording, ${String(r.liveTools)} live)\n`,
        );
        row('', 'original', 'replay');
        row('model', o.model, n.model);
        row('status', o.status, n.status);
        row('graded', graded(o.expect), graded(n.expect));
        row('cost', usd(o.costUsd), usd(n.costUsd));
        row(
          'tokens in/out',
          `${String(o.inputTokens)}/${String(o.outputTokens)}`,
          `${String(n.inputTokens)}/${String(n.outputTokens)}`,
        );
        row('time', ms(o.durationMs), ms(n.durationMs));
        row('model calls', String(o.modelCalls), String(n.modelCalls));
        io.out('\nTool calls:');
        io.out(
          r.toolDiff.length ? r.toolDiff.map(([m, l]) => `  ${m} ${l}`).join('\n') : '  (none)',
        );
        io.out('\nAnswer:');
        io.out(r.textDiff.map(([m, l]) => `  ${m} ${l}`).join('\n'));
        if (r.runId) io.out(`\nTrace run: ${r.runId}`);
        return 0;
      }

      case 'stats': {
        const traces = await requireStore();
        const rows = traces.latency();
        if (values.json) io.out(JSON.stringify(rows, null, 2));
        else if (rows.length === 0) io.out('No successful model calls in the trace store yet.');
        else {
          for (const r of rows) {
            io.out(
              `${r.model.padEnd(28)} ${String(r.calls).padStart(5)} calls  p50 ${ms(r.p50)}  p90 ${ms(r.p90)}`,
            );
          }
        }
        return 0;
      }

      default:
        throw new UsageError(`Unknown command: ${command}. Run with --help for usage.`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(error.message);
      return 2;
    }
    if (
      error instanceof InputError ||
      error instanceof ConfigError ||
      error instanceof ReplayError ||
      error instanceof BudgetError
    ) {
      io.err(error.message);
      return 1;
    }
    if (isNodeError(error) && error.code.startsWith('ERR_PARSE_ARGS')) {
      io.err(`${error.message}\n\n${HELP}`);
      return 2;
    }
    if (isNodeError(error) && error.code === 'ENOENT') {
      io.err(error.message);
      return 1;
    }
    throw error;
  } finally {
    store?.close();
  }
}

function checksOf(text: string) {
  const parsed = checkSchema.array().safeParse(parseJsonText(text, '--accept'));
  if (!parsed.success) {
    throw new InputError(
      `--accept is not a list of checks: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
    );
  }
  return parsed.data;
}

function list(text: string | undefined): string[] | undefined {
  return text
    ? text
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
}

function describeResult(r: TaskResult): string {
  const path = r.attempts
    .map((a) => `${a.servedBy.join(' -> ') || a.model} (${a.status})`)
    .join(', then ');
  return [
    `\n[${r.status}] ${path}; started by ${r.decision.reason}`,
    `cost ${usd(r.costUsd)}, ${String(r.usage.inputTokens)} in / ${String(r.usage.outputTokens)} out, ${ms(r.durationMs)}`,
    ...(r.error ? [`why: ${r.error}`] : []),
    ...(r.notes.length ? [`notes: ${r.notes.join('; ')}`] : []),
    ...(r.spanId ? [`span ${r.spanId} (run ${r.runId ?? ''})`] : []),
  ].join('\n');
}

function summaryOf(result: unknown): string | undefined {
  if (result === null || typeof result !== 'object') return undefined;
  const s = (result as { summary?: { passed?: number; cases?: number; costUsd?: number } }).summary;
  if (s?.cases === undefined) return undefined;
  return `${String(s.passed ?? 0)}/${String(s.cases)} passed, ${usd(s.costUsd ?? 0)}`;
}

async function loadPricing(io: Io, path: string): Promise<Pricing> {
  const parsed = pricingSchema.safeParse(await readJson(io, path));
  if (!parsed.success) {
    throw new InputError(
      `${path} is not a valid pricing file:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`,
    );
  }
  return parsed.data;
}

async function loadSuite(io: Io, path: string | undefined): Promise<Suite> {
  const file = required(path, '--suite');
  const data = await readJson(io, file);
  try {
    return parseSuite(data);
  } catch (error) {
    throw new InputError(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readJson(io: Io, path: string): Promise<unknown> {
  return parseJsonText(await io.readText(path), path);
}

function parseJsonText(text: string, where: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new InputError(
      `${where} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function required(value: string | undefined, name: string): string {
  if (value === undefined || value === '')
    throw new UsageError(`Missing ${name}. Run with --help for usage.`);
  return value;
}

function whole(text: string, name: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1)
    throw new UsageError(`${name} must be a whole number of 1 or more.`);
  return n;
}

function isNodeError(error: unknown): error is Error & { code: string } {
  return error instanceof Error && typeof (error as { code?: unknown }).code === 'string';
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2));
}
