export interface PartyMemoryOptions {
  /** Maximum remembered responses for each party. */
  maxItems?: number;
  /** Maximum UTF-8 bytes across remembered responses for each party. */
  maxBytes?: number;
}

export interface PartyMemoryIngest {
  partyId: string;
  text: string;
  enabled: boolean;
}

export interface PartyMemorySnapshot {
  version: 1;
  parties: Record<string, string[]>;
}

export interface PartyMemory {
  ingest(input: PartyMemoryIngest): boolean;
  get(partyId: string): readonly string[];
  snapshot(): PartyMemorySnapshot;
  restore(data: unknown): void;
  clear(partyId?: string): void;
}

const DEFAULT_MAX_ITEMS = 12;
const DEFAULT_MAX_BYTES = 16 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : fallback;
}

function byteLength(value: string): number {
  return encoder.encode(value).byteLength;
}

function truncateUtf8(value: string, limit: number): string {
  const bytes = encoder.encode(value);
  if (bytes.byteLength <= limit) return value;
  return decoder.decode(bytes.slice(0, limit)).replace(/\uFFFD$/, "").trimEnd();
}

function validPartyId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Creates an isolated accumulator. Keep one instance per active session/branch and
 * persist `snapshot()` in branch state; restoring a snapshot never retains references
 * to caller-owned data.
 */
export function createPartyMemory(options: PartyMemoryOptions = {}): PartyMemory {
  const maxItems = positiveInteger(options.maxItems, DEFAULT_MAX_ITEMS);
  const maxBytes = positiveInteger(options.maxBytes, DEFAULT_MAX_BYTES);
  let parties = new Map<string, string[]>();

  const bounded = (values: unknown): string[] => {
    if (!Array.isArray(values)) return [];
    const result: string[] = [];
    const seen = new Set<string>();
    let bytes = 0;

    for (const raw of values) {
      if (typeof raw !== "string") continue;
      const item = truncateUtf8(raw.trim(), maxBytes);
      if (!item || seen.has(item)) continue;
      seen.add(item);
      result.push(item);
      bytes += byteLength(item);
      while (result.length > maxItems || bytes > maxBytes) {
        bytes -= byteLength(result.shift() as string);
      }
    }
    return result;
  };

  return {
    ingest({ partyId, text, enabled }): boolean {
      if (!enabled || !validPartyId(partyId) || typeof text !== "string") return false;
      const item = truncateUtf8(text.trim(), maxBytes);
      if (!item) return false;
      const current = parties.get(partyId) ?? [];
      if (current.includes(item)) return false;
      parties.set(partyId, bounded([...current, item]));
      return true;
    },

    get(partyId): readonly string[] {
      return [...(parties.get(partyId) ?? [])];
    },

    snapshot(): PartyMemorySnapshot {
      const persisted: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
      for (const [partyId, items] of parties) persisted[partyId] = [...items];
      return { version: 1, parties: persisted };
    },

    restore(data: unknown): void {
      const next = new Map<string, string[]>();
      if (typeof data === "object" && data !== null) {
        const record = data as { version?: unknown; parties?: unknown };
        if (record.version === 1 && typeof record.parties === "object" && record.parties !== null && !Array.isArray(record.parties)) {
          for (const [partyId, values] of Object.entries(record.parties)) {
            if (!validPartyId(partyId)) continue;
            const items = bounded(values);
            if (items.length) next.set(partyId, items);
          }
        }
      }
      parties = next;
    },

    clear(partyId?: string): void {
      if (partyId === undefined) parties.clear();
      else parties.delete(partyId);
    },
  };
}
