/**
 * The provider-neutral shapes the router works in. Each adapter translates these to and from its own
 * API; nothing outside `src/providers/` knows a provider's wire format.
 */

export interface TextPart {
  readonly type: 'text';
  readonly text: string;
}

export interface ToolCallPart {
  readonly type: 'tool_call';
  /** The provider's id for the call, echoed back on its result. */
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

export interface ToolResultPart {
  readonly type: 'tool_result';
  readonly callId: string;
  readonly content: string;
  readonly isError?: boolean;
}

export type Part = TextPart | ToolCallPart | ToolResultPart;

export interface Message {
  readonly role: 'user' | 'assistant';
  readonly content: readonly Part[];
  /**
   * The provider's own content for an assistant turn, kept so that the same provider gets it back
   * unchanged on the next call. Claude's thinking blocks, for example, must be returned as they came.
   */
  readonly raw?: RawContent | undefined;
}

/** A provider's own content, tagged with its wire format so only a matching adapter reads it back. */
export interface RawContent {
  readonly format: string;
  readonly content: unknown;
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  /** A JSON Schema object for the tool's input. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelRequest {
  /** The provider's model id, such as claude-haiku-5-5. */
  readonly model: string;
  readonly system?: string | undefined;
  readonly messages: readonly Message[];
  readonly tools?: readonly ToolSpec[] | undefined;
  readonly maxTokens: number;
  readonly effort?: Effort | undefined;
}

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Input tokens served from the provider's prompt cache. */
  readonly cacheReadTokens: number;
  /** Input tokens written to the provider's prompt cache. */
  readonly cacheWriteTokens: number;
}

/** Why a model stopped. `refusal` is a safety decline; `other` is anything the router has no rule for. */
export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

export interface ModelResponse {
  readonly parts: readonly (TextPart | ToolCallPart)[];
  readonly stop: StopReason;
  readonly usage: Usage;
  /** The model that actually answered, as the provider reports it. */
  readonly servedModel: string;
  /** The provider's own content, kept on the assistant message for the next call (see Message.raw). */
  readonly raw?: RawContent | undefined;
}

/** How a provider call failed. Retryable kinds are retried, then sent to the fallback chain. */
export type FailureKind =
  'rate_limit' | 'overloaded' | 'server' | 'timeout' | 'network' | 'auth' | 'bad_request' | 'other';

export const RETRYABLE: ReadonlySet<FailureKind> = new Set([
  'rate_limit',
  'overloaded',
  'server',
  'timeout',
  'network',
]);

export class ProviderError extends Error {
  override name = 'ProviderError';
  readonly kind: FailureKind;
  readonly status: number | undefined;
  /** Seconds the provider asked us to wait, if it said. */
  readonly retryAfter: number | undefined;

  constructor(
    kind: FailureKind,
    message: string,
    options: { status?: number | undefined; retryAfter?: number | undefined; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.kind = kind;
    this.status = options.status;
    this.retryAfter = options.retryAfter;
  }
}

export interface Provider {
  /** The name the config refers to it by. */
  readonly name: string;
  complete(request: ModelRequest): Promise<ModelResponse>;
}

/** The text of a response, joined. */
export function textOf(parts: readonly Part[]): string {
  return parts
    .flatMap((p) => (p.type === 'text' ? [p.text] : []))
    .join('')
    .trim();
}
