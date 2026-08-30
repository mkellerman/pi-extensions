import { describe, expect, it } from 'vitest';
import { renderSteeringComposer, renderSteeringTimeline } from '../src/render.ts';
import { composeSteeringState, renderSteeringEvent, steeringEventSummary } from '../src/steering-ui.ts';
import { steeringEvent } from '../src/steering.ts';
import { STEERING_EVENT_SCHEMA_VERSION, STEERING_LIMITS } from '../src/types.ts';

describe('steering UI helpers', () => {
  it('composes pure send and narrow state without command or takeover surfaces', () => {
    const send = composeSteeringState({ childId: ' child-1 ', message: 'please continue\u001b[31m' });
    expect(send).toMatchObject({ childId: 'child-1', message: 'please continue', intent: 'send', canSubmit: true });

    const narrow = composeSteeringState({
      requestId: 'n1',
      childId: 'child-1',
      message: 'focus',
      narrow: {
        tools: ['read', 'bash\u001b[31m'],
        mutation: 'shared',
        ownerSession: 'other',
        shell: 'rm -rf /',
        timeoutMs: 12.9,
        maxCostUsd: 0.25,
      },
    });

    expect(narrow.intent).toBe('narrow');
    expect(narrow.canSubmit).toBe(true);
    expect(narrow.narrow).toEqual({ tools: ['read', 'bash'], timeoutMs: 12, maxCostUsd: 0.25 });
    expect(JSON.stringify(narrow)).not.toContain('shared');
    expect(JSON.stringify(narrow)).not.toContain('ownerSession');
    expect(JSON.stringify(narrow)).not.toContain('rm -rf');
  });

  it('renders composer summaries with sanitized previews and disabled state', () => {
    expect(renderSteeringComposer({ childId: 'child-1', message: 'send\u001b]2;title\u0007' }).join('\n')).toContain('send steering · child child-1 · send');
    expect(renderSteeringComposer({ childId: 'child-1', narrow: { tools: ['read'] } }).join('\n')).toContain('narrow steering · child child-1');
    expect(renderSteeringComposer({ message: '' }).join('\n')).toContain('select one active child');
  });

  it('distinguishes refused, delivered, narrowed, requested, and raced-with-completion events', () => {
    const refused = steeringEvent({ requestId: 'r1', childId: 'c1', type: 'refused', reasonCode: 'delegate.handoff.failed', messagePreview: 'bad' });
    const delivered = steeringEvent({ requestId: 'r2', childId: 'c1', type: 'delivered', messagePreview: 'sent' });
    const narrowed = steeringEvent({ requestId: 'r3', childId: 'c1', type: 'narrowed' });
    const requested = steeringEvent({ requestId: 'r4', childId: 'c1', type: 'requested' });
    const raced = { schemaVersion: STEERING_EVENT_SCHEMA_VERSION, eventId: 'e5', requestId: 'r5', childId: 'c1', at: 1, type: 'not-delivered', reasonCode: 'delegate.steering.raced_with_completion' };

    expect(steeringEventSummary(refused).kind).toBe('refuse');
    expect(steeringEventSummary(delivered).kind).toBe('delivered');
    expect(steeringEventSummary(narrowed).kind).toBe('narrow');
    expect(steeringEventSummary(requested).kind).toBe('requested');
    expect(steeringEventSummary(raced).kind).toBe('raced-with-completion');

    const rendered = renderSteeringTimeline([refused, delivered, narrowed, requested, raced]).join('\n');
    expect(rendered).toContain('steering refused');
    expect(rendered).toContain('steering delivered');
    expect(rendered).toContain('narrow steering');
    expect(rendered).toContain('steering requested');
    expect(rendered).toContain('steering raced with completion');
  });

  it('sanitizes child-controlled steering event text and bounds previews', () => {
    const unsafe = steeringEvent({
      requestId: 'req\u001b[31m',
      childId: 'child\u001b]2;x\u0007',
      type: 'delivered',
      messagePreview: `hello\u001b[31m ${'x'.repeat(STEERING_LIMITS.previewChars + 20)}`,
    });

    const rendered = renderSteeringEvent(unsafe);
    expect(rendered).not.toContain('\u001b');
    expect(rendered).not.toContain(']2;');
    expect(rendered).toContain('steering delivered');
    expect(rendered.length).toBeLessThan(800);
  });

  it('renders corrupt steering records safely', () => {
    expect(renderSteeringTimeline(undefined).join('\n')).toContain('no events recorded');
    expect(renderSteeringTimeline({}).join('\n')).toContain('corrupt event stream');
    expect(renderSteeringTimeline([{ schemaVersion: 'delegate.steering-event.v2', messagePreview: '\u001b[31m' }]).join('\n')).toContain('unsupported event');
  });
});
