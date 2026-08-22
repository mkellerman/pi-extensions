import { describe, expect, it } from 'vitest';
import { areFamilyPeers, panelRelayTarget } from './relay-family.js';

describe('relay family policy', () => {
  it('allows parent/child and siblings through durable ancestry', () => {
    const parent = { sessionFile: '/sessions/p.jsonl' };
    const a = { sessionFile: '/sessions/a.jsonl', ownerSession: parent.sessionFile };
    const b = { sessionFile: '/sessions/b.jsonl', ownerSession: parent.sessionFile };
    expect(areFamilyPeers(parent, a)).toBe(true);
    expect(areFamilyPeers(a, parent)).toBe(true);
    expect(areFamilyPeers(a, b)).toBe(true);
  });

  it('rejects unrelated and identity-less sessions', () => {
    expect(areFamilyPeers({ sessionFile: '/a' }, { sessionFile: '/b' })).toBe(false);
    expect(areFamilyPeers({ ownerSession: '/p' }, { sessionFile: '/p' })).toBe(false);
  });

  it('routes panel rows only by direct-child durable address', () => {
    const run = { ownerSession: '/parent', relayAddress: '0123456789ab' };
    expect(panelRelayTarget('/parent', run)).toBe('0123456789ab');
    expect(panelRelayTarget('/other', run)).toBeUndefined();
    expect(panelRelayTarget('/parent', { ownerSession: '/parent' })).toBeUndefined();
  });
});
