import { z } from 'zod';
import type { Usage } from './types.ts';

const rates = z.object({
  /** US dollars per million tokens. */
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
});

const modelPrice = rates.extend({
  /** Higher rates for long prompts, such as Claude Haiku 5.5 above 100,000 tokens. */
  above: z.array(rates.extend({ inputTokens: z.number().int().positive() })).optional(),
});

export const pricingSchema = z.object({
  /** When the prices were last checked against the provider's own page. */
  lastVerified: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  source: z.string(),
  /** Keyed by "provider:model", for example "anthropic:claude-haiku-5-5". */
  models: z.record(z.string(), modelPrice),
});

export type Pricing = z.infer<typeof pricingSchema>;
export type ModelPrice = z.infer<typeof modelPrice>;

export function priceKey(provider: string, model: string): string {
  return `${provider}:${model}`;
}

/** The cost of one call in US dollars. Long-prompt rates apply to the whole call, as providers bill them. */
export function costOf(price: ModelPrice, usage: Usage): number {
  const prompt = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  let r: z.infer<typeof rates> = price;
  for (const tier of price.above ?? []) if (prompt > tier.inputTokens) r = tier;
  return (
    (usage.inputTokens * r.input +
      usage.outputTokens * r.output +
      usage.cacheReadTokens * r.cacheRead +
      usage.cacheWriteTokens * r.cacheWrite) /
    1_000_000
  );
}

/** A rough token count for budgeting before a call: about four characters a token. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
