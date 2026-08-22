import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizePersona, type Party } from "../src/config.ts";
import { speakerColorMap, transformSpeakerLines } from "../src/index.ts";

const parties: Record<string, Party> = {
  core: {
    id: "core",
    description: "test room",
    members: [
      { id: "builder", name: "Builder", role: "builds" },
      { id: "skeptic", name: "Skeptic", role: "doubts", color: "bright-red" },
    ],
  },
};

test("assigns palette defaults by roster position and honors explicit colors", () => {
  const colors = speakerColorMap(parties);
  assert.equal(colors.get("builder"), "36");
  assert.equal(colors.get("skeptic"), "91");
});

test("colors known speaker labels and strips icons", () => {
  const colors = speakerColorMap(parties);
  const input = [
    "**🔨 Builder:** let's build",
    "plain text **Note:** untouched",
    "- **Skeptic**: doubts",
    "**Builder — Lead Engineer**",
    "**Skeptic (resident doubter):** hmm",
  ].join("\n");
  assert.deepEqual(transformSpeakerLines(input, colors).split("\n"), [
    "**\x1b[36mBuilder\x1b[39m:** let's build",
    "plain text **Note:** untouched",
    "- **\x1b[91mSkeptic\x1b[39m**: doubts",
    "**\x1b[36mBuilder\x1b[39m — Lead Engineer**",
    "**\x1b[91mSkeptic\x1b[39m (resident doubter):** hmm",
  ]);
});

test("leaves markdown untouched when no speakers are known", () => {
  const input = "**Builder:** hi";
  assert.equal(transformSpeakerLines(input, new Map()), input);
});

test("accepts known color names and rejects others with a diagnostic", () => {
  const ok = normalizePersona({ name: "Ada", role: "engineer", color: "Cyan" });
  assert.equal(ok.value?.color, "cyan");
  assert.equal(ok.diagnostics.length, 0);

  const bad = normalizePersona({ name: "Ada", role: "engineer", color: "chartreuse" });
  assert.equal(bad.value?.color, undefined);
  assert.ok(bad.diagnostics.some((item) => item.path.endsWith(".color")));
});
