# Case study

**Problem.** Teams send every LLM request to the most capable model, because nobody can say which requests a cheaper one would get right. When someone does try a cheaper model, it's hard to see what changed: which calls ran, what they cost, and whether the answers got worse.

**Approach.** A router where rules in a config file pick the starting model from a task's tags, tools and size, under a budget. A cheap check on the answer that needs no right answer, such as "it parses" or "it ends with a number", sends a failed answer one tier up. Every model call, retry, fallback and tool call goes into SQLite with tokens and cost, with prompts masked by default. Any stored task can be replayed on another model and diffed.

**Hardest trade-off.** What the router is allowed to check. It can only use checks that need no right answer, so a confident wrong answer in the right format goes straight through. I kept that limit and made the eval measure it, instead of tuning the rules to the test ([ADR 0002](decisions/0002-routing-signal.md)).

**Result.** On 32 cases, routing cost 25% of always using Opus ($0.0012 against $0.0049 a case), and both passed all 32. That's after fixing one grading bug, disclosed. Haiku answered 24 cases and got every one right, so the suite was too easy to show the main risk; both escalations fixed formatting, not answers ([docs/bench.md](bench.md)).

**What I'd change.** A harder suite, with cases where cheap models fail quietly.
