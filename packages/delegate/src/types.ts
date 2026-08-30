import type { AdmissionReceipt } from './admission-receipt.js';
import type { RunEvent } from './run-events.js';
import type { SettlementCause } from './settlement.js';

export const MAX_DELEGATE_TASKS = 8;
export const EVIDENCE_SCHEMA_VERSION = 'delegate.evidence.v1' as const;

export type ExecutionMode = 'foreground' | 'background';
export type MutationMode = 'none' | 'patch' | 'worktree' | 'shared';
export type DelegateRunStatus = 'running' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled';

export interface CapabilityRequest {
  tools?: string[];
  mutation?: MutationMode;
  timeoutMs?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  /** Optional path roots for runtime read access. Undefined means unrestricted. */
  readRoots?: string[];
  /** Optional path roots for delegate_search access. Undefined means unrestricted. */
  searchRoots?: string[];
  /** Optional path roots that apply to both read and delegate_search. Undefined means unrestricted. */
  allowedPaths?: string[];
}

export interface DelegateTask {
  id?: string;
  task: string;
  label?: string;
  rationale?: string;
  model?: string;
  modelPolicy?: 'inherit' | 'economy' | 'balanced' | 'highest-capability';
  tokenAccounting?: 'provider-total' | 'uncached' | 'input-output';
  softBudgetThresholds?: number[];
  capabilities?: CapabilityRequest;
  expectedEvidence?: string[];
  nonGoals?: string[];
  /** Exact paths named structurally by the parent; never inferred from prose. */
  explicitPaths?: string[];
}

export interface SharedBudgetRequest {
  /** Shared fan-out token budget across all children in a delegation run. */
  maxTotalTokens?: number;
  /** Shared fan-out cost budget in USD across all children in a delegation run. */
  maxTotalCostUsd?: number;
}

export interface CapabilityGrant {
  mutation: MutationMode;
  tools: string[] | undefined;
  worktree: boolean;
  timeoutMs: number;
  maxTokens: number;
  maxCostUsd: number;
  refusedTools: string[];
  /** Optional path roots for runtime read access. Undefined means unrestricted. */
  readRoots?: string[];
  /** Optional path roots for delegate_search access. Undefined means unrestricted. */
  searchRoots?: string[];
  /** Optional path roots that apply to both read and delegate_search. Undefined means unrestricted. */
  allowedPaths?: string[];
}

export interface EvidenceClaim {
  claim: string;
  confidence: number;
  citations: string[];
}

export interface EvidenceArtifact {
  kind: 'file' | 'patch' | 'test' | 'log' | 'reference';
  path: string;
  description?: string;
}

export interface EvidencePacket {
  schemaVersion: typeof EVIDENCE_SCHEMA_VERSION;
  status: 'complete' | 'partial' | 'blocked' | 'failed';
  summary: string;
  claims: EvidenceClaim[];
  artifacts: EvidenceArtifact[];
  commands: string[];
  unresolved: string[];
}

export interface UsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  cost?: number;
}

export interface BudgetSnapshot {
  maxTotalTokens?: number;
  maxTotalCostUsd?: number;
  tokenPercent?: number;
  costPercent?: number;
  exhausted?: boolean;
  reason?: string;
  /** Optional structured settlement cause for budget-related run outcomes. */
  settlementCause?: SettlementCause;
}

export interface DuplicateToolCallDiagnosticSnapshot {
  tool: string;
  count: number;
  cacheHits: number;
}

export interface TokenCategoryProportionsSnapshot {
  input: number;
  output: number;
  other: number;
}

export interface PostRunDiagnosticsSnapshot {
  turns: number;
  toolCalls: number;
  inspectedPathsOutsideExplicitPaths?: string[];
  duplicateExactToolCalls: DuplicateToolCallDiagnosticSnapshot[];
  cacheHits: number;
  tokenCategoryProportions?: TokenCategoryProportionsSnapshot;
}

export interface ChildSnapshot {
  childId: string;
  taskId: string;
  label: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled';
  grant: CapabilityGrant;
  evidence?: EvidencePacket;
  error?: string;
  runtimeRunId?: string;
  usage?: UsageSnapshot;
  elapsedMs?: number;
  turns?: number;
  toolCalls?: number;
  lastActivityAt?: number;
  diagnostics?: PostRunDiagnosticsSnapshot;
  /** Optional v1 admission/refusal receipt; absent on legacy snapshots. */
  admissionReceipt?: AdmissionReceipt;
  /** Optional structured terminal cause; absent on legacy snapshots and successful children. */
  settlementCause?: SettlementCause;
}

export interface DelegateRunSnapshot {
  runId: string;
  intent: string;
  execution: ExecutionMode;
  status: DelegateRunStatus;
  createdAt: number;
  completedAt?: number;
  ownerSession?: string;
  hostPid?: number;
  children: ChildSnapshot[];
  usage?: UsageSnapshot;
  budget?: BudgetSnapshot;
  elapsedMs?: number;
  turns?: number;
  toolCalls?: number;
  lastActivityAt?: number;
  /** Optional bounded append-only v1 event stream; absent on legacy snapshots. */
  runEvents?: RunEvent[];
}
