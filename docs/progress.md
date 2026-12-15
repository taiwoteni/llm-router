# Progress

One entry per week, newest first. On Monday, write three outcomes. On Friday, mark each one done or not done, with a line on why.

## Week of 2026-12-14

- [x] A router that picks the model by rules under a budget, with a traced tool loop, retries and fallback, across two providers. Done: Claude through the official SDK, and any OpenAI-compatible server through `fetch`.
- [x] Replay of a stored task on another model or prompt, with recorded tool results and a diff, and an HTML trace viewer. Done, with masking on by default.
- [x] The number: routing cost 25% of always Opus on the 32-case sample suite ($0.0383 against $0.1563), and both passed all 32. Done, with one grading bug found and fixed after the run (`tool_called` didn't count a correct call to a missing record), disclosed in docs/bench.md.

Notes: The suite turned out too easy. Haiku answered 24 cases and got all 24 right, so the run never showed the risk routing really carries, a confident wrong answer in the right shape. Both escalations were Sonnet answering correctly in the wrong format. The whole real run cost about $0.19, far under the $1.12 estimate, because the estimate assumes 1,500 output tokens a call and most answers were a few dozen.
