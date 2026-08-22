import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  discoverPersonas,
  nearestPiPath,
  parsePartyConfig,
  resolveParties,
  validatePartyConfig,
} from "../src/config.ts";

test("malformed JSON and non-object roots return diagnostics", () => {
  const malformed = parsePartyConfig("{ nope", "bad.json");
  assert.deepEqual(malformed.value, {});
  assert.equal(malformed.diagnostics[0]?.code, "invalid-json");

  const array = validatePartyConfig(["not", "a", "config"]);
  assert.deepEqual(array.value, {});
  assert.equal(array.diagnostics[0]?.code, "invalid-config");
});

test("malformed parties and members are skipped without throwing", () => {
  const result = validatePartyConfig({
    defaultMode: "impossible",
    parties: {
      nullParty: null,
      badMembers: { members: 42 },
      mixed: { members: [null, "", 5, {}, { name: "No role" }, "known"] },
    },
  });

  assert.deepEqual(Object.keys(result.value.parties ?? {}), ["badMembers", "mixed"]);
  assert.deepEqual(result.value.parties?.mixed.members, ["known"]);
  assert.ok(result.diagnostics.some(({ code }) => code === "invalid-party"));
  assert.ok(result.diagnostics.some(({ code }) => code === "invalid-member"));
  assert.ok(result.diagnostics.some(({ code }) => code === "invalid-persona"));
});

test("custom personas are normalized and unresolved references are diagnosed", () => {
  const validated = validatePartyConfig({
    parties: {
      ops: {
        description: "  Operations  ",
        members: [
          "missing",
          { name: " Release Captain ", role: " Ships safely ", voice: " Calm. " },
          { id: " Risk / Lead ", name: "Risk", role: "Finds hazards" },
        ],
      },
    },
  });
  const members = validated.value.parties?.ops.members ?? [];
  assert.deepEqual(members[1], {
    id: "release-captain",
    name: "Release Captain",
    role: "Ships safely",
    voice: "Calm.",
    source: "custom",
  });
  assert.equal(typeof members[2] === "object" && members[2].id, "risk-lead");

  const resolved = resolveParties(validated.value, []);
  assert.deepEqual(resolved.value.ops.members.map(({ id }) => id), ["release-captain", "risk-lead"]);
  assert.equal(resolved.diagnostics[0]?.code, "unresolved-persona");
});

test("nearest .pi discovery walks upward", () => {
  const root = join(tmpdir(), `party-mode-nearest-${process.pid}`);
  const nested = join(root, "a", "b");
  const config = join(root, ".pi", "party-mode.json");
  mkdirSync(nested, { recursive: true });
  mkdirSync(join(root, ".pi"), { recursive: true });
  writeFileSync(config, "{}");
  assert.equal(nearestPiPath(nested, "party-mode.json"), config);
});

test("project personas require trust and nearest .pi/agents wins", () => {
  const root = join(tmpdir(), `party-mode-personas-${process.pid}`);
  const nested = join(root, "workspace", "nested");
  const agents = join(root, ".pi", "agents");
  mkdirSync(nested, { recursive: true });
  mkdirSync(agents, { recursive: true });
  writeFileSync(join(agents, "reviewer.md"), "---\nname: Reviewer\ndescription: Reviews changes\n---\nPrecise and direct.\n");
  writeFileSync(join(agents, "broken.md"), "---\ndescription: Missing name\n---\n");

  const untrusted = discoverPersonas(nested, false);
  assert.ok(!untrusted.value.some(({ id }) => id === "reviewer"));

  const trusted = discoverPersonas(nested, true);
  assert.deepEqual(trusted.value.find(({ id }) => id === "reviewer"), {
    id: "reviewer",
    name: "Reviewer",
    role: "Reviews changes",
    voice: "Precise and direct.",
    source: "project",
  });
  assert.ok(trusted.diagnostics.some(({ code, source }) => code === "invalid-persona" && source?.endsWith("broken.md")));
});
