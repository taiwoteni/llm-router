# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue.

Include what you found, how to reproduce it, and the impact you expect. You'll get an acknowledgement within a few days.

## Supported versions

Only the latest release receives fixes.

## What this project handles

- **Provider keys.** Read from the environment variable each provider entry names, or found by the Anthropic SDK itself (`ANTHROPIC_API_KEY`, or the sign-in `ant auth login` stores). They are passed to the client and never written to traces, logs or output.
- **Prompts and outputs.** The trace store (`work/traces.db` by default) keeps them, masked by pattern unless `trace.content` is `full`. The masking is described, with its limits, in [docs/decisions/0004-what-traces-keep.md](docs/decisions/0004-what-traces-keep.md). Treat the file as holding whatever your users typed, and keep it out of version control (`work/` is git-ignored).
- **Tools.** A tool runs with this process's permissions on whatever input a model sends, after it passes the tool's JSON Schema. The built-in calculator parses arithmetic itself rather than calling `eval`.
