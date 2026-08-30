import type { AdmissionReceipt } from './admission-receipt.js';
import type { TokenAccountingMode } from './config.js';
import type { ReasonCode } from './reason-codes.js';
import type { RunEvent } from './run-events.js';
import type { SettlementCause } from './settlement.js';

export const MAX_DELEGATE_TASKS = 8;
export const EVIDENCE_SCHEMA_VERSION = 'delegate.evidence.v1' as const;
export const STEERING_REQUEST_SCHEMA_VERSION = 'delegate.steering-request.v1' as const;
export const STEERING_EVENT_SCHEMA_VERSION = 'delegate.steering-event.v1' as const;

export const STEERING_LIMITS = {
  requestIdChars: 96,
  childIdChars: 64,
  messageChars: 4_000,
  previewChars: 500,
  reasonChars: 500,
  rootChars: 500,
  roots: 64,
} as const;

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

export interface SteeringNarrowingRequest {
  tools?: string[];
  /** Optional path roots for runtime read access. Omitted means no steering change. */
  readRoots?: string[];
  /** Optional path roots for delegate_search access. Omitted means no steering change. */
  searchRoots?: string[];
  /** Optional roots applying to both read and delegate_search. Omitted means no steering change. */
  allowedPaths?: string[];
  timeoutMs?: number;
  /** Absolute epoch-millis deadline; validators convert it into a non-increasing remaining timeout. */
  deadlineAt?: number;
  maxTokens?: number;
  maxCostUsd?: number;
}

export interface SteeringRequest {
  schemaVersion: typeof STEERING_REQUEST_SCHEMA_VERSION;
  requestId: string;
  childId: string;
  message?: string;
  /** Capability fields that can only narrow the child's current grant. Mutation/ownership are intentionally absent. */
  narrow?: SteeringNarrowingRequest;
  reason?: string;
}

export type SteeringEventType = 'requested' | 'refused' | 'delivered' | 'not-delivered' | 'narrowed' | (string & {});

export interface SteeringEvent {
  schemaVersion: typeof STEERING_EVENT_SCHEMA_VERSION;
  eventId: string;
  requestId: string;
  childId: string;
  at: number;
  type: SteeringEventType;
  messagePreview?: string;
  reasonCode?: ReasonCode;
  reasonKnown?: boolean;
  reasonDisplay?: string;
  receipt?: AdmissionReceipt;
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
  /** Accounting used by the shared limit. Children may override it individually. */
  tokenAccounting?: TokenAccountingMode;
  /** Tokens charged to this budget (distinct from provider-reported totalTokens). */
  accountedTokens?: number;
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
  /** Accounting policy used for this child's limit and contribution to shared limits. */
  tokenAccounting?: TokenAccountingMode;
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
