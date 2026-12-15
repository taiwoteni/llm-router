import { describe, expect, it } from 'vitest';
import {
  BudgetError,
  chooseStart,
  escalation,
  estimateCost,
  matchRule,
} from '../../src/core/route.ts';
import { config, PRICING } from '../helpers.ts';

const task = { tags: [], hasTools: false, inputTokens: 500 };

describe('matchRule', () => {
  const rules = config({
    rules: [
      { name: 'tools', when: { hasTools: true }, use: 'mid' },
      { name: 'hard', when: { tags: ['reasoning', 'proof'] }, use: 'big' },
      { name: 'long', when: { minInputTokens: 10_000, maxInputTokens: 50_000 }, use: 'mid' },
    ],
  }).rules;

  it('takes the first rule whose every condition holds', () => {
    expect(matchRule(rules, { ...task, hasTools: true, tags: ['proof'] })?.name).toBe('tools');
    expect(matchRule(rules, { ...task, tags: ['proof'] })?.name).toBe('hard');
    expect(matchRule(rules, { ...task, inputTokens: 20_000 })?.name).toBe('long');
    expect(matchRule(rules, { ...task, inputTokens: 60_000 })).toBeUndefined();
    expect(matchRule(rules, task)).toBeUndefined();
  });
});

describe('chooseStart', () => {
  it('uses the matching rule, or the default', () => {
    const c = config({ rules: [{ name: 'hard', when: { tags: ['reasoning'] }, use: 'big' }] });
    expect(chooseStart(c, PRICING, { ...task, tags: ['reasoning'] })).toEqual({
      model: 'big',
      reason: 'rule "hard"',
      notes: [],
    });
    expect(chooseStart(c, PRICING, task).reason).toBe('default');
  });

  it('honours a pinned model and rejects an unknown one', () => {
    expect(chooseStart(config(), PRICING, task, 'big').reason).toBe('pinned');
    expect(() => chooseStart(config(), PRICING, task, 'nope')).toThrow(BudgetError);
  });

  it('moves down the tiers to meet a latency target, never up', () => {
    const c = config({
      models: {
        small: { provider: 'p', model: 'small', latencyMs: 800 },
        mid: { provider: 'p', model: 'mid', latencyMs: 3000 },
        big: { provider: 'p', model: 'big', latencyMs: 9000 },
      },
      rules: [{ name: 'hard', when: { tags: ['reasoning'] }, use: 'big', maxLatencyMs: 5000 }],
    });
    const d = chooseStart(c, PRICING, { ...task, tags: ['reasoning'] });
    expect(d.model).toBe('mid');
    expect(d.notes[0]).toMatch(/slower than the 5000 ms target/);
    // A task's own target overrides the rule's.
    expect(
      chooseStart(c, PRICING, { ...task, tags: ['reasoning'], maxLatencyMs: 1000 }).model,
    ).toBe('small');
    expect(
      chooseStart(c, PRICING, { ...task, tags: ['reasoning'], maxLatencyMs: 100 }).notes[0],
    ).toMatch(/no model meets/);
  });

  it('moves down the tiers to fit the budget, and fails when nothing fits', () => {
    // big: 500 in, 1500 out = 0.002 + 0.03 = $0.032; mid = $0.016; small = $0.0008
    const c = config({ default: 'big', budget: { perTaskUsd: 0.02 } });
    expect(estimateCost(c, PRICING, 'big', 500)).toBeCloseTo(0.032, 6);
    const d = chooseStart(c, PRICING, task);
    expect(d.model).toBe('mid');
    expect(d.notes[0]).toMatch(/exceed the \$0.02 budget; using mid/);
    expect(() => chooseStart(config({ budget: { perTaskUsd: 0.0001 } }), PRICING, task)).toThrow(
      /No model fits/,
    );
  });
});

describe('escalation', () => {
  it('names the next tier up, and stops at the top', () => {
    expect(escalation(config(), PRICING, 'small', 500, 0).model).toBe('mid');
    expect(escalation(config(), PRICING, 'big', 500, 0)).toEqual({
      model: null,
      note: 'big is the top tier',
    });
  });

  it('stops when the next tier would go over budget', () => {
    const c = config({ budget: { perTaskUsd: 0.02 } });
    expect(escalation(c, PRICING, 'small', 500, 0.001).model).toBe('mid');
    expect(escalation(c, PRICING, 'small', 500, 0.01).note).toMatch(
      /would exceed the \$0.02 budget/,
    );
  });
});
