import { describe, expect, it } from 'vitest';
import { openAICompatibleProvider } from '../../src/providers/openai-compatible.ts';

function server(respond: () => Response) {
  const requests: {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
  }[] = [];
  const fetch = (url: string, init?: RequestInit) => {
    requests.push({
      url,
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(init?.body as string) as Record<string, unknown>,
    });
    return Promise.resolve(respond());
  };
  return { requests, fetch: fetch as typeof globalThis.fetch };
}

const ok = (message: unknown, finish = 'stop') =>
  new Response(
    JSON.stringify({
      model: 'served-model',
      choices: [{ finish_reason: finish, message }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_tokens_details: { cached_tokens: 40 },
      },
    }),
    { status: 200 },
  );

describe('openAICompatibleProvider', () => {
  it('sends chat completions with tools and tool results, and reads tool calls back', async () => {
    const s = server(() =>
      ok(
        {
          content: null,
          tool_calls: [
            { id: 'c2', function: { name: 'calculator', arguments: '{"expression":"2*3"}' } },
          ],
        },
        'tool_calls',
      ),
    );
    const p = openAICompatibleProvider({
      name: 'o',
      baseUrl: 'http://localhost:11434/v1/',
      apiKey: 'k',
      fetch: s.fetch,
    });
    const response = await p.complete({
      model: 'qwen3:8b',
      system: 'sys',
      maxTokens: 500,
      tools: [{ name: 'calculator', description: 'd', inputSchema: { type: 'object' } }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [
            { type: 'tool_call', id: 'c1', name: 'calculator', input: { expression: '1' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', callId: 'c1', content: '1' }] },
      ],
    });
    const request = s.requests[0];
    expect(request?.url).toBe('http://localhost:11434/v1/chat/completions');
    expect(request?.headers['authorization']).toBe('Bearer k');
    expect(request?.body).toEqual({
      model: 'qwen3:8b',
      max_tokens: 500,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'calculator', arguments: '{"expression":"1"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: '1' },
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'calculator', description: 'd', parameters: { type: 'object' } },
        },
      ],
    });
    expect(response).toMatchObject({
      stop: 'tool_use',
      servedModel: 'served-model',
      parts: [{ type: 'tool_call', id: 'c2', name: 'calculator', input: { expression: '2*3' } }],
      usage: { inputTokens: 60, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 },
    });
  });

  it('uses max_completion_tokens when told, and maps refusals and lengths', async () => {
    const s = server(() => ok({ content: 'no', refusal: 'I cannot help with that' }));
    const p = openAICompatibleProvider({
      name: 'o',
      baseUrl: 'https://x/v1',
      maxTokensField: 'max_completion_tokens',
      fetch: s.fetch,
    });
    const r = await p.complete({ model: 'm', maxTokens: 9, messages: [] });
    expect(s.requests[0]?.body['max_completion_tokens']).toBe(9);
    expect(s.requests[0]?.headers['authorization']).toBeUndefined();
    expect(r.stop).toBe('refusal');
    const cut = openAICompatibleProvider({
      name: 'o',
      baseUrl: 'https://x/v1',
      fetch: server(() => ok({ content: 'a' }, 'length')).fetch,
    });
    expect((await cut.complete({ model: 'm', maxTokens: 9, messages: [] })).stop).toBe(
      'max_tokens',
    );
  });

  it('keeps malformed tool arguments as text so validation can reject them', async () => {
    const s = server(() =>
      ok(
        { content: '', tool_calls: [{ id: 'c', function: { name: 't', arguments: '{oops' } }] },
        'tool_calls',
      ),
    );
    const r = await openAICompatibleProvider({
      name: 'o',
      baseUrl: 'https://x',
      fetch: s.fetch,
    }).complete({ model: 'm', maxTokens: 1, messages: [] });
    expect(r.parts).toEqual([{ type: 'tool_call', id: 'c', name: 't', input: '{oops' }]);
  });

  it.each([
    [429, 'rate_limit'],
    [500, 'server'],
    [503, 'overloaded'],
    [401, 'auth'],
    [400, 'bad_request'],
  ])('maps HTTP %i to %s', async (status, kind) => {
    const s = server(() => new Response('boom', { status, headers: { 'retry-after': '2' } }));
    await expect(
      openAICompatibleProvider({ name: 'o', baseUrl: 'https://x', fetch: s.fetch }).complete({
        model: 'm',
        maxTokens: 1,
        messages: [],
      }),
    ).rejects.toMatchObject({ kind, status, retryAfter: 2 });
  });

  it('maps network failures and unexpected bodies', async () => {
    const down = (() => Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    await expect(
      openAICompatibleProvider({ name: 'o', baseUrl: 'https://x', fetch: down }).complete({
        model: 'm',
        maxTokens: 1,
        messages: [],
      }),
    ).rejects.toMatchObject({ kind: 'network' });
    const odd = server(() => new Response('{"nope": true}', { status: 200 }));
    await expect(
      openAICompatibleProvider({ name: 'o', baseUrl: 'https://x', fetch: odd.fetch }).complete({
        model: 'm',
        maxTokens: 1,
        messages: [],
      }),
    ).rejects.toMatchObject({ kind: 'other' });
  });
});
