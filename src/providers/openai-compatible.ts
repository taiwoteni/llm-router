import { z } from 'zod';
import {
  ProviderError,
  type FailureKind,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type Provider,
  type StopReason,
  type TextPart,
  type ToolCallPart,
} from '../core/types.ts';

export interface OpenAICompatibleOptions {
  readonly name: string;
  /** For example https://api.openai.com/v1, https://openrouter.ai/api/v1 or http://localhost:11434/v1. */
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  /**
   * OpenAI's newer models take `max_completion_tokens`; many compatible servers only know `max_tokens`.
   */
  readonly maxTokensField?: 'max_tokens' | 'max_completion_tokens';
  readonly timeout?: number | undefined;
  readonly fetch?: typeof fetch;
}

const responseSchema = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        finish_reason: z.string().nullable().optional(),
        message: z.object({
          content: z.string().nullable().optional(),
          refusal: z.string().nullable().optional(),
          tool_calls: z
            .array(
              z.object({
                id: z.string(),
                function: z.object({ name: z.string(), arguments: z.string() }),
              }),
            )
            .nullable()
            .optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      prompt_tokens_details: z
        .object({ cached_tokens: z.number().optional() })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
});

/** Any server that speaks the OpenAI Chat Completions format. Uses fetch; no SDK. */
export function openAICompatibleProvider(options: OpenAICompatibleOptions): Provider {
  const doFetch = options.fetch ?? fetch;
  const url = `${options.baseUrl.replace(/\/+$/, '')}/chat/completions`;

  return {
    name: options.name,
    async complete(request: ModelRequest): Promise<ModelResponse> {
      const body = {
        model: request.model,
        messages: toMessages(request),
        [options.maxTokensField ?? 'max_tokens']: request.maxTokens,
        ...(request.tools?.length
          ? {
              tools: request.tools.map((t) => ({
                type: 'function',
                function: { name: t.name, description: t.description, parameters: t.inputSchema },
              })),
            }
          : {}),
      };

      let res: Response;
      try {
        res = await doFetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(options.timeout ?? 600_000),
        });
      } catch (error) {
        const kind =
          error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network';
        throw new ProviderError(kind, error instanceof Error ? error.message : String(error), {
          cause: error,
        });
      }

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const retryAfter = Number(res.headers.get('retry-after'));
        throw new ProviderError(kindOf(res.status), `${res.status} ${text.slice(0, 300)}`.trim(), {
          status: res.status,
          retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
        });
      }

      const parsed = responseSchema.safeParse(await res.json());
      if (!parsed.success) {
        throw new ProviderError('other', 'The provider sent a response in an unexpected shape.');
      }
      const data = parsed.data;
      const choice = data.choices[0];
      if (!choice) throw new ProviderError('other', 'The provider sent no choices.');

      const parts: (TextPart | ToolCallPart)[] = [];
      if (choice.message.content) parts.push({ type: 'text', text: choice.message.content });
      for (const call of choice.message.tool_calls ?? []) {
        parts.push({
          type: 'tool_call',
          id: call.id,
          name: call.function.name,
          input: parseArguments(call.function.arguments),
        });
      }

      const cached = data.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      return {
        parts,
        stop: choice.message.refusal ? 'refusal' : stopOf(choice.finish_reason ?? null),
        usage: {
          // OpenAI counts cached tokens inside prompt_tokens; the router keeps them separate.
          inputTokens: (data.usage?.prompt_tokens ?? 0) - cached,
          outputTokens: data.usage?.completion_tokens ?? 0,
          cacheReadTokens: cached,
          cacheWriteTokens: 0,
        },
        servedModel: data.model ?? request.model,
      };
    },
  };
}

function toMessages(request: ModelRequest): unknown[] {
  const out: unknown[] = [];
  if (request.system) out.push({ role: 'system', content: request.system });
  for (const message of request.messages) out.push(...toWire(message));
  return out;
}

function toWire(message: Message): unknown[] {
  const text = message.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');
  if (message.role === 'assistant') {
    const calls = message.content.flatMap((p) =>
      p.type === 'tool_call'
        ? [
            {
              id: p.id,
              type: 'function',
              function: { name: p.name, arguments: JSON.stringify(p.input) },
            },
          ]
        : [],
    );
    return [
      { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) },
    ];
  }
  // Tool results are separate messages in this format, one per call, before any user text.
  const out: unknown[] = message.content.flatMap((p) =>
    p.type === 'tool_result' ? [{ role: 'tool', tool_call_id: p.callId, content: p.content }] : [],
  );
  if (text) out.push({ role: 'user', content: text });
  return out;
}

/** Tool arguments arrive as a JSON string. A malformed one is passed on as text, to fail validation. */
function parseArguments(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function stopOf(reason: string | null): StopReason {
  switch (reason) {
    case 'stop':
      return 'end';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    case 'content_filter':
      return 'refusal';
    default:
      return 'other';
  }
}

function kindOf(status: number): FailureKind {
  if (status === 429) return 'rate_limit';
  if (status === 529 || status === 503) return 'overloaded';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'server';
  if (status === 401 || status === 403) return 'auth';
  if (status === 400 || status === 404 || status === 422) return 'bad_request';
  return 'other';
}
