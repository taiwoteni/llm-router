import { describe, expect, it } from 'vitest';
import {
  ProviderError,
  type ModelRequest,
  type ModelResponse,
  type Provider,
} from '../../src/core/types.ts';
import { fakeProvider, lastToolResults, type FakeReply } from '../../src/providers/fake.ts';
import { Router } from '../../src/core/run.ts';
import { config, PRICING, router } from '../helpers.ts';

/** A fake provider whose replies depend on the model asked. */
function byModel(replies: Record<string, (request: ModelRequest, call: number) => FakeReply>) {
  return fakeProvider('p', (request, call) => {
    const reply = replies[request.model];
    if (!reply) throw new Error(`no script for ${request.model}`);
    return reply(request, call);
  });
}

const NUMBER = [{ type: 'regex' as const, pattern: '^\\d+$' }];

describe('Router.runTask', () => {
  it('answers on the starting model and prices the call', async () => {
    const p = byModel({ small: () => ({ text: 'Paris', outputTokens: 1000 }) });
    const { router: r } = router(p);
    const result = await r.runTask({ id: 't', prompt: 'Capital of France?' });
    expect(result).toMatchObject({ status: 'ok', model: 'small', text: 'Paris' });
    expect(result.decision).toEqual({ model: 'small', reason: 'default', notes: [] });
    expect(result.usage.outputTokens).toBe(1000);
    expect(result.costUsd).toBeCloseTo((result.usage.inputTokens * 0.1 + 1000 * 0.5) / 1e6, 12);
    expect(result.attempts).toHaveLength(1);
  });

  it('runs the tool loop: validates input, runs tools, feeds results back', async () => {
    const p = byModel({
      small: (request) => {
        const turn = request.messages.filter((m) => m.role === 'assistant').length;
        if (turn === 0) {
          return {
            calls: [
              { name: 'calculator', input: { expression: '6 * 7' } },
              { name: 'calculator', input: { expr: 'wrong field' } },
              { name: 'lookup_order', input: { order_id: 'A-1002' } },
              { name: 'lookup_order', input: { order_id: 'nope' } },
            ],
          };
        }
        return lastToolResults(request).join(' | ');
      },
    });
    const { router: r, store } = router(p);
    const result = await r.runTask({ id: 't', prompt: 'go', tools: ['calculator'] });
    // lookup_order wasn't offered to this task, so the model is told it doesn't exist.
    expect(result.toolCalls.map((c) => [c.name, c.isError])).toEqual([
      ['calculator', false],
      ['calculator', true],
      ['lookup_order', true],
      ['lookup_order', true],
    ]);
    expect(result.toolCalls[0]?.output).toBe('42');
    expect(result.toolCalls[1]?.output).toMatch(/does not match the tool's schema/);
    expect(result.toolCalls[2]?.output).toBe('There is no tool named "lookup_order".');
    expect(result.text).toContain('42 | The input does not match');
    const spans = store.spans(result.runId ?? '');
    expect(spans.map((s) => s.kind).sort()).toEqual(
      [
        'attempt',
        'model_call',
        'model_call',
        'task',
        'tool_call',
        'tool_call',
        'tool_call',
        'tool_call',
      ].sort(),
    );
    // Tool results go back as one user message of results, matched to their calls.
    const second = p.calls[1];
    const results = second?.messages.at(-1)?.content ?? [];
    expect(results.every((part) => part.type === 'tool_result')).toBe(true);
    expect(results).toHaveLength(4);
  });

  it('reports a tool that throws as an error result, not a crash', async () => {
    const p = byModel({
      small: (request) =>
        request.messages.length === 1
          ? { calls: [{ name: 'calculator', input: { expression: '1 / 0' } }] }
          : lastToolResults(request).join(''),
    });
    const { router: r } = router(p);
    const result = await r.runTask({ id: 't', prompt: 'go', tools: ['calculator'] });
    expect(result.status).toBe('ok');
    expect(result.toolCalls[0]).toMatchObject({ isError: true, output: 'division by zero' });
  });

  it('retries retryable failures with backoff, honouring retry-after', async () => {
    const p = byModel({
      small: (_r, call) =>
        call === 1
          ? new ProviderError('overloaded', 'busy')
          : call === 2
            ? new ProviderError('rate_limit', 'slow down', { retryAfter: 7 })
            : 'ok',
    });
    const { router: r, sleeps, store } = router(p);
    const result = await r.runTask({ id: 't', prompt: 'go' });
    expect(result).toMatchObject({ status: 'ok', text: 'ok' });
    expect(sleeps).toEqual([100, 7000]);
    expect(result.attempts[0]?.calls).toBe(3);
    const calls = store.spans(result.runId ?? '').filter((s) => s.kind === 'model_call');
    expect(calls.map((s) => s.status)).toEqual(['error', 'error', 'ok']);
    expect(calls[1]?.error).toMatch(/rate_limit: slow down/);
  });

  it('falls back when retries run out, and does not retry what cannot succeed', async () => {
    const p = byModel({
      small: () => new ProviderError('auth', 'bad key', { status: 401 }),
      mid: () => 'from mid',
    });
    const { router: r, sleeps } = router(p, { config: config({ fallbacks: { small: ['mid'] } }) });
    const result = await r.runTask({ id: 't', prompt: 'go' });
    expect(result).toMatchObject({ status: 'ok', model: 'mid', text: 'from mid' });
    expect(sleeps).toEqual([]);
    expect(result.attempts[0]?.servedBy).toEqual(['mid']);
  });

  it('on a refusal, carries on the same conversation on the fallback model', async () => {
    const p = byModel({
      small: (request) =>
        request.messages.length === 1
          ? { calls: [{ name: 'calculator', input: { expression: '2+2' } }] }
          : { stop: 'refusal' },
      mid: (request) =>
        `mid saw ${String(request.messages.length)} messages: ${lastToolResults(request).join('')}`,
    });
    const { router: r, store } = router(p, { config: config({ fallbacks: { small: ['mid'] } }) });
    const result = await r.runTask({ id: 't', prompt: 'go', tools: ['calculator'] });
    expect(result.text).toBe('mid saw 3 messages: 4');
    expect(result.attempts[0]?.servedBy).toEqual(['small', 'mid']);
    const statuses = store
      .spans(result.runId ?? '')
      .filter((s) => s.kind === 'model_call')
      .map((s) => `${s.name}:${s.status}`);
    expect(statuses).toEqual(['small:ok', 'small:refused', 'mid:ok']);
  });

  it('fails the task when every model in the chain fails', async () => {
    const p = byModel({ small: () => new ProviderError('server', 'down', { status: 500 }) });
    const { router: r, sleeps } = router(p, { config: config({ escalate: { maxSteps: 0 } }) });
    const result = await r.runTask({ id: 't', prompt: 'go' });
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/server \(HTTP 500\): down/);
    expect(sleeps).toEqual([100, 200]);
  });

  it('escalates a tier when the acceptance check fails, and keeps both attempts', async () => {
    const p = byModel({ small: () => 'I am not sure', mid: () => '42' });
    const { router: r } = router(p);
    const result = await r.runTask({ id: 't', prompt: 'go', accept: NUMBER });
    expect(result).toMatchObject({ status: 'ok', model: 'mid', text: '42' });
    expect(result.attempts.map((a) => [a.model, a.reason])).toEqual([
      ['small', 'default'],
      ['mid', 'escalated: failed regex /^\\d+$/ (no match for /^\\d+$/)'],
    ]);
    expect(result.costUsd).toBeCloseTo(
      result.attempts[0]!.costUsd + result.attempts[1]!.costUsd,
      12,
    );
    expect(result.notes).toEqual(['escalating to mid']);
  });

  it('stops escalating at maxSteps, or when told not to', async () => {
    const p = byModel({ small: () => 'no', mid: () => 'still no', big: () => '1' });
    const { router: r } = router(p);
    const once = await r.runTask({ id: 't', prompt: 'go', accept: NUMBER });
    expect(once).toMatchObject({ status: 'rejected', model: 'mid' });
    const pinned = await r.runTask({ id: 't', prompt: 'go', accept: NUMBER }, { escalate: false });
    expect(pinned.attempts).toHaveLength(1);
    const { router: twice } = router(p, { config: config({ escalate: { maxSteps: 2 } }) });
    expect((await twice.runTask({ id: 't', prompt: 'go', accept: NUMBER })).model).toBe('big');
  });

  it('stops the tool loop at maxTurns and when the budget runs out', async () => {
    const loop = byModel({
      small: () => ({ calls: [{ name: 'calculator', input: { expression: '1+1' } }] }),
    });
    const { router: r } = router(loop, {
      config: config({ maxTurns: 3, escalate: { maxSteps: 0 } }),
    });
    const capped = await r.runTask({ id: 't', prompt: 'go', tools: ['calculator'] });
    expect(capped).toMatchObject({ status: 'rejected', error: 'no answer after 3 model calls' });

    const pricey = byModel({
      small: () => ({
        calls: [{ name: 'calculator', input: { expression: '1' } }],
        outputTokens: 200_000,
      }),
    });
    const { router: b } = router(pricey, {
      config: config({ budget: { perTaskUsd: 0.25 }, escalate: { maxSteps: 0 } }),
    });
    const over = await b.runTask({ id: 't', prompt: 'go', tools: ['calculator'] });
    expect(over.attempts[0]?.status).toBe('over_budget');
    expect(over.attempts[0]?.calls).toBe(3);
  });

  it('marks an answer cut off at max_tokens', async () => {
    const p = byModel({ small: () => ({ text: 'The answer is', stop: 'max_tokens' }) });
    const { router: r } = router(p, { config: config({ escalate: { maxSteps: 0 } }) });
    const result = await r.runTask({ id: 't', prompt: 'go' });
    expect(result).toMatchObject({
      status: 'rejected',
      error: 'the answer was cut off at max_tokens',
    });
  });

  it('returns a failed result when nothing fits the budget, without calling a model', async () => {
    const p = byModel({});
    const { router: r } = router(p, { config: config({ budget: { perTaskUsd: 0.00001 } }) });
    const result = await r.runTask({ id: 't', prompt: 'go' });
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/No model fits/);
    expect(p.calls).toHaveLength(0);
  });

  it('rejects a task that names a tool the registry lacks', async () => {
    const { router: r } = router(byModel({}));
    await expect(r.runTask({ id: 't', prompt: 'go', tools: ['shell'] })).rejects.toThrow(
      /doesn't exist: "shell"/,
    );
  });

  it('sends a provider its own raw content back on the next turn', async () => {
    const seen: unknown[] = [];
    const provider: Provider = {
      name: 'p',
      complete(request): Promise<ModelResponse> {
        seen.push(request.messages.find((m) => m.role === 'assistant')?.raw);
        const first = request.messages.length === 1;
        return Promise.resolve({
          parts: first
            ? [{ type: 'tool_call', id: 'c1', name: 'calculator', input: { expression: '1+2' } }]
            : [{ type: 'text', text: 'done' }],
          stop: first ? 'tool_use' : 'end',
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
          servedModel: request.model,
          raw: {
            format: 'anthropic',
            content: [{ type: 'thinking', thinking: '', signature: 'sig' }],
          },
        });
      },
    };
    const { router: r } = router(provider);
    await r.runTask({ id: 't', prompt: 'go', tools: ['calculator'] });
    expect(seen).toEqual([
      undefined,
      { format: 'anthropic', content: [{ type: 'thinking', thinking: '', signature: 'sig' }] },
    ]);
  });

  it('works without a trace store', async () => {
    const plain = new Router({
      config: config(),
      pricing: PRICING,
      providers: { p: byModel({ small: () => 'hi' }) },
    });
    const result = await plain.runTask({ id: 't', prompt: 'go' });
    expect(result).toMatchObject({ status: 'ok', runId: undefined, spanId: undefined });
  });

  it('reports a provider the config names but nobody set up', async () => {
    const { router: r } = router(byModel({}), { providers: {} });
    const result = await r.runTask({ id: 't', prompt: 'go' }, { escalate: false });
    expect(result.error).toBe('small: provider "p" is not set up');
  });
});
