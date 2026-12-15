# 0005. Retries, fallback and escalation in the router

- Status: accepted
- Date: 2026-12-15

## Context

Calls fail in three different ways: the provider is briefly unavailable (429, 529, 5xx, timeouts), the model refuses, or the model answers badly. Each needs a different response, and the cost of each response has to show up in the trace. The Anthropic SDK retries on its own by default, and the Claude API can fall back to another model on its side when a model refuses.

## Options considered

1. **Leave it to the SDKs and the API.** Less code. But the SDK's retries are invisible to the trace, the OpenAI-compatible path has none, and a server-side fallback answers from a model the router didn't choose, at a price it has to infer.
2. **Retry inside each adapter.** Visible per provider, but fallback across providers still needs a layer above.
3. **Do all three in the router, and turn the SDK's retries off.** Retryable failures are retried on the same model (honouring `retry-after`, otherwise a doubling delay capped at 60 s). Then the conversation moves down the configured fallback chain. A refusal skips the retries and goes straight to the next model. Escalation is separate: it starts the task again one tier up, and only when an acceptance check failed.

## Decision

Option 3. The SDK client is built with `maxRetries: 0`, and server-side fallback is not requested. Authentication and bad-request errors are not retried, because they won't change; they go straight to the fallback chain.

A fallback carries on the same conversation because the work so far (tool calls and their results) is still valid. Escalation starts again because the earlier answer was judged wrong, and showing it to the next model would anchor it.

## Consequences

- Every try is a span with its error, its status code and its cost, so a slow or expensive task can be explained afterwards.
- The router has to keep its error mapping current with each SDK's error types; the adapter tests check it against the real SDK classes.
- Server-side refusal fallback is not used. It could be offered as a config option for Claude models, with the trace reading the served model from the response.
- Escalation costs a full second attempt. With `maxSteps` 1, a task costs at most its starting model plus one tier up, plus whatever retries and fallbacks needed.
