# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-15

### Added

- A provider-neutral interface with two adapters: Claude through the official Anthropic SDK, and any OpenAI-compatible Chat Completions server (OpenAI, OpenRouter, Ollama, vLLM) through `fetch`.
- Routing by rules in a config file: tags, tools and input size pick the starting tier; a latency target and a per-task budget can move it down. A failed acceptance check escalates one tier.
- A tool loop with JSON Schema validation of every tool input, retries with backoff and `retry-after`, and fallback chains for failures and refusals.
- Traces in SQLite: every task, attempt, model call and tool call, with tokens, cost and duration. Pattern-based redaction by default, a code hook, and `full` or `none` modes.
- Replay of a stored task on another model, system prompt or prompt, with recorded tool results, and a diff of the answer, tool calls, grading, cost, tokens and time.
- A self-contained HTML trace viewer.
- An eval harness: JSON Schema, contains, regex, equals, number, JSON field, tool-called and custom checks, a pass-rate report by model and tag, and `bench`, which compares routing with always using the top tier.
- Prices per model in `pricing.json`, with the date they were last checked.
- A 32-case sample suite, an offline demo with scripted models, and a CLI: `run`, `estimate`, `eval`, `bench`, `runs`, `show`, `view`, `replay` and `stats`.
