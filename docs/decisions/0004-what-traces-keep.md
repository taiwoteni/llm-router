# 0004. What traces keep, and what they mask

- Status: accepted
- Date: 2026-12-15

## Context

A trace is only useful if it holds the prompts and outputs: that is what replay re-runs and what a person reads to see why a task failed. But prompts carry whatever users typed, including emails, card numbers and pasted keys. The trace file then holds personal data, often with no expiry.

## Options considered

1. **Keep everything.** Most useful, and the most dangerous default.
2. **Keep nothing but sizes, models, tokens, cost and timing.** Safe, but no replay and no way to read why a task failed.
3. **Mask by pattern by default, and let the user choose either extreme.** Keys (`sk-…`, `sk-ant-…`, GitHub and AWS formats), bearer tokens, emails and 13- to 19-digit numbers become `[redacted]` before anything is written. A config setting chooses `full`, `redacted` or `none`, `trace.patterns` adds formats, and a code hook can replace or extend the masking.

## Decision

Option 3, with `redacted` as the default. Masking runs on every stored input and output, and on span attributes too, because an eval's grading attributes can hold right answers that contain personal details. In `none` mode, contents become `{ omitted: true, chars: N }` and attributes are still masked.

## Consequences

- The defaults are safe for the common leaks. They don't know names, addresses or a secret in an unusual format, and the README says so.
- A replay of a redacted trace sends the redacted prompt. The original is not recoverable, by design.
- Grading checks stored with a redacted eval are masked too; `replay --suite` grades with the suite's own checks instead.
- `none` makes replay impossible, and replay says so instead of running an empty prompt.
