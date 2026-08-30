import { EVIDENCE_SCHEMA_VERSION, type EvidencePacket } from './types.js';
import { sanitizeTerminalField, truncateTerminalString } from './sanitize.js';

export const EVIDENCE_LIMITS = {
  summaryChars: 2_000,
  claims: 32,
  claimChars: 1_000,
  citationsPerClaim: 8,
  citationChars: 300,
  artifacts: 32,
  artifactPathChars: 500,
  artifactDescriptionChars: 1_000,
  commands: 32,
  commandChars: 1_000,
  unresolved: 32,
  unresolvedChars: 1_000,
  totalRenderedChars: 20_000,
} as const;

export const EVIDENCE_ARRAY_TRUNCATION_INDICATOR = '…[truncated-items]' as const;

export type EvidencePacketWithSteeringRevision = EvidencePacket & { readonly finalSteeringRevision?: number };

const STATUSES = new Set(['complete', 'partial', 'blocked', 'failed']);
const ARTIFACT_KINDS = new Set(['file', 'patch', 'test', 'log', 'reference']);

function sanitizeList(input: unknown, field: Parameters<typeof sanitizeTerminalField>[0], maxItems: number): string[] {
  if (!Array.isArray(input)) return [];
  const out = input
    .filter((x): x is string => typeof x === 'string')
    .slice(0, maxItems)
    .map((x) => sanitizeTerminalField(field, x))
    .filter((x) => x.length > 0);
  if (input.length > maxItems && out.length < maxItems) out.push(EVIDENCE_ARRAY_TRUNCATION_INDICATOR);
  else if (input.length > maxItems && out.length > 0) out[out.length - 1] = EVIDENCE_ARRAY_TRUNCATION_INDICATOR;
  return out;
}

function safeSteeringRevision(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function evidenceWithFinalSteeringRevision(packet: EvidencePacket, revision: unknown): EvidencePacketWithSteeringRevision {
  const finalSteeringRevision = safeSteeringRevision(revision);
  return finalSteeringRevision === undefined ? packet : { ...packet, finalSteeringRevision };
}

function enforceTotalRenderedLimit(packet: EvidencePacket): EvidencePacket {
  let remaining = EVIDENCE_LIMITS.totalRenderedChars;
  const fit = (value: string): string => {
    if (remaining <= 0) return '';
    if (value.length <= remaining) {
      remaining -= value.length;
      return value;
    }
    const next = truncateTerminalString(value, remaining);
    remaining -= next.length;
    return next;
  };

  packet.summary = fit(packet.summary);
  packet.claims = packet.claims.map((claim) => ({
    ...claim,
    claim: fit(claim.claim),
    citations: claim.citations.map(fit).filter(Boolean),
  })).filter((claim) => claim.claim.length > 0);
  packet.artifacts = packet.artifacts.map((artifact) => {
    const description = typeof artifact.description === 'string' ? fit(artifact.description) : undefined;
    return {
      ...artifact,
      path: fit(artifact.path),
      ...(description ? { description } : {}),
    };
  }).filter((artifact) => artifact.path.length > 0);
  packet.commands = packet.commands.map(fit).filter(Boolean);
  packet.unresolved = packet.unresolved.map(fit).filter(Boolean);
  return packet;
}

export function normalizeEvidence(value: unknown, fallbackSummary = ''): EvidencePacketWithSteeringRevision {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const status = STATUSES.has(String(source.status)) ? (source.status as EvidencePacket['status']) : 'partial';
  const claims = Array.isArray(source.claims)
    ? source.claims.slice(0, EVIDENCE_LIMITS.claims).flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const row = item as Record<string, unknown>;
        if (typeof row.claim !== 'string') return [];
        const claim = sanitizeTerminalField('claim', row.claim);
        if (!claim) return [];
        const rawConfidence = typeof row.confidence === 'number' ? row.confidence : 0.5;
        return [{
          claim,
          confidence: Number.isFinite(rawConfidence) ? Math.max(0, Math.min(1, rawConfidence)) : 0.5,
          citations: sanitizeList(row.citations, 'citation', EVIDENCE_LIMITS.citationsPerClaim),
        }];
      })
    : [];
  const artifacts = Array.isArray(source.artifacts)
    ? source.artifacts.slice(0, EVIDENCE_LIMITS.artifacts).flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const row = item as Record<string, unknown>;
        if (!ARTIFACT_KINDS.has(String(row.kind)) || typeof row.path !== 'string') return [];
        const path = sanitizeTerminalField('artifactPath', row.path);
        if (!path) return [];
        const description = typeof row.description === 'string'
          ? sanitizeTerminalField('artifactDescription', row.description)
          : '';
        return [{
          kind: row.kind as EvidencePacket['artifacts'][number]['kind'],
          path,
          ...(description ? { description } : {}),
        }];
      })
    : [];
  const packet: EvidencePacket = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    status,
    summary: sanitizeTerminalField('summary', typeof source.summary === 'string' ? source.summary : fallbackSummary),
    claims,
    artifacts,
    commands: sanitizeList(source.commands, 'command', EVIDENCE_LIMITS.commands),
    unresolved: sanitizeList(source.unresolved, 'unresolved', EVIDENCE_LIMITS.unresolved),
  };
  const bounded = enforceTotalRenderedLimit(packet);
  return evidenceWithFinalSteeringRevision(bounded, source.finalSteeringRevision);
}

export { sanitizeTerminalField, sanitizeTerminalString, stripTerminalControls, truncateTerminalString } from './sanitize.js';
export type { SanitizeTerminalStringOptions, TerminalStringField } from './sanitize.js';
