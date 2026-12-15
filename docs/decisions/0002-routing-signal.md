# 0002. Route on declared rules, and escalate on a failed check

- Status: accepted
- Date: 2026-12-15

## Context

The router has to pick a model before it has seen an answer. Picking too low gives wrong answers; picking too high pays several times more for the same answer. Whatever the signal is, it has to be cheap to compute, explainable after the fact, and possible to write down before seeing results, so the headline comparison isn't tuned to its own test.

## Options considered

1. **Always start on the cheapest model and escalate on failure** (a pure cascade). Simple, but every hard task pays for a cheap attempt first, and a confident wrong answer is never escalated.
2. **Ask a small model to classify the task first.** One more call on every task, its own failure modes, and a decision that is hard to explain.
3. **A learned router** (embeddings or a classifier trained on past outcomes). Needs labelled traffic this project doesn't have, and a model to maintain.
4. **Heuristics on the prompt text** (keywords, question marks, length). Brittle, and easy to fool.
5. **Declared rules over the task's tags, tools and estimated input size, then escalation when an acceptance check fails.** The caller says what kind of task it is; the config says which model each kind starts on; a cheap structural check (the output parses, matches a schema, ends with a number) moves a failed answer up one tier.

## Decision

Option 5. Rules are matched in order and the first match wins; with none, the default model. A latency target or the per-task budget can move the start down the tiers, never up. If the answer fails an acceptance check, the task runs again one tier up, at most `escalate.maxSteps` times (default 1), and only if the budget left can pay for it.

The rules in `examples/router.json` were written before any model ran on the sample suite: reasoning and multi-step tasks start on Sonnet, everything else on Haiku, Opus only by escalation or fallback.

## Consequences

- Every decision can be explained in one line (`rule "reasoning or multi-step"`, `default`, `escalated: failed regex ...`), and `llm-router estimate` shows them all before any money is spent.
- Routing is only as good as the tags. An untagged hard task starts cheap.
- Acceptance checks can't see a wrong answer in the right shape. That is the main cost of routing, and the sample suite measures it rather than hides it.
- Worth revisiting when there are enough traces of real traffic to learn from: the trace store already has the features and the outcomes.
