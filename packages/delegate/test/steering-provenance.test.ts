import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evidenceWithFinalSteeringRevision, normalizeEvidence } from '../src/evidence.ts';
import { buildDelegateStateSnapshot } from '../src/footer.ts';
import { currentSteeringRevision, RunRegistry, STEERING_PROVENANCE_LIMITS, type SteeringProvenanceRunSnapshot } from '../src/lifecycle.ts';
import { STEERING_EVENT_SCHEMA_VERSION, STEERING_LIMITS, type ChildSnapshot } from '../src/types.ts';
import { grantCapabilities } from '../src/capabilities.ts';

const child = (id = 'child-1'): ChildSnapshot => ({
  childId: id,
  taskId: `task-${id}`,
  label: id,
  status: 'running',
  grant: grantCapabilities(undefined),
});

describe('steering provenance persistence', () => {
  it('persists bounded sanitized steering events with a monotonic run revision', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-steering-provenance-'));
    const registry = new RunRegistry(dir);
    const run = registry.create('steer', 'foreground', [child()]);
    const fullSensitiveText = `FULL_STEERING_SECRET ${'x'.repeat(STEERING_LIMITS.previewChars + 100)}\u001b[31m`;

    for (let i = 0; i < STEERING_PROVENANCE_LIMITS.events + 7; i++) {
      registry.appendSteeringEvent(run, {
        requestId: `request-${i}`,
        childId: 'child-1',
        at: run.createdAt + i,
        type: i % 2 === 0 ? 'delivered' : 'narrowed',
        messagePreview: i === 0 ? fullSensitiveText : `preview-${i}\u001b[31m`,
      });
    }

    const persisted = JSON.parse(readFileSync(join(dir, `${run.runId}.json`), 'utf8')) as SteeringProvenanceRunSnapshot;
    expect(persisted.steeringRevision).toBe(STEERING_PROVENANCE_LIMITS.events + 7);
    expect(persisted.steeringEvents).toHaveLength(STEERING_PROVENANCE_LIMITS.events);
    expect(persisted.steeringEvents?.[0]?.revision).toBe(8);
    expect(persisted.steeringEvents?.at(-1)).toMatchObject({
      schemaVersion: STEERING_EVENT_SCHEMA_VERSION,
      revision: STEERING_PROVENANCE_LIMITS.events + 7,
      requestId: `request-${STEERING_PROVENANCE_LIMITS.events + 6}`,
      messagePreview: `preview-${STEERING_PROVENANCE_LIMITS.events + 6}`,
    });
    expect(JSON.stringify(persisted.steeringEvents)).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);

    const reloaded = new RunRegistry(dir).resolve(run.runId);
    expect(currentSteeringRevision(reloaded)).toBe(STEERING_PROVENANCE_LIMITS.events + 7);
  });

  it('normalizes old snapshots without steering provenance and ignores corrupt future payloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'delegate-steering-legacy-'));
    const registry = new RunRegistry(dir);
    const run = registry.create('legacy', 'foreground', [child()]);
    const legacy = run as SteeringProvenanceRunSnapshot;
    legacy.steeringRevision = -1;
    legacy.steeringEvents = [{ schemaVersion: STEERING_EVENT_SCHEMA_VERSION, eventId: 'bad', requestId: 'bad', childId: 'child-1', at: 1, type: 'delivered', messagePreview: 'bad', revision: -4 }];
    registry.touch(run);

    const reloaded = new RunRegistry(dir).resolve(run.runId) as SteeringProvenanceRunSnapshot;
    expect(reloaded.steeringRevision).toBeUndefined();
    expect(reloaded.steeringEvents).toBeUndefined();
    expect(currentSteeringRevision(reloaded)).toBe(0);
  });

  it('lets evidence identify a final steering revision while remaining evidence v1-shaped', () => {
    const packet = normalizeEvidence({
      schemaVersion: 'delegate.evidence.v1',
      status: 'complete',
      summary: 'done',
      claims: [],
      artifacts: [],
      commands: [],
      unresolved: [],
      finalSteeringRevision: 3,
      futureEvidenceField: { ignoredByV1Readers: true },
    });

    expect(packet.schemaVersion).toBe('delegate.evidence.v1');
    expect(packet.finalSteeringRevision).toBe(3);
    const v1ReaderView = normalizeEvidence(packet);
    expect(v1ReaderView).toMatchObject({ schemaVersion: 'delegate.evidence.v1', status: 'complete', summary: 'done' });
    expect(v1ReaderView.finalSteeringRevision).toBe(3);
    expect(evidenceWithFinalSteeringRevision(v1ReaderView, Number.NaN)).not.toHaveProperty('finalSteeringRevision', Number.NaN);
  });

  it('keeps full steering text out of prompt-free footer state', () => {
    const registry = new RunRegistry();
    const run = registry.create('steer footer', 'foreground', [child()], '/owner');
    registry.appendSteeringEvent(run, {
      requestId: 'footer-secret',
      childId: 'child-1',
      type: 'delivered',
      messagePreview: 'STEERING_PREVIEW_ONLY',
    });
    (run as unknown as { prompt?: string; fullSteeringText?: string }).prompt = 'PROMPT_SECRET';
    (run as unknown as { fullSteeringText?: string }).fullSteeringText = 'FULL_STEERING_SECRET';

    const serialized = JSON.stringify(buildDelegateStateSnapshot('/owner', [run]));
    expect(serialized).not.toContain('FULL_STEERING_SECRET');
    expect(serialized).not.toContain('STEERING_PREVIEW_ONLY');
    expect(serialized).not.toContain('PROMPT_SECRET');
  });
});
