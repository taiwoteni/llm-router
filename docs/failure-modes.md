# Failure modes and limits

What breaks, under which conditions, and how you would know.

| Failure | Trigger | Effect | How it shows up | Mitigation |
| --- | --- | --- | --- | --- |
| A wrong answer in the right shape | The cheap model answers confidently and wrongly | Not escalated: acceptance checks have no right answer to compare with | The eval's grading fails; in production nothing does | Stronger acceptance checks (a custom checker can recompute or cross-check), or a rule that sends that kind of task higher. The sample suite measures how often this happens |
| A mis-tagged task | The caller forgets a tag a rule depends on | Starts on the default (cheapest) tier | `decision.reason` is `default`; `estimate` shows it before spending anything | Rules on structure (tools, input size) as well as tags |
| Rate limits or overload | 429 or 529 from the provider | Retried after `retry-after`, or after a doubling delay (capped at 60 s), then the fallback chain | `model_call` spans with status `error` and the HTTP status | Lower `--concurrency`; more retry attempts |
| Every model in the chain fails | An outage, or no credentials | The attempt fails; escalation tries the next tier's chain | Task status `failed`, with the last error. Missing credentials say to run `ant auth login` or set `ANTHROPIC_API_KEY` | Fallbacks across providers |
| A refusal | A safety classifier declines | The same conversation moves to the next model in the fallback chain | A `model_call` span with status `refused` | Configure a fallback for every model that can refuse |
| A model loops on tools | It keeps calling tools without answering | Stops after `maxTurns` model calls (default 8) | Attempt status `max_turns` | Raise `maxTurns` for genuinely long tasks |
| A cut-off answer | Output reaches `maxTokens` | Kept, marked, and counted as not passing acceptance | Attempt status `max_tokens` | Raise `maxTokens` |
| Bad tool input | The model sends input that doesn't match the schema | The tool doesn't run; the model gets the schema errors and can try again | A `tool_call` span with status `error`, source `router` | None needed |
| A tool throws | A bug or a bad lookup | The model gets the error message as an error result | A `tool_call` span with status `error`, source `live` | None needed |

## Known limits

- **The budget is enforced between calls, not inside one.** Before each call the router checks what the task has spent, and the starting model is chosen from an estimate (characters ÷ 4 for input, `expectedOutputTokens` for output). One call can still overshoot the cap, by at most that call's cost. Thinking tokens are billed as output, so on models that think, the estimate runs low.
- **Prices are list prices.** No batch or priority-tier discounts. Cache writes use the 5-minute rate. `pricing.json` says when the prices were last checked; check them again before trusting a cost.
- **Latency targets use configured numbers, not live ones.** `latencyMs` per model comes from the config; `llm-router stats` reports the median and 90th percentile from your own traces so you can set it.
- **Redaction is pattern matching.** It masks API keys, bearer tokens, emails and card-like numbers. It does not know names, addresses or a secret in an unusual format. Use `trace.patterns` for your own formats, the code hook for anything else, or `trace.content: "none"`.
- **Replaying a redacted trace replays the redacted prompt.** A masked email stays masked. The grading checks stored with an eval are masked the same way, so pass `--suite` to replay to grade with the suite's own.
- **Replay serves recorded tool results only for identical input.** A replay that calls a tool with different input runs the real tool. A tool with side effects must not be in a replay unless that is what you want.
- **A fallback to another provider drops that provider's hidden content.** Claude's thinking blocks don't survive a fallback to an OpenAI-compatible model; the next model sees the visible text and tool calls only.
- **One process, one SQLite file.** Fine for a developer or a CI job. Not built for many writers.
- **The sample suite is 32 cases, and too easy.** Its pass rates move by about 3 points per case, and Haiku got every case it was given right, so the headline says nothing about tasks a cheap model gets quietly wrong. Run your own suite for your own traffic.

## Not handled

- **Prompt caching.** No `cache_control` is sent, so a long shared system prompt is paid in full each call.
- **Streaming.** Calls wait for the whole response. With `maxTokens` 16000 that is within the timeout, but a much larger value would need streaming.
- **Server-side refusal fallback.** Anthropic can fall back to another model on its side when a model refuses. The router does it itself instead, so the trace shows which model answered and what it cost ([ADR 0005](decisions/0005-fallback-and-escalation.md)).
