# Benchmark: routing vs always Opus

The 32-case sample suite ([examples/suite.json](../examples/suite.json)) run twice through the same router: once with the rules in [examples/router.json](../examples/router.json), and once pinned to Claude Opus 5.5. The rules and every expected answer were fixed before either run. Command: `make bench`.

## As generated

Run 2026-12-15; prices last verified 2026-12-15.

| | cases | passed | cost | per case | escalated | p50 time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| routed | 32 | 31 (97%) | $0.0383 | $0.00120 | 2 | 1.1 s |
| always opus | 32 | 31 (97%) | $0.1563 | $0.00489 | 0 | 1.4 s |

Routed cost was 25% of the baseline's, and its pass rate was the same. Answers by model when routed: haiku 24, sonnet 6, opus 2.

## One correction after the run

Both runs failed `tool-missing-order` for the same reason, and it was a bug in the grading, not in either answer. The case asks for the status of an order that doesn't exist. Both models looked it up, got the tool's "no order A-1009" error, and said the order couldn't be found. But the `tool_called` check counted only calls that succeeded, so a correct call to a missing record could never pass.

The check now takes `includeErrors`, and this case uses it. The two stored answers were re-graded from the traces; no model was run again. **Corrected: 32 of 32 passed on both sides.** Costs and times are unchanged.

## What it shows

- **Routing cost a quarter as much, and lost nothing on this suite.** $0.00120 a case against $0.00489, and the median case finished sooner (1.1 s against 1.4 s).
- **Haiku answered 24 of the 32 cases and got all 24 right.** The suite was too easy to show the main risk of routing: a cheap model that answers confidently and wrongly, in the right format, which no acceptance check can catch. Over 32 cases, failure rates up to about 9% on either side can't be ruled out. The offline demo has a case like that on purpose; this suite didn't produce one.
- **Both escalations were about format, not correctness.** On `rsn-pets` and `rsn-scheduling`, Sonnet reasoned correctly but didn't answer in the asked-for shape (the name alone; the number alone on the last line). The acceptance check sent both to Opus. Together the two cases cost $0.0113 routed, against $0.0088 on Opus alone, so here escalation paid to fix formatting.
- **Tool use is where Opus cost most.** Its five most expensive cases were all tool cases, up to $0.031 for `tool-compare-orders` (Sonnet: $0.011).

The traces of both runs are in the trace store of the machine that ran them (`llm-router runs`); they are not committed, because traces can hold prompts.
