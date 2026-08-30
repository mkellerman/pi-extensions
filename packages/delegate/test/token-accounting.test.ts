import { describe, expect, it } from 'vitest';
import { accountedTokens, aggregateAccountedTokens } from '../src/token-accounting.ts';
import type { UsageSnapshot } from '../src/types.ts';

const production: UsageSnapshot[] = [
  { inputTokens: 64_209, outputTokens: 3_807, cacheReadTokens: 485_888, totalTokens: 553_904 },
  { inputTokens: 69_396, outputTokens: 5_838, cacheReadTokens: 455_168, totalTokens: 530_402 },
  { inputTokens: 72_876, outputTokens: 4_319, cacheReadTokens: 464_384, totalTokens: 541_579 },
];

describe('token budget accounting', () => {
  it('does not charge repeated multi-turn cache reads to the default input-output budget', () => {
    expect(production.map((usage) => accountedTokens(usage, 'input-output'))).toEqual([68_016, 75_234, 77_195]);
    expect(production.every((usage) => accountedTokens(usage, 'input-output') < 500_000)).toBe(true);
  });

  it('keeps explicit provider-total accounting strict', () => {
    expect(production.every((usage) => accountedTokens(usage, 'provider-total') > 500_000)).toBe(true);
  });

  it('treats pi input and cache-read telemetry as disjoint for uncached accounting', () => {
    const usage = { ...production[0]!, cacheWriteTokens: 2_000 };
    expect(accountedTokens(usage, 'uncached')).toBe(70_016);
  });

  it('uses each child policy consistently in a shared aggregate', () => {
    expect(aggregateAccountedTokens([
      { usage: production[0], tokenAccounting: 'input-output' },
      { usage: production[1], tokenAccounting: 'provider-total' },
    ])).toBe(68_016 + 530_402);
  });
});
