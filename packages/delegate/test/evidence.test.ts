import { describe, expect, it } from 'vitest';
import { EVIDENCE_LIMITS, normalizeEvidence, sanitizeTerminalString } from '../src/evidence.ts';

const renderedLength = (packet: ReturnType<typeof normalizeEvidence>) => [
  packet.summary,
  ...packet.claims.flatMap((claim) => [claim.claim, ...claim.citations]),
  ...packet.artifacts.flatMap((artifact) => [artifact.path, artifact.description ?? '']),
  ...packet.commands,
  ...packet.unresolved,
].join('').length;

describe('bounded evidence normalization', () => {
  it('strips ANSI, OSC, C0, C1, and other terminal control characters from rendered fields', () => {
    const packet = normalizeEvidence({
      status: 'complete',
      summary: '\u001b[31mred\u001b[0m\u0007\u009b31mtext\u009b0m\u001b]2;owned\u0007ok',
      claims: [{ claim: 'claim\n\u001b[2Jsafe', confidence: 0.7, citations: ['\u001b]8;;https://x\u0007link\u001b]8;;\u0007path:1'] }],
      artifacts: [{ kind: 'file', path: 'src/evil\rname.ts', description: '\u001bPpayload\u001b\\desc\u0085' }],
      commands: ['npm test\u001b[?25l'],
      unresolved: ['fix\u0000me'],
    });

    expect(packet.summary).toBe('redtextok');
    expect(packet.claims[0]?.claim).toBe('claimsafe');
    expect(packet.claims[0]?.citations[0]).toBe('linkpath:1');
    expect(packet.artifacts[0]?.path).toBe('src/evilname.ts');
    expect(packet.artifacts[0]?.description).toBe('desc');
    expect(packet.commands[0]).toBe('npm test');
    expect(packet.unresolved[0]).toBe('fixme');
    expect(JSON.stringify(packet)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it('applies deterministic per-field and per-array bounds with truncation indicators', () => {
    const packet = normalizeEvidence({
      status: 'complete',
      summary: 's'.repeat(EVIDENCE_LIMITS.summaryChars + 50),
      claims: Array.from({ length: EVIDENCE_LIMITS.claims + 5 }, (_, index) => ({
        claim: `claim-${index}-${'x'.repeat(EVIDENCE_LIMITS.claimChars + 25)}`,
        confidence: Number.NaN,
        citations: Array.from({ length: EVIDENCE_LIMITS.citationsPerClaim + 4 }, (__, citation) => `citation-${citation}`),
      })),
      artifacts: Array.from({ length: EVIDENCE_LIMITS.artifacts + 5 }, (_, index) => ({ kind: 'file', path: `path-${index}-${'p'.repeat(EVIDENCE_LIMITS.artifactPathChars + 25)}` })),
      commands: Array.from({ length: EVIDENCE_LIMITS.commands + 5 }, (_, index) => `cmd-${index}`),
      unresolved: Array.from({ length: EVIDENCE_LIMITS.unresolved + 5 }, (_, index) => `todo-${index}`),
    });

    expect(packet.summary).toHaveLength(EVIDENCE_LIMITS.summaryChars);
    expect(packet.summary.endsWith('…[truncated]')).toBe(true);
    expect(packet.claims.length).toBeLessThanOrEqual(EVIDENCE_LIMITS.claims);
    expect(packet.claims[0]?.claim.length).toBeLessThanOrEqual(EVIDENCE_LIMITS.claimChars);
    expect(packet.claims[0]?.claim.endsWith('…[truncated]')).toBe(true);
    expect(packet.claims[0]?.confidence).toBe(0.5);
    expect(packet.claims[0]?.citations).toHaveLength(EVIDENCE_LIMITS.citationsPerClaim);
    expect(packet.claims[0]?.citations.at(-1)).toBe('…[truncated-items]');
    expect(packet.artifacts.length).toBeLessThanOrEqual(EVIDENCE_LIMITS.artifacts);
    expect(packet.commands.length).toBeLessThanOrEqual(EVIDENCE_LIMITS.commands);
    expect(packet.unresolved.length).toBeLessThanOrEqual(EVIDENCE_LIMITS.unresolved);
    expect(renderedLength(packet)).toBeLessThanOrEqual(EVIDENCE_LIMITS.totalRenderedChars);
  });

  it('normalizes oversized evidence deterministically within the total rendered budget', () => {
    const source = {
      status: 'partial',
      summary: 'summary '.repeat(1_000),
      claims: Array.from({ length: 40 }, (_, index) => ({ claim: `claim-${index} ${'x'.repeat(900)}`, confidence: 0.9, citations: ['a'.repeat(250), 'b'.repeat(250)] })),
      artifacts: Array.from({ length: 40 }, (_, index) => ({ kind: 'log', path: `logs/${index}/${'p'.repeat(400)}`, description: 'd'.repeat(900) })),
      commands: Array.from({ length: 40 }, () => 'npm test '.repeat(100)),
      unresolved: Array.from({ length: 40 }, () => 'todo '.repeat(200)),
    };

    const first = normalizeEvidence(source);
    const second = normalizeEvidence(source);

    expect(first).toEqual(second);
    expect(renderedLength(first)).toBeLessThanOrEqual(EVIDENCE_LIMITS.totalRenderedChars);
  });
});

describe('terminal sanitization helper', () => {
  it('can be reused for child-controlled labels', () => {
    expect(sanitizeTerminalString('\u001b[35magent\u001b[0m\n', { maxChars: 10 })).toBe('agent');
  });
});
