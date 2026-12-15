# llm-router

[![CI](https://github.com/taiwoteni/llm-router/actions/workflows/ci.yml/badge.svg)](https://github.com/taiwoteni/llm-router/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A provider-agnostic LLM router: config rules pick the model under a budget, every model and tool call is traced with tokens and cost, and stored traces can be replayed on another model and diffed.

## The problem

Most LLM features call the most capable model for everything, because nobody can say which requests a cheaper one would get right. When a cheaper model is tried, it's hard to tell what changed: which calls it made, what they cost, and whether the answers got worse.

This project makes that measurable:
- **Rules in a config file pick the starting model.** They use the task's tags, its tools and the size of its input, under a per-task budget and a latency target. A cheap check on the answer (it parses, matches a schema, ends with a number) sends a failed answer one tier up.
- **Every call is traced.** Each model call, retry, fallback and tool call is stored with its tokens, cost and duration, and prompts are masked by default.
- **Any stored task can be replayed** on another model or prompt, with the same tool results, and diffed.
- **An eval harness grades a suite** and compares routing with always using the largest model. The result is the number below.

## Architecture

```mermaid
flowchart LR
    task[/Task: prompt, tags,<br/>tools, accept checks/] --> route[core/route<br/>first matching rule;<br/>latency and budget move it down]
    route --> loop[core/run<br/>tool loop · retries ·<br/>fallback chain]
    loop <--> prov[providers<br/>Anthropic SDK ·<br/>OpenAI-compatible]
    loop <--> tools[tools<br/>input checked against<br/>JSON Schema]
    loop --> accept{accept<br/>checks pass?}
    accept -- no --> up[escalate one tier,<br/>start again] --> loop
    accept -- yes --> result[answer, model,<br/>tokens, cost, time]
    loop -. every span .-> store[(trace/store<br/>SQLite, masked)]
    store --> replay[trace/replay<br/>re-run and diff]
    store --> view[trace/view<br/>HTML call tree]
    suite[/eval suite/] --> evals[eval<br/>grade with expect checks] --> task
```

Two kinds of check keep routing honest. **Accept** checks need no right answer, so the router can run them on live traffic, and they decide escalation. **Expect** checks hold the right answer and are only used to grade an eval. A **fallback** moves the conversation to another model when one fails or refuses. An **escalation** starts the task again on a stronger model when the answer fails a check ([ADR 0005](docs/decisions/0005-fallback-and-escalation.md)).

Only `providers/` knows a wire format. Claude's thinking blocks travel with the assistant turn and go back unchanged on the next call. More in [docs/architecture.md](docs/architecture.md).

## Quick start

Needs Node 26 and pnpm 12, or only Docker. The demo runs offline, against two scripted models, with no key:

```sh
git clone https://github.com/taiwoteni/llm-router.git
cd llm-router
pnpm install
make demo        # the demo suite routed and always-large, then work/demo-trace.html
```

```
Routing vs always large, on 7 cases of demo

        cases    passed      cost  per case  escalated  p50 time
------  -----  --------  --------  --------  ---------  --------
routed      7   6 (86%)  $0.00794  $0.00113          1     21 ms
large       7  7 (100%)   $0.0107  $0.00153          0      5 ms

Routed cost is 74% of the baseline's; pass rate was 14 points lower.

Cases where they disagree:
  weekdays-march: routed fail (on small), baseline pass
```

The demo shows the mechanics: one case escalates after the small model gives up, one call is rate-limited and retried, and one case is quietly wrong on the small model, which no acceptance check can catch. Its numbers come from scripts, not models, and the times are the scripts' own.

With real models, sign in once with `ant auth login` (or set `ANTHROPIC_API_KEY`), then:

```sh
pnpm router run "What is 17.5% of 2,480?" --tools calculator
pnpm router estimate --suite examples/suite.json   # which model each case starts on, and the cost; calls nothing
make bench                                         # the number below; cost about $0.19
pnpm router runs                                   # then: show RUN, view RUN, replay SPAN --model opus
```

| Command | What it does |
| --- | --- |
| `run PROMPT` | Route one prompt and print the answer; how it was routed and what it cost go to stderr. `--tools`, `--tags`, `--model`, `--accept JSON` |
| `estimate --suite F` | The starting model and estimated cost of every case, routed and always-top-tier. No calls |
| `eval --suite F` | Run and grade a suite. `--model` pins it; `--min-pass 0.9` fails the command below that rate |
| `bench --suite F` | Routed vs always the top tier, with the cases where they disagree. `--out` writes Markdown |
| `runs`, `show RUN` | Recent runs, then the tasks in one with their span ids |
| `view RUN` | The run's call tree as one HTML file: no scripts, nothing fetched |
| `replay SPAN` | Run a stored task again (`--model`, `--system`, `--prompt`) with the recorded tool results, and diff it. `--suite` grades both sides |
| `stats` | Median and 90th-percentile call time per model, for setting latency targets |

Exit codes: 0 for success, 1 for a failed task or bad input, 2 for a usage mistake. With only Docker, `make up` runs the demo in the image, and `docker compose run --rm router ...` runs any command with the key from `.env`.

The config is [examples/router.json](examples/router.json): models, tiers from cheapest to strongest, rules, budget, retries, fallbacks and what traces keep. [examples/router.local.json](examples/router.local.json) puts a local Ollama model in the cheap tier. Prices are in [pricing.json](pricing.json), with the date they were last checked.

| make | |
| --- | --- |
| `make test` | Type check, then 93 tests with coverage. They use scripted providers: no key, no network |
| `make smoke` | Builds the image and runs every command in it against the demo |
| `make estimate` | The sample suite's estimated cost, without calling a model |
| `make bench` | The number below, on real models |

## The number

**On a 32-case sample suite, routing cost 25% of always using Claude Opus 5.5 ($0.0383 against $0.1563), and both passed all 32.**

| | passed | cost | per case | escalated | median time |
| --- | ---: | ---: | ---: | ---: | ---: |
| Routed (Haiku 5.5 → Sonnet 5.5 → Opus 5.5) | 32 of 32 | $0.0383 | $0.00120 | 2 | 1.1 s |
| Always Opus 5.5 | 32 of 32 | $0.1563 | $0.00489 | 0 | 1.4 s |

Routed, Haiku answered 24 cases, Sonnet 6 and Opus 2. The full report is in [docs/bench.md](docs/bench.md).

**How it was measured.**
- **The suite.** 32 cases: extraction to JSON, classification, arithmetic, tool use over a made-up shop's orders, reasoning, and format following ([examples/suite.json](examples/suite.json)). Every expected answer was computed in code. The routing rules were written before any model ran: reasoning and multi-step tasks start on Sonnet, everything else on Haiku, and Opus is reached only by escalation.
- **The command.** `make bench`, on 15 December 2026, with prices from Anthropic's pricing page checked the same day ([pricing.json](pricing.json)). Four cases ran at a time.
- **One correction.** As generated, both sides scored 31. The failing case asked about an order that doesn't exist; both models called the lookup, got its error and answered correctly. But the grading counted only successful tool calls. The check was fixed and the two stored answers were re-graded from the traces, with no model run again.

**What the numbers show.**
- **This suite was too easy to show routing's real risk.** Haiku got all 24 of its cases right. The risk is a cheap model answering confidently and wrongly, in the right format, which no acceptance check can catch. This run never produced one. With 32 cases, failure rates up to about 9% can't be ruled out on either side.
- **Both escalations fixed formatting, not answers.** Sonnet reasoned correctly on two cases but didn't answer in the requested shape, so they went to Opus. On those two, routing cost more than Opus alone.
- **Tool use is where the big model costs most.** Opus's five most expensive cases were all tool cases.

## Failure modes and limits

- **A wrong answer in the right shape isn't escalated.** Acceptance checks have no right answer to compare with. The eval counts how often that happens instead of hiding it.
- **Routing is only as good as the tags.** An untagged hard task starts on the cheapest tier. `estimate` shows every decision before anything is spent.
- **The budget is checked between calls.** One call can overshoot the cap by at most its own cost, and the estimate before a call (characters ÷ 4 in, a fixed allowance out) runs low on models that think.
- **Masking is pattern matching.** It catches keys, bearer tokens, emails and card-like numbers, not names or addresses. A replay of a masked trace sends the masked prompt.

The full list, with how each shows up: [docs/failure-modes.md](docs/failure-modes.md).

## Decisions

| | Decision |
| --- | --- |
| [0002](docs/decisions/0002-routing-signal.md) | Route on declared rules, and escalate on a failed check |
| [0003](docs/decisions/0003-trace-schema.md) | Traces as a tree of spans in SQLite |
| [0004](docs/decisions/0004-what-traces-keep.md) | What traces keep, and what they mask |
| [0005](docs/decisions/0005-fallback-and-escalation.md) | Retries, fallback and escalation in the router, not the SDK |

## Future work

Out of scope on purpose (the project's "won't build" list):

- A hosted service or an HTTP proxy. It's a library and a CLI.
- An agent framework. The tool loop is the minimum a routed call needs.
- A UI for managing prompts.

Natural next steps:

- **Learned routing.** The trace store already holds each task's features and outcome; enough real traffic could train the starting choice.
- **Prompt caching and streaming** for long shared system prompts and very long answers.
- **OpenTelemetry export** of the same spans, for teams that already run a collector.
- **Server-side refusal fallback** as an option for Claude models, with the trace reading the served model from the response.

## Licence

[MIT](LICENSE)
