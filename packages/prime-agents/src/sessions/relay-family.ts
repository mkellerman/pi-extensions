import { randomUUID } from 'node:crypto';
import type { RunArtifact } from '../runtime/subagents.js';
import {
  OutboundPolicy,
  awaitReceipt,
  deposit,
  readRecord,
  unreadCount,
  type SessionRecord,
} from '../messaging/core.js';

export interface FamilySession {
  sessionFile?: string;
  ownerSession?: string;
  relayAddress?: string;
}

/** Parent/direct-child/sibling policy, based only on durable session ancestry. */
export function areFamilyPeers(a: FamilySession, b: FamilySession): boolean {
  if (!a.sessionFile || !b.sessionFile) return false;
  if (a.ownerSession === b.sessionFile || b.ownerSession === a.sessionFile) return true;
  return Boolean(a.ownerSession && b.ownerSession && a.ownerSession === b.ownerSession);
}

/** Resolve a panel row by its durable relay address, never by its display label. */
export function panelRelayTarget(
  parentSessionFile: string | undefined,
  run: Pick<RunArtifact, 'ownerSession' | 'relayAddress'>,
): string | undefined {
  return parentSessionFile && run.ownerSession === parentSessionFile ? run.relayAddress : undefined;
}

export async function sendFamilyMessage(
  root: string,
  from: Pick<SessionRecord, 'addr' | 'name' | 'cwd'>,
  toAddr: string,
  body: string,
  policy: OutboundPolicy,
): Promise<'delivered' | 'queued'> {
  const target = readRecord(root, toAddr);
  if (!target) throw new Error('Relay target is not registered');
  const verdict = policy.check(body, unreadCount(root, toAddr), toAddr);
  if (!verdict.ok) throw new Error(verdict.reason);
  const letter = { id: randomUUID(), from, kind: 'message' as const, body, ts: Date.now() };
  deposit(root, toAddr, letter);
  policy.recordSend(body, toAddr);
  return await awaitReceipt(root, toAddr, letter);
}
