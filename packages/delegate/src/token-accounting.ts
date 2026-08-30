import type { TokenAccountingMode } from './config.js';
import type { UsageSnapshot } from './types.js';

/**
 * Convert provider usage into the amount charged against a token budget.
 * Pi reports `inputTokens` and cache reads as disjoint categories, so cache
 * reads must not be subtracted from input (doing so undercounts uncached use).
 */
export function accountedTokens(usage: UsageSnapshot, mode: TokenAccountingMode): number {
  switch (mode) {
    case 'input-output':
      return usage.inputTokens + usage.outputTokens;
    case 'uncached':
      return usage.inputTokens + usage.outputTokens + (usage.cacheWriteTokens ?? 0);
    case 'provider-total':
      return usage.totalTokens;
  }
}

export function aggregateAccountedTokens(
  children: readonly { usage?: UsageSnapshot; tokenAccounting?: TokenAccountingMode }[],
  fallback: TokenAccountingMode = 'input-output',
): number {
  return children.reduce((total, child) => total + (child.usage ? accountedTokens(child.usage, child.tokenAccounting ?? fallback) : 0), 0);
}
