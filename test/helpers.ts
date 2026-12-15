import { parseConfig, type RouterConfig } from '../src/core/config.ts';
import type { Pricing } from '../src/core/pricing.ts';
import { Router, type RouterOptions } from '../src/core/run.ts';
import type { Provider } from '../src/core/types.ts';
import { BUILTIN_TOOLS } from '../src/tools/tools.ts';
import { TraceStore, type TraceOptions } from '../src/trace/store.ts';

/** Prices shaped like Haiku, Sonnet and Opus 5.5, under a test provider. */
export const PRICING: Pricing = {
  lastVerified: '2026-12-15',
  source: 'test',
  models: {
    'p:small': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
    'p:mid': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    'p:big': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  },
};

/** Three tiers on one fake provider "p", with no retry delay. Override any part. */
export function config(overrides: Record<string, unknown> = {}): RouterConfig {
  return parseConfig(
    {
      providers: { p: { type: 'fake' } },
      models: {
        small: { provider: 'p', model: 'small' },
        mid: { provider: 'p', model: 'mid' },
        big: { provider: 'p', model: 'big' },
      },
      tiers: ['small', 'mid', 'big'],
      default: 'small',
      retry: { attempts: 2, baseDelayMs: 100 },
      ...overrides,
    },
    PRICING,
  );
}

export function router(
  provider: Provider,
  options: Partial<RouterOptions> & { trace?: TraceOptions } = {},
): { router: Router; store: TraceStore; sleeps: number[] } {
  const store = new TraceStore(':memory:', options.trace);
  const sleeps: number[] = [];
  return {
    router: new Router({
      config: config(),
      pricing: PRICING,
      providers: { p: provider },
      tools: BUILTIN_TOOLS,
      store,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      ...options,
    }),
    store,
    sleeps,
  };
}
