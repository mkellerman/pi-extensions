import { Type } from 'typebox';
import { EVIDENCE_LIMITS } from './evidence.js';
import { EVIDENCE_SCHEMA_VERSION, STEERING_LIMITS, STEERING_REQUEST_SCHEMA_VERSION } from './types.js';
import type { AdmissionReceipt } from './admission-receipt.js';
import type { RunEvent } from './run-events.js';
import type { BudgetSnapshot, CapabilityGrant, DelegateRunSnapshot, DelegateTask, EvidenceArtifact, EvidenceClaim } from './types.js';

export const EvidenceSchema = Type.Object({
  schemaVersion: Type.Literal(EVIDENCE_SCHEMA_VERSION),
  status: Type.Union([Type.Literal('complete'), Type.Literal('partial'), Type.Literal('blocked'), Type.Literal('failed')]),
  summary: Type.String({ maxLength: EVIDENCE_LIMITS.summaryChars }),
  claims: Type.Array(Type.Object({ claim: Type.String({ maxLength: EVIDENCE_LIMITS.claimChars }), confidence: Type.Number({ minimum: 0, maximum: 1 }), citations: Type.Array(Type.String({ maxLength: EVIDENCE_LIMITS.citationChars }), { maxItems: EVIDENCE_LIMITS.citationsPerClaim }) }), { maxItems: EVIDENCE_LIMITS.claims }),
  artifacts: Type.Array(Type.Object({
    kind: Type.Union([Type.Literal('file'), Type.Literal('patch'), Type.Literal('test'), Type.Literal('log'), Type.Literal('reference')]),
    path: Type.String({ maxLength: EVIDENCE_LIMITS.artifactPathChars }),
    description: Type.Optional(Type.String({ maxLength: EVIDENCE_LIMITS.artifactDescriptionChars })),
  }), { maxItems: EVIDENCE_LIMITS.artifacts }),
  commands: Type.Array(Type.String({ maxLength: EVIDENCE_LIMITS.commandChars }), { maxItems: EVIDENCE_LIMITS.commands }),
  unresolved: Type.Array(Type.String({ maxLength: EVIDENCE_LIMITS.unresolvedChars }), { maxItems: EVIDENCE_LIMITS.unresolved }),
});

export const SharedBudgetSchema = Type.Object({
  maxTotalTokens: Type.Optional(Type.Number({ description: 'Optional shared aggregate token budget for this fan-out run' })),
  maxTotalCostUsd: Type.Optional(Type.Number({ description: 'Optional shared aggregate cost budget in USD for this fan-out run' })),
});

export const TaskSchema = Type.Object({
  id: Type.Optional(Type.String({ description: 'Stable task id within this delegation run' })),
  task: Type.String({ description: 'Full, self-contained child task' }),
  label: Type.Optional(Type.String({ description: 'Readable child label' })),
  rationale: Type.Optional(Type.String({ description: 'Why separate context or parallel execution helps' })),
  model: Type.Optional(Type.String({ description: 'Optional exact provider/model selector; overrides modelPolicy' })),
  modelPolicy: Type.Optional(Type.Union([Type.Literal('inherit'), Type.Literal('economy'), Type.Literal('balanced'), Type.Literal('highest-capability')], { description: 'Optional user-configured model policy; policies never hard-code model names' })),
  tokenAccounting: Type.Optional(Type.Union([Type.Literal('provider-total'), Type.Literal('uncached'), Type.Literal('input-output')], { description: 'Token budget accounting; default input-output. provider-total explicitly includes repeated cache reads.' })),
  softBudgetThresholds: Type.Optional(Type.Array(Type.Number(), { description: 'Optional soft budget notification ratios or percentages' })),
  expectedEvidence: Type.Optional(Type.Array(Type.String())),
  nonGoals: Type.Optional(Type.Array(Type.String())),
  explicitPaths: Type.Optional(Type.Array(Type.String({ description: 'Exact task paths named structurally; used only for descriptive diagnostics, never inferred from prose' }))),
  capabilities: Type.Optional(Type.Object({
    tools: Type.Optional(Type.Array(Type.String(), { description: 'Requested built-in tools; the runtime may narrow these' })),
    mutation: Type.Optional(Type.Union([
      Type.Literal('none'), Type.Literal('patch'), Type.Literal('worktree'), Type.Literal('shared'),
    ], { description: 'none/patch are read-only; worktree isolates writes; shared requires one foreground task' })),
    timeoutMs: Type.Optional(Type.Number()),
    maxTokens: Type.Optional(Type.Number({ description: 'Cumulative budget-accounted token limit; default 500000, max 2000000' })),
    maxCostUsd: Type.Optional(Type.Number({ description: 'Cumulative provider-reported cost budget in USD; default 5, max 25' })),
    readRoots: Type.Optional(Type.Array(Type.String(), { description: 'Optional read roots; undefined means unrestricted' })),
    searchRoots: Type.Optional(Type.Array(Type.String(), { description: 'Optional delegate_search roots; undefined means unrestricted' })),
    allowedPaths: Type.Optional(Type.Array(Type.String(), { description: 'Optional roots applying to both read and delegate_search; undefined means unrestricted' })),
  })),
});

export const SteeringNarrowingSchema = Type.Object({
  tools: Type.Optional(Type.Array(Type.String(), { maxItems: STEERING_LIMITS.roots, description: 'Optional requested tool subset; omitted means unchanged' })),
  readRoots: Type.Optional(Type.Array(Type.String({ maxLength: STEERING_LIMITS.rootChars }), { maxItems: STEERING_LIMITS.roots, description: 'Optional read-root subset; omitted means unchanged' })),
  searchRoots: Type.Optional(Type.Array(Type.String({ maxLength: STEERING_LIMITS.rootChars }), { maxItems: STEERING_LIMITS.roots, description: 'Optional search-root subset; omitted means unchanged' })),
  allowedPaths: Type.Optional(Type.Array(Type.String({ maxLength: STEERING_LIMITS.rootChars }), { maxItems: STEERING_LIMITS.roots, description: 'Optional common-root subset; omitted means unchanged' })),
  timeoutMs: Type.Optional(Type.Number({ description: 'Optional remaining timeout; must be non-increasing versus current child grant' })),
  deadlineAt: Type.Optional(Type.Number({ description: 'Optional epoch-millis deadline; must not extend current child timeout' })),
  maxTokens: Type.Optional(Type.Number({ description: 'Optional token budget; must be non-increasing versus current child grant' })),
  maxCostUsd: Type.Optional(Type.Number({ description: 'Optional cost budget; must be non-increasing versus current child grant' })),
}, { additionalProperties: false });

export const SteeringRequestSchema = Type.Object({
  schemaVersion: Type.Literal(STEERING_REQUEST_SCHEMA_VERSION),
  requestId: Type.String({ maxLength: STEERING_LIMITS.requestIdChars }),
  childId: Type.String({ maxLength: STEERING_LIMITS.childIdChars }),
  message: Type.Optional(Type.String({ maxLength: STEERING_LIMITS.messageChars })),
  narrow: Type.Optional(SteeringNarrowingSchema),
  reason: Type.Optional(Type.String({ maxLength: STEERING_LIMITS.reasonChars })),
}, { additionalProperties: false });

export const DelegateToolParametersSchema = Type.Object({
  action: Type.Union([Type.Literal('start'), Type.Literal('status'), Type.Literal('result'), Type.Literal('cancel'), Type.Literal('steer')]),
  intent: Type.Optional(Type.String({ description: 'Why this delegation run exists; required for start' })),
  execution: Type.Optional(Type.Union([Type.Literal('foreground'), Type.Literal('background')])),
  tasks: Type.Optional(Type.Array(TaskSchema, { description: 'Independent child contracts; required for start' })),
  sharedBudget: Type.Optional(SharedBudgetSchema),
  maxTotalTokens: Type.Optional(Type.Number({ description: 'Optional shared aggregate token budget for this fan-out run' })),
  maxTotalCostUsd: Type.Optional(Type.Number({ description: 'Optional shared aggregate cost budget in USD' })),
  runId: Type.Optional(Type.String({ description: 'Full run id or unique prefix for status/result/cancel/steer' })),
  childId: Type.Optional(Type.String({ description: 'Optional child id for cancel; required for steer' })),
  requestId: Type.Optional(Type.String({ maxLength: STEERING_LIMITS.requestIdChars, description: 'Optional idempotency key for steering' })),
  message: Type.Optional(Type.String({ maxLength: STEERING_LIMITS.messageChars, description: 'Bounded message injected into a running child for steer' })),
  narrow: Type.Optional(SteeringNarrowingSchema),
  reason: Type.Optional(Type.String({ maxLength: STEERING_LIMITS.reasonChars })),
});

export type DelegateToolAction = 'start' | 'status' | 'result' | 'cancel' | 'steer';

export interface AdmissionMetadataExtension {
  readonly kind: 'admission-metadata';
  readonly values: Record<string, unknown>;
  readonly receipt?: AdmissionReceipt;
}

export type RunEventExtension = RunEvent & { readonly kind?: 'run-event' };

export interface ChildControlActionExtension {
  readonly kind: 'child-control-action';
  readonly action: 'cancel' | string;
  readonly childId?: string;
  readonly reason?: string;
}

export interface AuxiliaryEvidenceRequestExtension {
  readonly kind: 'auxiliary-evidence-request';
  readonly requestId: string;
  readonly prompt: string;
  readonly relatedClaims?: EvidenceClaim[];
  readonly relatedArtifacts?: EvidenceArtifact[];
}

export interface RerunLineageExtension {
  readonly kind: 'rerun-lineage';
  readonly parentRunId: string;
  readonly parentChildId?: string;
  readonly changedInputs?: string[];
}

export interface DelegateIntegrationExtensions {
  admissionMetadata?: AdmissionMetadataExtension;
  runEvents?: RunEventExtension[];
  childControls?: ChildControlActionExtension[];
  auxiliaryEvidenceRequests?: AuxiliaryEvidenceRequestExtension[];
  rerunLineage?: RerunLineageExtension;
}

export type DelegateTaskWithSeams = DelegateTask & { extensions?: DelegateIntegrationExtensions };
export type DelegateRunWithSeams = DelegateRunSnapshot & { extensions?: DelegateIntegrationExtensions; admittedBudget?: BudgetSnapshot; admittedGrant?: CapabilityGrant };
