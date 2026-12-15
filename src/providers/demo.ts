import { ProviderError, type ModelRequest } from '../core/types.ts';
import { lastToolResults, lastUserText, type FakeReply, type FakeScript } from './fake.ts';

/**
 * Two scripted models for the offline demo suite (examples/demo): `small`, which gets the easy cases
 * right, gives up on a multi-step tool case and gets one case quietly wrong; and `large`, which gets
 * them all right. It exists so the whole pipeline (routing, tools, retries, escalation, traces,
 * replay, the viewer) runs in CI and `make demo` without an API key. Its numbers prove the plumbing,
 * not the router: the real result comes from real models (docs/bench.md).
 */
export function demoScript(): FakeScript {
  const failedOnce = new Set<string>();
  return (request: ModelRequest): FakeReply => {
    const prompt = firstUserText(request);
    const large = request.model === 'large';
    const turn = request.messages.filter((m) => m.role === 'assistant').length;
    const results = lastToolResults(request);

    if (prompt.includes('Extract the name and email'))
      return '{"name": "Ada Obi", "email": "ada@example.com"}';
    if (prompt.includes('Classify the sentiment')) return 'negative';
    if (prompt.includes('17.5% of 2,480')) {
      if (turn === 0)
        return {
          text: 'Let me work that out.',
          calls: [{ name: 'calculator', input: { expression: '2480 * 0.175' } }],
        };
      return results[0] ?? 'unknown';
    }
    if (prompt.includes('order A-1001')) {
      if (!large) return "I can't tell which exchange rate to use, so I can't give a total in GBP.";
      if (turn === 0) return { calls: [{ name: 'lookup_order', input: { order_id: 'A-1001' } }] };
      if (turn === 1)
        return { calls: [{ name: 'calculator', input: { expression: '2 * 34.5 + 6 * 3.25' } }] };
      if (turn === 2)
        return {
          calls: [
            {
              name: 'convert_currency',
              input: { amount: Number(results[0]), from: 'EUR', to: 'GBP' },
            },
          ],
        };
      return results[0] ?? 'unknown';
    }
    if (prompt.includes('ticket backlog')) {
      // The first call hits a rate limit, to show the retry in the trace.
      if (!failedOnce.has(request.model)) {
        failedOnce.add(request.model);
        return new ProviderError('rate_limit', 'demo rate limit', { status: 429, retryAfter: 0 });
      }
      return 'Close the 3 duplicates first, then triage the 2 urgent ones.';
    }
    if (prompt.includes('bat and a ball')) return large ? '5' : '10';
    if (prompt.includes('weekdays')) return large ? '23' : '22';
    return `(${request.model} has no scripted answer for: ${lastUserText(request).slice(0, 60)})`;
  };
}

function firstUserText(request: ModelRequest): string {
  const first = request.messages[0];
  return first ? first.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('') : '';
}
