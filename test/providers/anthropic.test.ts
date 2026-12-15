import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '../../src/core/types.ts';
import { anthropicProvider, toProviderError } from '../../src/providers/anthropic.ts';

function client(respond: (body: Record<string, unknown>) => Response) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    bodies.push(body);
    return Promise.resolve(respond(body));
  };
  return { bodies, client: new Anthropic({ apiKey: 'test-key', maxRetries: 0, fetch }) };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const message = (content: unknown[], stop = 'end_turn') => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content,
  stop_reason: stop,
  stop_sequence: null,
  usage: {
    input_tokens: 120,
    output_tokens: 30,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: null,
  },
});

describe('anthropicProvider', () => {
  it('maps the request and the response, hiding thinking but keeping it for the next turn', async () => {
    const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
    const { client: c, bodies } = client(() =>
      json(
        200,
        message(
          [
            thinking,
            { type: 'text', text: 'Let me look.' },
            { type: 'tool_use', id: 'tu_1', name: 'calculator', input: { expression: '1+1' } },
          ],
          'tool_use',
        ),
      ),
    );
    const p = anthropicProvider({ client: c });
    const response = await p.complete({
      model: 'claude-haiku-5-5',
      system: 'Be brief.',
      maxTokens: 16000,
      effort: 'low',
      tools: [{ name: 'calculator', description: 'adds', inputSchema: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    expect(bodies[0]).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 16000,
      system: 'Be brief.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ name: 'calculator', description: 'adds', input_schema: { type: 'object' } }],
      output_config: { effort: 'low' },
    });
    expect(response.parts).toEqual([
      { type: 'text', text: 'Let me look.' },
      { type: 'tool_call', id: 'tu_1', name: 'calculator', input: { expression: '1+1' } },
    ]);
    expect(response.stop).toBe('tool_use');
    expect(response.usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 50,
      cacheWriteTokens: 0,
    });

    // Next turn: the assistant message goes back exactly as Claude sent it, thinking included.
    await p.complete({
      model: 'claude-haiku-5-5',
      maxTokens: 100,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: response.parts, raw: response.raw },
        {
          role: 'user',
          content: [{ type: 'tool_result', callId: 'tu_1', content: 'bad', isError: true }],
        },
      ],
    });
    const sent = bodies[1]?.['messages'] as { content: unknown }[];
    expect(sent[1]?.content).toEqual([
      thinking,
      { type: 'text', text: 'Let me look.' },
      { type: 'tool_use', id: 'tu_1', name: 'calculator', input: { expression: '1+1' } },
    ]);
    expect(sent[2]?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'tu_1', content: 'bad', is_error: true },
    ]);
  });

  it('rebuilds an assistant turn from parts when the raw content is from another provider', async () => {
    const { client: c, bodies } = client(() => json(200, message([{ type: 'text', text: 'ok' }])));
    await anthropicProvider({ client: c }).complete({
      model: 'm',
      maxTokens: 10,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'q' }] },
        {
          role: 'assistant',
          content: [{ type: 'text', text: 'a' }],
          raw: { format: 'openai', content: {} },
        },
        { role: 'user', content: [{ type: 'text', text: 'q2' }] },
      ],
    });
    expect((bodies[0]?.['messages'] as { content: unknown }[])[1]?.content).toEqual([
      { type: 'text', text: 'a' },
    ]);
  });

  it.each([
    ['refusal', 'refusal'],
    ['max_tokens', 'max_tokens'],
    ['model_context_window_exceeded', 'max_tokens'],
    ['stop_sequence', 'end'],
    ['pause_turn', 'other'],
  ])('maps stop reason %s to %s', async (stop, expected) => {
    const { client: c } = client(() => json(200, message([], stop)));
    expect(
      (await anthropicProvider({ client: c }).complete({ model: 'm', maxTokens: 1, messages: [] }))
        .stop,
    ).toBe(expected);
  });

  it.each([
    [429, 'rate_limit'],
    [529, 'overloaded'],
    [500, 'server'],
    [503, 'server'],
    [408, 'timeout'],
    [401, 'auth'],
    [403, 'auth'],
    [400, 'bad_request'],
    [404, 'other'],
  ])('maps HTTP %i to %s', async (status, kind) => {
    const { client: c } = client(() =>
      json(
        status,
        { type: 'error', error: { type: 'x', message: 'nope' } },
        { 'retry-after': '3' },
      ),
    );
    const error = await anthropicProvider({ client: c })
      .complete({ model: 'm', maxTokens: 1, messages: [] })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ kind, status, retryAfter: 3 });
  });

  it('maps connection failures and missing credentials', async () => {
    const down = new Anthropic({
      apiKey: 'k',
      maxRetries: 0,
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    await expect(
      anthropicProvider({ client: down }).complete({ model: 'm', maxTokens: 1, messages: [] }),
    ).rejects.toMatchObject({
      kind: 'network',
    });
    expect(toProviderError(new Anthropic.CredentialsError('none'))).toMatchObject({
      kind: 'auth',
      message: expect.stringMatching(/ant auth login/) as unknown,
    });
    expect(toProviderError(new Error('odd'))).toMatchObject({ kind: 'other', message: 'odd' });
  });
});
