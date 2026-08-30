import * as path from 'node:path';
import type { AdmissionChangeInput } from './admission-receipt.js';
import type { CapabilityGrant, CapabilityRequest, MutationMode } from './types.js';

const MUTATING_TOOLS = new Set(['edit', 'write']);
const SAFE_TOOLS = new Set(['read']);
const KNOWN_TOOLS = new Set(['read', 'bash', 'edit', 'write']);
const MODES = new Set<MutationMode>(['none', 'patch', 'worktree', 'shared']);
export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
export const MAX_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_TOKENS = 500_000;
export const MAX_TOKENS = 2_000_000;
export const DEFAULT_MAX_COST_USD = 5;
export const MAX_COST_USD = 25;

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function roots(value: string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return [...new Set(value.filter((entry) => typeof entry === 'string' && entry.trim() && !entry.includes('\0')).map((entry) => entry.trim()))];
}

function underAny(candidate: string, parents: string[] | undefined): boolean {
  if (parents === undefined) return true;
  const resolved = pathResolveForGrant(candidate);
  return parents.some((parent) => {
    const base = pathResolveForGrant(parent);
    const rel = pathRelativeForGrant(base, resolved);
    return rel === '' || (!rel.startsWith('..') && !pathIsAbsoluteForGrant(rel));
  });
}

function pathResolveForGrant(value: string): string {
  // Capability grants are cwd-relative at runtime. Use a stable synthetic base
  // so admission can still reject obvious widening before runtime realpath
  // checks enforce symlink-safe containment.
  return path.posix.resolve('/', value.replaceAll('\\', '/'));
}

function pathRelativeForGrant(from: string, to: string): string {
  return path.posix.relative(from, to);
}

function pathIsAbsoluteForGrant(value: string): boolean {
  return path.posix.isAbsolute(value);
}

function effectiveRoots(grant: CapabilityGrant, kind: 'read' | 'search'): string[] | undefined {
  const specific = kind === 'read' ? grant.readRoots : grant.searchRoots;
  if (grant.allowedPaths === undefined && specific === undefined) return undefined;
  return [...(grant.allowedPaths ?? []), ...(specific ?? [])];
}

function narrowRoots(parent: string[] | undefined, requested: string[] | undefined): string[] | undefined {
  if (requested === undefined) return parent;
  if (parent === undefined) return requested;
  return requested.filter((entry) => underAny(entry, parent));
}

export const DEFAULT_PARENT_GRANT: CapabilityGrant = {
  mutation: 'shared', tools: [...KNOWN_TOOLS], worktree: false,
  timeoutMs: MAX_TIMEOUT_MS, maxTokens: MAX_TOKENS, maxCostUsd: MAX_COST_USD, refusedTools: [],
};

export function grantCapabilities(request: CapabilityRequest | undefined): CapabilityGrant {
  const candidate = request?.mutation;
  const mutation: MutationMode = candidate && MODES.has(candidate) ? candidate : 'none';
  const requested = request?.tools?.filter((tool) => KNOWN_TOOLS.has(tool));
  const tools = mutation === 'none' || mutation === 'patch'
    ? (requested ?? [...SAFE_TOOLS]).filter((tool) => SAFE_TOOLS.has(tool))
    : [...new Set(requested ?? DEFAULT_PARENT_GRANT.tools ?? [])];
  const grant: CapabilityGrant = {
    mutation, tools, worktree: mutation === 'worktree',
    timeoutMs: Math.floor(clamp(request?.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, MAX_TIMEOUT_MS)),
    maxTokens: Math.floor(clamp(request?.maxTokens, DEFAULT_MAX_TOKENS, 1_000, MAX_TOKENS)),
    maxCostUsd: clamp(request?.maxCostUsd, DEFAULT_MAX_COST_USD, 0.01, MAX_COST_USD),
    refusedTools: (request?.tools ?? []).filter((tool) => !tools.includes(tool)),
  };
  const readRoots = roots(request?.readRoots);
  const searchRoots = roots(request?.searchRoots);
  const allowedPaths = roots(request?.allowedPaths);
  if (readRoots !== undefined) grant.readRoots = readRoots;
  if (searchRoots !== undefined) grant.searchRoots = searchRoots;
  if (allowedPaths !== undefined) grant.allowedPaths = allowedPaths;
  return grant;
}

export function narrowCapabilities(parent: CapabilityGrant, requested: CapabilityGrant): CapabilityGrant {
  const rank: Record<MutationMode, number> = { none: 0, patch: 0, worktree: 1, shared: 2 };
  const mutation = rank[requested.mutation] <= rank[parent.mutation] ? requested.mutation : parent.mutation;
  const tools = requested.tools === undefined ? parent.tools : parent.tools === undefined
    ? requested.tools : requested.tools.filter((tool) => parent.tools!.includes(tool));
  const grant: CapabilityGrant = {
    mutation, tools, worktree: mutation === 'worktree',
    timeoutMs: Math.min(parent.timeoutMs, requested.timeoutMs),
    maxTokens: Math.min(parent.maxTokens, requested.maxTokens),
    maxCostUsd: Math.min(parent.maxCostUsd, requested.maxCostUsd),
    refusedTools: [...new Set([...requested.refusedTools, ...(requested.tools ?? []).filter((tool) => !(tools ?? []).includes(tool))])],
  };
  const allowedPaths = narrowRoots(parent.allowedPaths, requested.allowedPaths);
  const readRoots = narrowRoots(effectiveRoots(parent, 'read'), requested.readRoots);
  const searchRoots = narrowRoots(effectiveRoots(parent, 'search'), requested.searchRoots);
  if (allowedPaths !== undefined) grant.allowedPaths = allowedPaths;
  if (readRoots !== undefined) grant.readRoots = readRoots;
  if (searchRoots !== undefined) grant.searchRoots = searchRoots;
  return grant;
}

function sameArray(left: string[] | undefined, right: string[] | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function pushRootChange(changes: AdmissionChangeInput[], field: 'allowedPaths' | 'readRoots' | 'searchRoots', requested: string[] | undefined, admitted: string[] | undefined): void {
  if (sameArray(requested, admitted)) return;
  changes.push({
    field: `capabilities.${field}`,
    reasonCode: 'delegate.capability.paths_narrowed',
    requested,
    admitted,
  });
}

export function capabilityChanges(requested: CapabilityGrant, admitted: CapabilityGrant): AdmissionChangeInput[] {
  const changes: AdmissionChangeInput[] = [];
  if (requested.mutation !== admitted.mutation) {
    changes.push({ field: 'capabilities.mutation', reasonCode: 'delegate.capability.mutation_narrowed', requested: requested.mutation, admitted: admitted.mutation });
  }
  if (!sameArray(requested.tools, admitted.tools) || requested.refusedTools.length > 0) {
    changes.push({ field: 'capabilities.tools', reasonCode: 'delegate.capability.tools_narrowed', requested: requested.tools, admitted: admitted.tools, message: requested.refusedTools.length > 0 ? `refused tools: ${requested.refusedTools.join(', ')}` : undefined });
  }
  if (requested.timeoutMs !== admitted.timeoutMs) {
    changes.push({ field: 'capabilities.timeoutMs', reasonCode: 'delegate.capability.timeout_narrowed', requested: requested.timeoutMs, admitted: admitted.timeoutMs });
  }
  if (requested.maxTokens !== admitted.maxTokens) {
    changes.push({ field: 'capabilities.maxTokens', reasonCode: 'delegate.capability.tokens_narrowed', requested: requested.maxTokens, admitted: admitted.maxTokens });
  }
  if (requested.maxCostUsd !== admitted.maxCostUsd) {
    changes.push({ field: 'capabilities.maxCostUsd', reasonCode: 'delegate.capability.cost_narrowed', requested: requested.maxCostUsd, admitted: admitted.maxCostUsd });
  }
  pushRootChange(changes, 'allowedPaths', requested.allowedPaths, admitted.allowedPaths);
  pushRootChange(changes, 'readRoots', requested.readRoots, admitted.readRoots);
  pushRootChange(changes, 'searchRoots', requested.searchRoots, admitted.searchRoots);
  return changes;
}

export function isMonotonicGrant(parent: CapabilityGrant, child: CapabilityGrant): boolean {
  const rank: Record<MutationMode, number> = { none: 0, patch: 0, worktree: 1, shared: 2 };
  if (rank[child.mutation] > rank[parent.mutation]) return false;
  if (child.timeoutMs > parent.timeoutMs || child.maxTokens > parent.maxTokens || child.maxCostUsd > parent.maxCostUsd) return false;
  if (parent.tools !== undefined) {
    if (child.tools === undefined) return false;
    if (!child.tools.every((tool) => parent.tools!.includes(tool))) return false;
  }
  for (const kind of ['read', 'search'] as const) {
    const parentRoots = effectiveRoots(parent, kind);
    const childRoots = effectiveRoots(child, kind);
    if (parentRoots !== undefined) {
      if (childRoots === undefined) return false;
      if (!childRoots.every((entry) => underAny(entry, parentRoots))) return false;
    }
  }
  return true;
}

export function hasMutatingTool(grant: CapabilityGrant): boolean {
  return grant.tools === undefined || grant.tools.some((tool) => MUTATING_TOOLS.has(tool));
}
