import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from '../../src/core/config.ts';
import { costOf, estimateTokens } from '../../src/core/pricing.ts';
import { config, PRICING } from '../helpers.ts';

describe('parseConfig', () => {
  it('fills in the defaults', () => {
    const c = config();
    expect(c.escalate.maxSteps).toBe(1);
    expect(c.budget.expectedOutputTokens).toBe(1500);
    expect(c.maxTokens).toBe(16000);
    expect(c.trace).toEqual({ content: 'redacted', patterns: [] });
  });

  it('rejects names that refer to nothing, unpriced models and bad patterns', () => {
    const bad = () =>
      parseConfig(
        {
          providers: { p: { type: 'fake' } },
          models: {
            small: { provider: 'p', model: 'small' },
            odd: { provider: 'q', model: 'unpriced' },
          },
          tiers: ['small', 'ghost'],
          rules: [{ name: 'r', when: {}, use: 'nobody' }],
          default: 'small',
          fallbacks: { small: ['phantom'] },
          trace: { patterns: ['(unclosed'] },
        },
        PRICING,
      );
    expect(bad).toThrow(ConfigError);
    try {
      bad();
    } catch (error) {
      const message = (error as Error).message;
      for (const expected of [
        'models.odd: no provider named "q"',
        'no price for "q:unpriced"',
        'tiers[1]: no model named "ghost"',
        'rules[0].use: no model named "nobody"',
        'fallbacks.small[0]: no model named "phantom"',
        'trace.patterns[0]: not a valid regular expression',
      ]) {
        expect(message).toContain(expected);
      }
    }
  });

  it('rejects unknown keys and wrong shapes', () => {
    expect(() => parseConfig({ ...config(), surprise: true }, PRICING)).toThrow(/not valid/);
    expect(() => parseConfig({ providers: {} }, PRICING)).toThrow(/models/);
  });
});

describe('costOf', () => {
  const haiku = {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    above: [{ inputTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }],
  };

  it('prices every kind of token', () => {
    const usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
    };
    // Over 100K prompt tokens, so the long-prompt rates apply to the whole call.
    expect(costOf(haiku, usage)).toBeCloseTo(0.5 + 2.5 + 0.05, 9);
    expect(
      costOf(haiku, {
        inputTokens: 1000,
        outputTokens: 2000,
        cacheReadTokens: 0,
        cacheWriteTokens: 4000,
      }),
    ).toBeCloseTo((1000 * 0.1 + 2000 * 0.5 + 4000 * 0.125) / 1e6, 12);
  });

  it('switches tier on the whole prompt, cache included', () => {
    const just = {
      inputTokens: 60_000,
      outputTokens: 0,
      cacheReadTokens: 40_001,
      cacheWriteTokens: 0,
    };
    expect(costOf(haiku, just)).toBeCloseTo((60_000 * 0.5 + 40_001 * 0.05) / 1e6, 12);
  });

  it('estimates about four characters a token', () => {
    expect(estimateTokens('abcdefgh')).toBe(2);
    expect(estimateTokens('abcdefghi')).toBe(3);
  });
});
