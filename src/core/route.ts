import type { RouterConfig, Rule } from './config.ts';
import { costOf, priceKey, type Pricing } from './pricing.ts';

/** What the router knows about a task before calling any model. */
export interface TaskFeatures {
  readonly tags: readonly string[];
  readonly hasTools: boolean;
  /** Estimated from the prompt, system prompt and tool schemas. */
  readonly inputTokens: number;
  /** The task's own latency target, which overrides a rule's. */
  readonly maxLatencyMs?: number | undefined;
}

export interface Decision {
  /** A model name from the config. */
  readonly model: string;
  /** Why it was chosen: the rule, "default", "pinned", or "escalated after ...". */
  readonly reason: string;
  /** Models passed over on the way, and why. */
  readonly notes: readonly string[];
}

export class BudgetError extends Error {
  override name = 'BudgetError';
}

/** The first rule whose every condition holds. */
export function matchRule(rules: readonly Rule[], task: TaskFeatures): Rule | undefined {
  return rules.find((r) => {
    const w = r.when;
    if (w.tags && !w.tags.some((t) => task.tags.includes(t))) return false;
    if (w.hasTools !== undefined && w.hasTools !== task.hasTools) return false;
    if (w.minInputTokens !== undefined && task.inputTokens < w.minInputTokens) return false;
    if (w.maxInputTokens !== undefined && task.inputTokens > w.maxInputTokens) return false;
    return true;
  });
}

/** What a call to `model` is expected to cost, before it is made. */
export function estimateCost(
  config: RouterConfig,
  pricing: Pricing,
  model: string,
  inputTokens: number,
): number {
  const m = config.models[model];
  const price = m ? pricing.models[priceKey(m.provider, m.model)] : undefined;
  if (!price) return Infinity;
  return costOf(price, {
    inputTokens,
    outputTokens: config.budget.expectedOutputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  });
}

/**
 * Picks the model a task starts on. The first matching rule (or the default) names a model; a latency
 * target or the budget can then move it down the tiers, never up. Moving up is escalation's job, and
 * only after the cheaper model has been seen to fail.
 */
export function chooseStart(
  config: RouterConfig,
  pricing: Pricing,
  task: TaskFeatures,
  pinned?: string,
): Decision {
  if (pinned !== undefined) {
    if (!(pinned in config.models))
      throw new BudgetError(`No model named "${pinned}" in the config.`);
    return { model: pinned, reason: 'pinned', notes: [] };
  }
  const rule = matchRule(config.rules, task);
  const notes: string[] = [];
  let model = rule?.use ?? config.default;
  const reason = rule ? `rule "${rule.name}"` : 'default';

  const target = task.maxLatencyMs ?? rule?.maxLatencyMs;
  if (target !== undefined) {
    const fast = (name: string) => (config.models[name]?.latencyMs ?? 0) <= target;
    if (!fast(model)) {
      const lower = downFrom(config, model).find(fast);
      notes.push(
        lower
          ? `${model} is slower than the ${target} ms target; using ${lower}`
          : `no model meets the ${target} ms target; keeping ${model}`,
      );
      if (lower) model = lower;
    }
  }

  const cap = config.budget.perTaskUsd;
  if (cap !== undefined) {
    const fits = (name: string) => estimateCost(config, pricing, name, task.inputTokens) <= cap;
    if (!fits(model)) {
      const lower = downFrom(config, model).find(fits);
      if (!lower) {
        throw new BudgetError(
          `No model fits the $${cap} per-task budget: ${model} is estimated at ` +
            `$${estimateCost(config, pricing, model, task.inputTokens).toFixed(4)} for this task.`,
        );
      }
      notes.push(`${model} would exceed the $${cap} budget; using ${lower}`);
      model = lower;
    }
  }
  return { model, reason, notes };
}

/**
 * The next model up from `current`, if the budget left can pay for it. Null when there is no higher
 * tier, the model isn't in the tiers, or the next one would go over budget.
 */
export function escalation(
  config: RouterConfig,
  pricing: Pricing,
  current: string,
  inputTokens: number,
  spent: number,
): { model: string | null; note: string } {
  const at = config.tiers.indexOf(current);
  const next = at === -1 ? undefined : config.tiers[at + 1];
  if (next === undefined) return { model: null, note: `${current} is the top tier` };
  const cap = config.budget.perTaskUsd;
  if (cap !== undefined) {
    const estimate = estimateCost(config, pricing, next, inputTokens);
    if (spent + estimate > cap) {
      return {
        model: null,
        note: `escalating to ${next} would exceed the $${cap} budget ($${spent.toFixed(4)} spent, ~$${estimate.toFixed(4)} more)`,
      };
    }
  }
  return { model: next, note: `escalating to ${next}` };
}

/** Tiers below `model`, nearest first. */
function downFrom(config: RouterConfig, model: string): string[] {
  const at = config.tiers.indexOf(model);
  return at <= 0 ? [] : config.tiers.slice(0, at).reverse();
}
