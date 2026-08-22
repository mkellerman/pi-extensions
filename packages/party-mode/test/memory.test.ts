import assert from "node:assert/strict";
import test from "node:test";
import { createPartyMemory } from "../src/memory.ts";

test("accumulates independently per party and ignores disabled input", () => {
  const memory = createPartyMemory();
  assert.equal(memory.ingest({ partyId: "core", text: "  first answer  ", enabled: true }), true);
  assert.equal(memory.ingest({ partyId: "review", text: "review answer", enabled: true }), true);
  assert.equal(memory.ingest({ partyId: "core", text: "ignored", enabled: false }), false);
  assert.deepEqual(memory.get("core"), ["first answer"]);
  assert.deepEqual(memory.get("review"), ["review answer"]);
});

test("deduplicates finalized text after trimming", () => {
  const memory = createPartyMemory();
  assert.equal(memory.ingest({ partyId: "core", text: "same", enabled: true }), true);
  assert.equal(memory.ingest({ partyId: "core", text: "\n same \t", enabled: true }), false);
  assert.deepEqual(memory.get("core"), ["same"]);
});

test("evicts oldest entries to enforce item and UTF-8 byte limits", () => {
  const byItems = createPartyMemory({ maxItems: 2, maxBytes: 100 });
  for (const text of ["one", "two", "three"]) byItems.ingest({ partyId: "core", text, enabled: true });
  assert.deepEqual(byItems.get("core"), ["two", "three"]);

  const byBytes = createPartyMemory({ maxItems: 10, maxBytes: 5 });
  byBytes.ingest({ partyId: "core", text: "abc", enabled: true });
  byBytes.ingest({ partyId: "core", text: "éé", enabled: true });
  assert.deepEqual(byBytes.get("core"), ["éé"]);

  const truncated = createPartyMemory({ maxBytes: 3 });
  truncated.ingest({ partyId: "core", text: "éé", enabled: true });
  assert.deepEqual(truncated.get("core"), ["é"]);
});

test("snapshot and restore are detached and branch-safe", () => {
  const parent = createPartyMemory();
  parent.ingest({ partyId: "core", text: "shared", enabled: true });
  const persisted = parent.snapshot();
  const branch = createPartyMemory();
  branch.restore(persisted);

  persisted.parties.core.push("mutated snapshot");
  branch.ingest({ partyId: "core", text: "branch only", enabled: true });
  assert.deepEqual(parent.get("core"), ["shared"]);
  assert.deepEqual(branch.get("core"), ["shared", "branch only"]);
});

test("safely replaces state from unknown persisted data", () => {
  const memory = createPartyMemory({ maxItems: 2, maxBytes: 8 });
  memory.ingest({ partyId: "old", text: "old", enabled: true });

  for (const value of [null, 3, "bad", [], {}, { version: 2, parties: { core: ["x"] } }]) {
    assert.doesNotThrow(() => memory.restore(value));
    assert.deepEqual(Object.keys(memory.snapshot().parties), []);
  }

  memory.restore({
    version: 1,
    parties: {
      core: [null, "one", "one", 4, "two", "three"],
      broken: "not-an-array",
    },
  });
  assert.deepEqual(memory.get("core"), ["two", "three"]);
  assert.deepEqual(memory.get("broken"), []);
});

test("returned data cannot mutate accumulator state", () => {
  const memory = createPartyMemory();
  memory.ingest({ partyId: "core", text: "answer", enabled: true });
  const items = memory.get("core") as string[];
  items.push("external");
  const snapshot = memory.snapshot();
  snapshot.parties.core.push("external snapshot");
  assert.deepEqual(memory.get("core"), ["answer"]);
  memory.clear("core");
  assert.deepEqual(memory.get("core"), []);
});
