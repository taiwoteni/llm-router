import {
  ProviderError,
  type ModelRequest,
  type ModelResponse,
  type Provider,
  type StopReason,
  type TextPart,
  type ToolCallPart,
} from '../core/types.ts';

/** What a scripted model says: text, tool calls, or a failure. */
export type FakeReply =
  | string
  | {
      readonly text?: string;
      readonly calls?: readonly { readonly name: string; readonly input: unknown }[];
      readonly stop?: StopReason;
      readonly outputTokens?: number;
    }
  | ProviderError;

export type FakeScript = (request: ModelRequest, call: number) => FakeReply;

/**
 * A provider with no network: replies come from a script, and token counts from the length of the
 * text (about four characters a token), so costs in tests are stable. Used by the tests, CI and
 * `make demo`; never by the headline numbers.
 */
export function fakeProvider(
  name: string,
  script: FakeScript,
): Provider & { calls: ModelRequest[] } {
  const calls: ModelRequest[] = [];
  return {
    name,
    calls,
    complete(request: ModelRequest): Promise<ModelResponse> {
      calls.push(request);
      const reply = script(request, calls.length);
      if (reply instanceof ProviderError) return Promise.reject(reply);
      const r = typeof reply === 'string' ? { text: reply } : reply;
      const parts: (TextPart | ToolCallPart)[] = [];
      if (r.text) parts.push({ type: 'text', text: r.text });
      (r.calls ?? []).forEach((c, i) => {
        parts.push({
          type: 'tool_call',
          id: `call_${calls.length}_${i}`,
          name: c.name,
          input: c.input,
        });
      });
      const inputChars =
        (request.system?.length ?? 0) +
        JSON.stringify(request.messages).length +
        JSON.stringify(request.tools ?? []).length;
      return Promise.resolve({
        parts,
        stop: r.stop ?? (r.calls?.length ? 'tool_use' : 'end'),
        usage: {
          inputTokens: Math.ceil(inputChars / 4),
          outputTokens:
            r.outputTokens ??
            Math.ceil(((r.text ?? '').length + JSON.stringify(r.calls ?? []).length) / 4),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        servedModel: request.model,
      });
    },
  };
}

/** The last user text in a request: what a script usually answers. */
export function lastUserText(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i];
    if (message?.role !== 'user') continue;
    const text = message.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('');
    if (text) return text;
  }
  return '';
}

/** Tool results in the last user message, by tool call id. */
export function lastToolResults(request: ModelRequest): string[] {
  const last = request.messages.at(-1);
  if (last?.role !== 'user') return [];
  return last.content.flatMap((p) => (p.type === 'tool_result' ? [p.content] : []));
}
