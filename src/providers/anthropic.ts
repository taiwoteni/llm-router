import Anthropic from '@anthropic-ai/sdk';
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

export interface AnthropicOptions {
  readonly name?: string;
  /** Leave unset to let the SDK find credentials: ANTHROPIC_API_KEY, or an `ant auth login` profile. */
  readonly apiKey?: string | undefined;
  readonly baseURL?: string | undefined;
  /** Milliseconds per request. */
  readonly timeout?: number | undefined;
  /** For tests: a client to use instead of constructing one. */
  readonly client?: Anthropic;
}

/**
 * Claude through the official SDK. The SDK's own retries are turned off: the router retries and falls
 * back itself, so that every attempt is visible in the trace.
 */
export function anthropicProvider(options: AnthropicOptions = {}): Provider {
  const client =
    options.client ??
    new Anthropic({
      maxRetries: 0,
      ...(options.apiKey ? { apiKey: options.apiKey } : {}),
      ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      ...(options.timeout ? { timeout: options.timeout } : {}),
    });
  const name = options.name ?? 'anthropic';

  return {
    name,
    async complete(request: ModelRequest): Promise<ModelResponse> {
      let response: Anthropic.Message;
      try {
        response = await client.messages.create({
          model: request.model,
          max_tokens: request.maxTokens,
          messages: request.messages.map(toParam),
          ...(request.system ? { system: request.system } : {}),
          ...(request.tools?.length
            ? {
                tools: request.tools.map((t): Anthropic.Tool => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
                })),
              }
            : {}),
          ...(request.effort ? { output_config: { effort: request.effort } } : {}),
        });
      } catch (error) {
        throw toProviderError(error);
      }

      const parts: (TextPart | ToolCallPart)[] = [];
      for (const block of response.content) {
        if (block.type === 'text') parts.push({ type: 'text', text: block.text });
        else if (block.type === 'tool_use') {
          parts.push({ type: 'tool_call', id: block.id, name: block.name, input: block.input });
        }
        // Thinking blocks are not shown to the caller; they travel in `raw` to the next call.
      }
      return {
        parts,
        stop: stopOf(response.stop_reason),
        usage: {
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
          cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
        },
        servedModel: response.model,
        raw: { format: 'anthropic', content: response.content },
      };
    },
  };
}

function toParam(message: Message): Anthropic.MessageParam {
  // An assistant turn Claude wrote goes back exactly as it came, thinking blocks included.
  if (message.role === 'assistant' && message.raw?.format === 'anthropic') {
    return { role: 'assistant', content: message.raw.content as Anthropic.ContentBlockParam[] };
  }
  const content: Anthropic.ContentBlockParam[] = [];
  for (const part of message.content) {
    if (part.type === 'text') content.push({ type: 'text', text: part.text });
    else if (part.type === 'tool_call') {
      content.push({ type: 'tool_use', id: part.id, name: part.name, input: part.input });
    } else {
      content.push({
        type: 'tool_result',
        tool_use_id: part.callId,
        content: part.content,
        ...(part.isError ? { is_error: true } : {}),
      });
    }
  }
  return { role: message.role, content };
}

function stopOf(reason: Anthropic.StopReason | null): StopReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

/** Maps the SDK's typed errors to the router's failure kinds, most specific first. */
export function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const wrap = (
    kind: FailureKind,
    e: { message: string; status?: number | undefined; headers?: Headers | undefined },
  ) =>
    new ProviderError(kind, e.message, {
      status: e.status,
      retryAfter: retryAfterOf(e.headers),
      cause: e,
    });
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new ProviderError('timeout', error.message, { cause: error });
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new ProviderError('network', error.message, { cause: error });
  }
  if (error instanceof Anthropic.RateLimitError) return wrap('rate_limit', error);
  if (error instanceof Anthropic.RequestTimeoutError) return wrap('timeout', error);
  if (error instanceof Anthropic.OverloadedError) return wrap('overloaded', error);
  if (error instanceof Anthropic.NotImplementedError) return wrap('other', error);
  if (error instanceof Anthropic.InternalServerError) return wrap('server', error);
  if (error instanceof Anthropic.AuthenticationError) return wrap('auth', error);
  if (error instanceof Anthropic.PermissionDeniedError) return wrap('auth', error);
  if (error instanceof Anthropic.BadRequestError) return wrap('bad_request', error);
  if (error instanceof Anthropic.APIError) return wrap('other', error);
  if (error instanceof Anthropic.CredentialsError) {
    return new ProviderError(
      'auth',
      'No Anthropic credentials: run `ant auth login`, or set ANTHROPIC_API_KEY.',
      { cause: error },
    );
  }
  if (error instanceof Anthropic.AnthropicError) {
    return new ProviderError('other', error.message, { cause: error });
  }
  return new ProviderError('other', error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}

function retryAfterOf(headers: Headers | undefined): number | undefined {
  const value = Number(headers?.get('retry-after'));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
