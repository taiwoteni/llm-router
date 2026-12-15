import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Usage } from '../core/types.ts';

export type SpanKind = 'task' | 'attempt' | 'model_call' | 'tool_call';
export type SpanStatus = 'ok' | 'error' | 'rejected' | 'refused';

export interface SpanRow {
  readonly id: string;
  readonly runId: string;
  readonly parentId: string | null;
  readonly kind: SpanKind;
  readonly name: string;
  readonly model: string | null;
  readonly provider: string | null;
  readonly startedAt: string;
  /** Milliseconds since the epoch, with a fraction: for ordering and drawing. */
  readonly startMs: number;
  readonly durationMs: number;
  readonly status: SpanStatus;
  readonly error: string | null;
  readonly usage: Usage | null;
  readonly costUsd: number | null;
  readonly input: unknown;
  readonly output: unknown;
  readonly attrs: Readonly<Record<string, unknown>>;
}

export interface RunRow {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly createdAt: string;
  readonly parentRunId: string | null;
  readonly config: unknown;
  /** What the run reported when it finished, such as an eval summary. */
  readonly result: unknown;
}

/**
 * What is written to the trace store. `full` keeps prompts and outputs as they were; `redacted` (the
 * default) replaces anything matching a pattern first; `none` keeps only sizes, models, tokens, cost
 * and timing. Replay needs `full` or `redacted`: it re-runs the stored task.
 */
export interface TraceOptions {
  readonly content?: 'full' | 'redacted' | 'none';
  /** Extra patterns to redact, as regular expression sources. */
  readonly patterns?: readonly string[];
  /** A last hook over every stored value, after the patterns. */
  readonly redact?: (value: unknown) => unknown;
}

/** Secrets and personal details that turn up in prompts. A starting point, not a guarantee. */
export const DEFAULT_PATTERNS: readonly string[] = [
  String.raw`sk-ant-[A-Za-z0-9_-]{10,}`,
  String.raw`\bsk-[A-Za-z0-9_-]{16,}`,
  String.raw`\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}`,
  String.raw`\bAKIA[0-9A-Z]{16}\b`,
  String.raw`(?<=[Bb]earer\s)[A-Za-z0-9._~+/=-]{16,}`,
  String.raw`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`,
  String.raw`\b(?:\d[ -]?){13,19}\b`,
];

/**
 * The two filters the store applies: `content` for prompts, outputs and tool inputs (which `none`
 * drops), and `attrs` for span attributes, which are always kept but are pattern-masked unless the
 * mode is `full`, since an eval's grading attributes can hold right answers with personal details.
 */
export function redactor(options: TraceOptions = {}): {
  content: (value: unknown) => unknown;
  attrs: (value: Record<string, unknown>) => Record<string, unknown>;
} {
  const mode = options.content ?? 'redacted';
  const patterns = [...DEFAULT_PATTERNS, ...(options.patterns ?? [])].map(
    (p) => new RegExp(p, 'g'),
  );
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return patterns.reduce((s, re) => s.replace(re, '[redacted]'), value);
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };
  const hook = (value: unknown) => (options.redact ? options.redact(value) : value);
  return {
    content: (value) => {
      if (value === undefined) return undefined;
      if (mode === 'none') return { omitted: true, chars: JSON.stringify(value).length };
      return hook(mode === 'full' ? value : walk(value));
    },
    attrs: (value) => (mode === 'full' ? value : (hook(walk(value)) as Record<string, unknown>)),
  };
}

export interface OpenSpan {
  readonly id: string;
  readonly runId: string;
  end(result: {
    status: SpanStatus;
    output?: unknown;
    error?: string | undefined;
    usage?: Usage | undefined;
    costUsd?: number | undefined;
    model?: string | undefined;
    attrs?: Record<string, unknown>;
  }): SpanRow;
}

/** Traces in SQLite: one file, or ":memory:" for tests. */
export class TraceStore {
  readonly #db: DatabaseSync;
  readonly #redact: ReturnType<typeof redactor>;
  readonly #now: () => number;
  /** Start order, to break ties between spans that started in the same instant. */
  #seq = 0;

  constructor(path: string, options: TraceOptions & { now?: () => number } = {}) {
    this.#db = new DatabaseSync(path);
    this.#redact = redactor(options);
    this.#now = options.now ?? (() => performance.timeOrigin + performance.now());
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL,
        parent_run_id TEXT, config_json TEXT, result_json TEXT
      );
      CREATE TABLE IF NOT EXISTS spans (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), parent_id TEXT,
        kind TEXT NOT NULL, name TEXT NOT NULL, model TEXT, provider TEXT,
        started_at TEXT NOT NULL, start_ms REAL NOT NULL, seq INTEGER NOT NULL, duration_ms REAL NOT NULL, status TEXT NOT NULL, error TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
        cost_usd REAL, input_json TEXT, output_json TEXT, attrs_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS spans_run ON spans(run_id, start_ms, seq);
      CREATE INDEX IF NOT EXISTS spans_parent ON spans(parent_id);
    `);
  }

  startRun(kind: string, label: string, config?: unknown, parentRunId?: string): string {
    const id = randomUUID();
    this.#db
      .prepare(
        'INSERT INTO runs (id, kind, label, created_at, parent_run_id, config_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(id, kind, label, new Date(this.#now()).toISOString(), parentRunId ?? null, json(config));
    return id;
  }

  /** Records what a run produced, such as an eval summary. */
  finishRun(id: string, result: unknown): void {
    this.#db.prepare('UPDATE runs SET result_json = ? WHERE id = ?').run(json(result), id);
  }

  /** Merges attributes into a span that has already ended, such as an eval's grading of a task. */
  annotate(spanId: string, attrs: Record<string, unknown>): void {
    const row = this.#db.prepare('SELECT attrs_json FROM spans WHERE id = ?').get(spanId);
    if (!row) return;
    const merged = {
      ...(parse(row['attrs_json']) as Record<string, unknown>),
      ...this.#redact.attrs(attrs),
    };
    this.#db
      .prepare('UPDATE spans SET attrs_json = ? WHERE id = ?')
      .run(JSON.stringify(merged), spanId);
  }

  /** Opens a span; it is written when it ends, with its duration. */
  start(span: {
    runId: string;
    parentId?: string | null;
    kind: SpanKind;
    name: string;
    model?: string;
    provider?: string;
    input?: unknown;
    attrs?: Record<string, unknown>;
  }): OpenSpan {
    const id = randomUUID();
    const started = this.#now();
    const seq = this.#seq++;
    const input = this.#redact.content(span.input);
    return {
      id,
      runId: span.runId,
      end: (result) => {
        const row: SpanRow = {
          id,
          runId: span.runId,
          parentId: span.parentId ?? null,
          kind: span.kind,
          name: span.name,
          model: result.model ?? span.model ?? null,
          provider: span.provider ?? null,
          startedAt: new Date(started).toISOString(),
          startMs: started,
          durationMs: Math.max(0, this.#now() - started),
          status: result.status,
          error: result.error ?? null,
          usage: result.usage ?? null,
          costUsd: result.costUsd ?? null,
          input,
          output: this.#redact.content(result.output),
          attrs: this.#redact.attrs({ ...span.attrs, ...result.attrs }),
        };
        this.#db
          .prepare(
            `INSERT INTO spans (id, run_id, parent_id, kind, name, model, provider, started_at, start_ms, seq,
              duration_ms, status, error, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
              cost_usd, input_json, output_json, attrs_json)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            row.id,
            row.runId,
            row.parentId,
            row.kind,
            row.name,
            row.model,
            row.provider,
            row.startedAt,
            row.startMs,
            seq,
            row.durationMs,
            row.status,
            row.error,
            row.usage?.inputTokens ?? null,
            row.usage?.outputTokens ?? null,
            row.usage?.cacheReadTokens ?? null,
            row.usage?.cacheWriteTokens ?? null,
            row.costUsd,
            json(row.input),
            json(row.output),
            JSON.stringify(row.attrs),
          );
        return row;
      },
    };
  }

  runs(limit = 20): RunRow[] {
    return this.#db
      .prepare('SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit)
      .map(toRun);
  }

  /** A run by id or by the start of its id. */
  run(id: string): RunRow | undefined {
    const rows = this.#db.prepare('SELECT * FROM runs WHERE id LIKE ? LIMIT 2').all(`${id}%`);
    return rows.length === 1 && rows[0] ? toRun(rows[0]) : undefined;
  }

  spans(runId: string): SpanRow[] {
    return this.#db
      .prepare('SELECT * FROM spans WHERE run_id = ? ORDER BY start_ms, seq')
      .all(runId)
      .map(toSpan);
  }

  /** A span by id or by the start of its id. */
  span(id: string): SpanRow | undefined {
    const rows = this.#db.prepare('SELECT * FROM spans WHERE id LIKE ? LIMIT 2').all(`${id}%`);
    return rows.length === 1 && rows[0] ? toSpan(rows[0]) : undefined;
  }

  /** A span and everything under it, in the order they started. */
  subtree(id: string): SpanRow[] {
    const root = this.span(id);
    if (!root) return [];
    const all = this.spans(root.runId);
    const inside = new Set([root.id]);
    // Parents start before their children, but walk to a fixed point rather than trust timestamps.
    for (let grew = true; grew;) {
      grew = false;
      for (const s of all) {
        if (!inside.has(s.id) && s.parentId !== null && inside.has(s.parentId)) {
          inside.add(s.id);
          grew = true;
        }
      }
    }
    return all.filter((s) => inside.has(s.id));
  }

  /** Median and 90th-percentile duration of successful model calls, per model. */
  latency(): { model: string; calls: number; p50: number; p90: number }[] {
    const rows = this.#db
      .prepare(
        "SELECT model, duration_ms FROM spans WHERE kind = 'model_call' AND status = 'ok' AND model IS NOT NULL",
      )
      .all();
    const byModel = new Map<string, number[]>();
    for (const r of rows) {
      const list = byModel.get(String(r['model'])) ?? [];
      list.push(Number(r['duration_ms']));
      byModel.set(String(r['model']), list);
    }
    return [...byModel].map(([model, list]) => {
      list.sort((a, b) => a - b);
      const at = (p: number) =>
        list[Math.min(list.length - 1, Math.ceil(p * list.length) - 1)] ?? 0;
      return { model, calls: list.length, p50: at(0.5), p90: at(0.9) };
    });
  }

  close(): void {
    this.#db.close();
  }
}

function json(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function parse(text: unknown): unknown {
  return typeof text === 'string' ? (JSON.parse(text) as unknown) : undefined;
}

/** A nullable text column. */
function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function toRun(r: Record<string, unknown>): RunRow {
  return {
    id: String(r['id']),
    kind: String(r['kind']),
    label: String(r['label']),
    createdAt: String(r['created_at']),
    parentRunId: text(r['parent_run_id']),
    config: parse(r['config_json']),
    result: parse(r['result_json']),
  };
}

function toSpan(r: Record<string, unknown>): SpanRow {
  const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  const inputTokens = num(r['input_tokens']);
  return {
    id: String(r['id']),
    runId: String(r['run_id']),
    parentId: text(r['parent_id']),
    kind: String(r['kind']) as SpanKind,
    name: String(r['name']),
    model: text(r['model']),
    provider: text(r['provider']),
    startedAt: String(r['started_at']),
    startMs: Number(r['start_ms']),
    durationMs: Number(r['duration_ms']),
    status: String(r['status']) as SpanStatus,
    error: text(r['error']),
    usage:
      inputTokens === null
        ? null
        : {
            inputTokens,
            outputTokens: num(r['output_tokens']) ?? 0,
            cacheReadTokens: num(r['cache_read_tokens']) ?? 0,
            cacheWriteTokens: num(r['cache_write_tokens']) ?? 0,
          },
    costUsd: num(r['cost_usd']),
    input: parse(r['input_json']),
    output: parse(r['output_json']),
    attrs: (parse(r['attrs_json']) ?? {}) as Record<string, unknown>,
  };
}
