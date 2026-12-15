import { describe, expect, it } from 'vitest';
import { runSuite, parseSuite } from '../../src/eval/suite.ts';
import { fakeProvider, lastToolResults } from '../../src/providers/fake.ts';
import { diffLines, replay, ReplayError, stable } from '../../src/trace/replay.ts';
import { renderTrace } from '../../src/trace/view.ts';
import { router } from '../helpers.ts';

// Looks up an order, then answers with the status; "small" answers in lower case, "big" in capitals.
const provider = () =>
  fakeProvider('p', (request) => {
    if (request.messages.length === 1)
      return { calls: [{ name: 'lookup_order', input: { order_id: 'A-1004' } }] };
    const order = JSON.parse(lastToolResults(request)[0] ?? '{}') as { status?: string };
    const status = order.status ?? 'unknown';
    return request.model === 'big' ? `Status:\n${status.toUpperCase()}` : `Status:\n${status}`;
  });

const suite = parseSuite({
  name: 'r',
  cases: [
    {
      id: 'status',
      prompt: 'Status of A-1004?',
      tools: ['lookup_order'],
      expect: [{ type: 'contains', value: 'cancelled' }],
    },
  ],
});

async function recorded() {
  const setup = router(provider());
  const report = await runSuite(setup.router, suite, { store: setup.store });
  const span = report.cases[0]?.spanId ?? '';
  return { ...setup, span };
}

describe('replay', () => {
  it('re-runs a stored task on another model with recorded tool results, and diffs it', async () => {
    const { router: r, store, span } = await recorded();
    const result = await replay(r, store, span.slice(0, 10), { model: 'big' });
    expect(result.recordedTools).toBe(1);
    expect(result.liveTools).toBe(0);
    expect(result.original).toMatchObject({
      model: 'small',
      status: 'ok',
      tools: ['lookup_order({"order_id":"A-1004"})'],
    });
    expect(result.replay).toMatchObject({
      model: 'big',
      status: 'ok',
      tools: ['lookup_order({"order_id":"A-1004"})'],
    });
    expect(result.original.expect?.[0]?.pass).toBe(true);
    expect(result.replay.expect?.[0]?.pass).toBe(false);
    expect(result.textDiff).toEqual([
      [' ', 'Status:'],
      ['-', 'cancelled'],
      ['+', 'CANCELLED'],
    ]);
    expect(result.toolDiff).toEqual([[' ', 'lookup_order({"order_id":"A-1004"})']]);
    // The replay is its own run, linked to the original.
    const run = store.run(result.runId ?? '');
    expect(run?.kind).toBe('replay');
    expect(run?.parentRunId).toBe(store.span(span)?.runId);
  });

  it('grades with the checks it is given, and can run tools live or change the prompt', async () => {
    const { router: r, store, span } = await recorded();
    const result = await replay(r, store, span, {
      tools: 'live',
      prompt: 'Status of A-1004, please?',
      expect: [{ type: 'contains', value: 'Status' }],
    });
    expect(result.liveTools).toBe(1);
    expect(result.recordedTools).toBe(0);
    expect(result.original.expect?.[0]?.pass).toBe(true);
    expect(result.replay.model).toBe('small');
    expect(result.result.attempts[0]?.reason).toBe('default');
  });

  it('refuses spans that are not tasks, unknown ids, and traces stored without content', async () => {
    const { router: r, store, span } = await recorded();
    const child = store.subtree(span)[1]?.id ?? '';
    await expect(replay(r, store, child)).rejects.toThrow(/is a attempt, not a task/);
    await expect(replay(r, store, 'zzz')).rejects.toThrow(ReplayError);

    const blind = router(provider(), { trace: { content: 'none' } });
    const report = await runSuite(blind.router, suite, { store: blind.store });
    await expect(replay(blind.router, blind.store, report.cases[0]?.spanId ?? '')).rejects.toThrow(
      /without its content/,
    );
  });

  it('renders the run as a self-contained page', async () => {
    const { store, span } = await recorded();
    const runId = store.span(span)?.runId ?? '';
    const run = store.run(runId);
    if (!run) throw new Error('no run');
    const html = renderTrace(run, store.spans(runId));
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).not.toMatch(/<script|https?:\/\/(?!www\.w3)/);
    expect(html).toContain('1 / 1</b><span>passed grading');
    expect(html.match(/<details class="row /g)).toHaveLength(5);
    expect(html).toContain('<span class="kind">tool call</span> lookup_order');
    expect(html).toContain('&#34;order_id&#34;: &#34;A-1004&#34;');
  });
});

describe('diffLines and stable', () => {
  it('finds the longest common subsequence', () => {
    expect(diffLines(['a', 'b', 'c'], ['a', 'x', 'c', 'd'])).toEqual([
      [' ', 'a'],
      ['-', 'b'],
      ['+', 'x'],
      [' ', 'c'],
      ['+', 'd'],
    ]);
    expect(diffLines([], ['a'])).toEqual([['+', 'a']]);
    expect(diffLines(['a'], [])).toEqual([['-', 'a']]);
  });

  it('serialises objects with sorted keys', () => {
    expect(stable({ b: 1, a: { d: [1, { f: 1, e: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[1,{"e":2,"f":1}]},"b":1}',
    );
  });
});
