import { z } from 'zod';
import { priceKey, type Pricing } from './pricing.ts';

const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

const provider = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('anthropic'),
    /** Environment variable holding the key. Unset: the SDK's own lookup (ANTHROPIC_API_KEY, `ant auth login`). */
    apiKeyEnv: z.string().optional(),
    baseUrl: z.url().optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal('openai-compatible'),
    baseUrl: z.url(),
    apiKeyEnv: z.string().optional(),
    maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
    timeoutMs: z.number().int().positive().optional(),
  }),
  /** Scripted replies, for tests and the offline demo. The script is supplied in code. */
  z.object({ type: z.literal('fake') }),
]);

const model = z.object({
  provider: z.string(),
  /** The provider's model id. */
  model: z.string(),
  effort: effort.optional(),
  /** A typical time for one call, used against latency targets. Measure with `llm-router stats`. */
  latencyMs: z.number().int().positive().optional(),
});

const condition = z
  .object({
    /** Matches when the task has any of these tags. */
    tags: z.array(z.string()).min(1).optional(),
    hasTools: z.boolean().optional(),
    minInputTokens: z.number().int().nonnegative().optional(),
    maxInputTokens: z.number().int().positive().optional(),
  })
  .strict();

const rule = z
  .object({
    name: z.string(),
    when: condition,
    /** The model to start on. */
    use: z.string(),
    /** A latency target for matching tasks, in milliseconds. */
    maxLatencyMs: z.number().int().positive().optional(),
  })
  .strict();

export const configSchema = z
  .object({
    providers: z.record(z.string(), provider),
    models: z.record(z.string(), model),
    /** Model names from cheapest to most capable. Escalation and budget step along this list. */
    tiers: z.array(z.string()).min(1),
    /** First match wins. */
    rules: z.array(rule).default([]),
    default: z.string(),
    escalate: z
      .object({
        /** How many tiers up a task may move after failing its acceptance check. 0 turns it off. */
        maxSteps: z.number().int().nonnegative().default(1),
      })
      .default({ maxSteps: 1 }),
    budget: z
      .object({
        /** The most one task may spend, in US dollars, across every model it tries. */
        perTaskUsd: z.number().positive().optional(),
        /** Output tokens to assume when estimating a call's cost before making it. */
        expectedOutputTokens: z.number().int().positive().default(1500),
      })
      .default({ expectedOutputTokens: 1500 }),
    retry: z
      .object({
        /** Extra tries on the same model for retryable failures. */
        attempts: z.number().int().nonnegative().default(2),
        baseDelayMs: z.number().int().nonnegative().default(1000),
      })
      .default({ attempts: 2, baseDelayMs: 1000 }),
    /** Models to try, in order, when a model keeps failing or refuses. */
    fallbacks: z.record(z.string(), z.array(z.string())).default({}),
    maxTokens: z.number().int().positive().default(16000),
    /** Model calls per task attempt before the tool loop gives up. */
    maxTurns: z.number().int().positive().default(8),
    trace: z
      .object({
        /**
         * What the trace store keeps of prompts, outputs and tool inputs: `redacted` (the default)
         * masks keys, tokens, emails and card-like numbers first; `full` keeps them as they were;
         * `none` keeps only sizes, models, tokens, cost and timing (and rules out replay).
         */
        content: z.enum(['full', 'redacted', 'none']).default('redacted'),
        /** More patterns to mask, as regular expression sources. */
        patterns: z.array(z.string()).default([]),
      })
      .strict()
      .default({ content: 'redacted', patterns: [] }),
  })
  .strict();

export type RouterConfig = z.infer<typeof configSchema>;
export type ModelConfig = z.infer<typeof model>;
export type Rule = z.infer<typeof rule>;
export type ProviderConfig = z.infer<typeof provider>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/**
 * Parses and cross-checks a config: every name it uses must exist, and every model must have a price,
 * because the budget can't be enforced on a model whose cost is unknown.
 */
export function parseConfig(input: unknown, pricing: Pricing): RouterConfig {
  const parsed = configSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(
      `The router config is not valid:\n${parsed.error.issues
        .map((i) => `  ${i.path.join('.') || '(top)'}: ${i.message}`)
        .join('\n')}`,
    );
  }
  const config = parsed.data;
  const problems: string[] = [];
  const known = (name: string, where: string) => {
    if (!(name in config.models)) problems.push(`${where}: no model named "${name}"`);
  };
  for (const [name, m] of Object.entries(config.models)) {
    if (!(m.provider in config.providers)) {
      problems.push(`models.${name}: no provider named "${m.provider}"`);
    }
    if (!(priceKey(m.provider, m.model) in pricing.models)) {
      problems.push(
        `models.${name}: no price for "${priceKey(m.provider, m.model)}" in the pricing file`,
      );
    }
  }
  config.tiers.forEach((t, i) => {
    known(t, `tiers[${i}]`);
  });
  if (new Set(config.tiers).size !== config.tiers.length)
    problems.push('tiers: a model is listed twice');
  known(config.default, 'default');
  config.rules.forEach((r, i) => {
    known(r.use, `rules[${i}].use`);
  });
  for (const [from, list] of Object.entries(config.fallbacks)) {
    known(from, `fallbacks.${from}`);
    list.forEach((to, i) => {
      known(to, `fallbacks.${from}[${i}]`);
    });
  }
  config.trace.patterns.forEach((p, i) => {
    try {
      new RegExp(p, 'g');
    } catch {
      problems.push(`trace.patterns[${i}]: not a valid regular expression`);
    }
  });
  if (problems.length > 0) {
    throw new ConfigError(`The router config has problems:\n  ${problems.join('\n  ')}`);
  }
  return config;
}
