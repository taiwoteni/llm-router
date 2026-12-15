import { describe, expect, it } from 'vitest';
import { redactor, TraceStore } from '../../src/trace/store.ts';

describe('redaction', () => {
  // Fake credentials, split so secret scanners don't mistake the fixture for a leak.
  const aws = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
  const text =
    'key sk-ant-api03-abcdefghijklmnop, other sk-proj-ABCDEFGHIJKLMNOPQRST, github_pat_ABCDEFGHIJKLMNOPQRSTUVWX, ' +
    'Bearer eyJhbGciOiJIUzI1NiJ9.payload, mail ada@example.com, card 4111 1111 1111 1111, ' +
    `${aws}, order A-1003`;

  it('masks keys, tokens, emails and card numbers by default, and leaves the rest', () => {
    const masked = redactor().content({ prompt: text, nested: [text] }) as {
      prompt: string;
      nested: string[];
    };
    expect(masked.prompt).toBe(
      'key [redacted], other [redacted], [redacted], Bearer [redacted], mail [redacted], card [redacted], [redacted], order A-1003',
    );
    expect(masked.nested[0]).toBe(masked.prompt);
  });

  it('adds configured patterns and runs the hook last', () => {
    const r = redactor({ patterns: ['A-\\d{4}'], redact: (v) => ({ wrapped: v }) });
    expect(r.content('order A-1003')).toEqual({ wrapped: 'order [redacted]' });
  });

  it('keeps everything in full mode and only sizes in none mode', () => {
    expect(redactor({ content: 'full' }).content(text)).toBe(text);
    expect(redactor({ content: 'none' }).content({ a: 'abc' })).toEqual({
      omitted: true,
      chars: 11,
    });
    // Attributes are kept in none mode, still masked.
    expect(redactor({ content: 'none' }).attrs({ email: 'ada@example.com', n: 1 })).toEqual({
      email: '[redacted]',
      n: 1,
    });
  });
});

describe('TraceStore', () => {
  it('records runs and spans, with tokens, cost and a tree', () => {
    let now = 1_000;
    const store = new TraceStore(':memory:', { now: () => now });
    const run = store.startRun('eval', 'demo', { x: 1 });
    const task = store.start({
      runId: run,
      kind: 'task',
      name: 't1',
      input: { prompt: 'hi ada@example.com' },
    });
    const call = store.start({
      runId: run,
      parentId: task.id,
      kind: 'model_call',
      name: 'small',
      model: 'm',
      provider: 'p',
    });
    now += 250;
    call.end({
      status: 'ok',
      output: 'hello',
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0 },
      costUsd: 0.001,
      attrs: { try: 1 },
    });
    task.end({ status: 'ok', costUsd: 0.001 });
    store.annotate(task.id, { pass: true, expect: ['ada@example.com'] });
    store.finishRun(run, { summary: { cases: 1 } });

    const spans = store.spans(run);
    expect(spans.map((s) => s.kind)).toEqual(['task', 'model_call']);
    expect(spans[1]).toMatchObject({
      parentId: task.id,
      durationMs: 250,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 0 },
      costUsd: 0.001,
      output: 'hello',
      attrs: { try: 1 },
    });
    expect(spans[0]?.input).toEqual({ prompt: 'hi [redacted]' });
    expect(spans[0]?.attrs).toEqual({ pass: true, expect: ['[redacted]'] });
    expect(store.run(run.slice(0, 8))).toMatchObject({
      kind: 'eval',
      label: 'demo',
      config: { x: 1 },
      result: { summary: { cases: 1 } },
    });
    expect(store.span(call.id.slice(0, 8))?.name).toBe('small');
    expect(store.subtree(task.id).map((s) => s.id)).toEqual([task.id, call.id]);
    expect(store.subtree('nope')).toEqual([]);
    expect(store.runs()).toHaveLength(1);
    expect(store.latency()).toEqual([{ model: 'm', calls: 1, p50: 250, p90: 250 }]);
    store.close();
  });
});
