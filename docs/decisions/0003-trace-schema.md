# 0003. Traces as a tree of spans in SQLite

- Status: accepted
- Date: 2026-12-15

## Context

Every model call and tool call has to be recorded with its inputs, outputs, tokens, cost and duration, and the record has to support three uses: reading one task's story, summing costs, and replaying a task later. Retries and fallbacks are where cost and latency hide, so they must be visible, not folded into one call.

## Options considered

1. **JSON lines, one file per run.** No dependency, easy to read, but every query (costs by model, latency percentiles, a span by id) means loading and scanning files.
2. **OpenTelemetry spans to a collector.** The standard, and the right answer inside a company that runs one. Here it would add a collector to run, and cost and redaction would still need custom attributes.
3. **Postgres.** Queries are easy, but a database server is a lot to ask of a developer tool.
4. **SQLite through `node:sqlite`, with a span tree like OpenTelemetry's.** Built into Node 26, one file, real queries.

## Decision

Option 4. Two tables: `runs` (one per command, with its config and summary) and `spans` (task → attempt → model_call and tool_call). Tokens are four columns (input, output, cache read, cache write) and cost is stored per span, so sums never re-price old calls at new prices. Each retry is its own `model_call` span, and a span is written when it ends.

## Consequences

- Cost per run, per model or per task is one query. `llm-router stats` reads call-time percentiles straight from the table.
- The span shape maps onto OpenTelemetry closely enough to export later without changing what is recorded.
- Spans are written as they end, so a crash loses only the spans still open. Children end before their parents; ordering uses each span's start time and start sequence, not insertion order.
- One writer at a time. Fine for a CLI or a CI job; a shared service would need a server database.
