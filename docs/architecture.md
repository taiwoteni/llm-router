# Architecture

## Context

A library and a CLI, run on one machine. It talks to model providers over HTTPS and keeps its traces in a local SQLite file. There is no server and no shared state.

```mermaid
flowchart LR
    dev([Developer]) -->|llm-router run, eval, bench| cli[CLI]
    app([Your code]) -->|Router.runTask| core
    cli --> core[Router]
    core -->|Anthropic SDK| anthropic[(Claude API)]
    core -->|fetch, Chat Completions| oai[(OpenAI, OpenRouter,<br/>Ollama, vLLM)]
    core --> tools[Tools in the registry]
    core --> store[(SQLite trace store)]
    store --> cli
```

## Main flow

One task, from the call to the answer.

```mermaid
sequenceDiagram
    participant C as Caller
    participant R as Router
    participant P as Provider
    participant T as Tool
    participant S as Trace store
    C->>R: runTask(task)
    R->>R: chooseStart: first matching rule, then latency target and budget can move it down a tier
    loop until the model stops asking for tools (at most maxTurns calls)
        R->>P: complete(model, messages, tools)
        alt retryable failure
            R->>R: wait (retry-after, or base delay doubling), try again, up to retry.attempts
        else still failing, a non-retryable failure, or a refusal
            R->>P: the same conversation on the next model in the fallback chain
        end
        P-->>R: parts, stop reason, usage
        R->>T: each tool call, after its input passes the tool's JSON Schema
        T-->>R: result, or an error the model can read
    end
    R->>R: acceptance checks on the answer
    opt a check failed and the escalation budget allows
        R->>R: run the task again from the start, one tier up
    end
    R->>S: every span, ended as it finishes
    R-->>C: TaskResult: answer, model, attempts, tokens, cost, time
```

Fallback and escalation are different on purpose ([ADR 0005](decisions/0005-fallback-and-escalation.md)). A fallback happens when a model can't answer: the conversation so far moves to the next model. An escalation happens when a model answered but the answer failed a check: the task starts again on a stronger model, so the stronger model isn't anchored on the weaker one's attempt.

## Modules

| Module | What it does | Knows about |
| --- | --- | --- |
| `core/types` | The neutral message, tool, usage and error shapes | Nothing else |
| `core/config`, `core/pricing` | Config and price-file schemas; cross-checks that every name exists and every model has a price | Zod |
| `core/route` | Rules, latency targets, budget, escalation: pure functions | Config, prices |
| `core/run` | The `Router`: tool loop, validation, retries, fallback, acceptance, escalation, spans | Providers and tools by interface |
| `providers/*` | Anthropic (official SDK), OpenAI-compatible (`fetch`), fake and demo scripts | Their own wire formats, nothing above |
| `tools/tools` | The tool interface and three built-ins for the sample suite | Nothing |
| `eval/*` | Checks, suites, reports, the routed-vs-baseline comparison | The router's public API |
| `trace/*` | The SQLite store and redaction, replay and diff, the HTML viewer | Span rows |
| `cli/main` | Argument parsing, files, exit codes | Everything, through an `Io` interface so it is tested without a terminal |

Only `providers/` knows any provider's wire format. The rest works in `Message`, `Part` and `Usage`. An assistant turn also carries the provider's own content, tagged with its format, so Claude's thinking blocks go back exactly as they came on the next call. A different provider rebuilds the turn from the neutral parts.

## Data model

Two tables ([ADR 0003](decisions/0003-trace-schema.md)):

- **runs**: one per command (`task`, `eval`, `replay`), with the config it ran under and its summary. A replay points at the run it replays.
- **spans**: one per unit of work, in a tree: `task` → `attempt` (one per tier tried) → `model_call` (one per try, failures included) and `tool_call`. Each row has its model and provider, start time and duration, status (`ok`, `error`, `refused`, `rejected`), tokens split into input, output, cache read and cache write, cost in US dollars, input and output as JSON, and free-form attributes.

The invariant: **a span is written once, when it ends, and never changed**, except that an eval adds its grading to the task span's attributes afterwards. Costs add up: a task's cost is the sum of its attempts', and an attempt's is the sum of its model calls'.

## Where state lives

- `work/traces.db` (configurable with `--db`): every trace. Safe to delete; nothing reads it except the trace commands. What it holds of prompts and outputs depends on `trace.content` ([ADR 0004](decisions/0004-what-traces-keep.md)).
- `pricing.json`: prices per model, with the date they were last checked against the provider's page.
- Router config and suites: plain JSON files in `examples/`.
