import type { RouterConfig } from '../core/config.ts';
import type { Provider } from '../core/types.ts';
import { anthropicProvider } from './anthropic.ts';
import { demoScript } from './demo.ts';
import { fakeProvider, type FakeScript } from './fake.ts';
import { openAICompatibleProvider } from './openai-compatible.ts';

/**
 * Builds a provider for each entry in the config. Keys come from the environment variable each entry
 * names; an Anthropic entry without one uses the SDK's own lookup (ANTHROPIC_API_KEY, then the
 * profile `ant auth login` stores). Nothing here reads or prints a key's value except to hand it to
 * the client.
 */
export function buildProviders(
  config: RouterConfig,
  env: Readonly<Record<string, string | undefined>>,
  fakeScript: () => FakeScript = demoScript,
): Record<string, Provider> {
  const providers: Record<string, Provider> = {};
  for (const [name, p] of Object.entries(config.providers)) {
    switch (p.type) {
      case 'anthropic':
        providers[name] = anthropicProvider({
          name,
          apiKey: p.apiKeyEnv ? env[p.apiKeyEnv] : undefined,
          baseURL: p.baseUrl,
          timeout: p.timeoutMs,
        });
        break;
      case 'openai-compatible':
        providers[name] = openAICompatibleProvider({
          name,
          baseUrl: p.baseUrl,
          apiKey: p.apiKeyEnv ? env[p.apiKeyEnv] : undefined,
          maxTokensField: p.maxTokensField,
          timeout: p.timeoutMs,
        });
        break;
      case 'fake':
        providers[name] = fakeProvider(name, fakeScript());
        break;
    }
  }
  return providers;
}
