import { boaAdapter } from './boaAdapter.ts';
import { cbeAdapter } from './cbeAdapter.ts';
import { telebirrAdapter } from './telebirrAdapter.ts';
import type { ProviderAdapter, ProviderCode } from './types.ts';

export type ProviderRegistry = Record<ProviderCode, ProviderAdapter>;

export const defaultProviderRegistry: ProviderRegistry = {
  CBE: cbeAdapter,
  TELEBIRR: telebirrAdapter,
  BOA: boaAdapter,
};

export function getProviderAdapter(
  provider: ProviderCode,
  registry: ProviderRegistry = defaultProviderRegistry,
): ProviderAdapter {
  const adapter = registry[provider];
  if (!adapter) {
    throw new Error(`Unsupported payment provider: ${provider}`);
  }
  return adapter;
}

export * from './types.ts';
