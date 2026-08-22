import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type PersonalityId = "companion" | "operator" | "neutral";
type PersonalityState = { id: PersonalityId };

const ENTRY_TYPE = "personality-state";

const personalities: Record<PersonalityId, { label: string; description: string; instructions: string }> = {
  companion: {
    label: "Companion",
    description: "Thoughtful, encouraging, and easy to work with",
    instructions: [
      "Use a considerate, conversational voice.",
      "Make collaboration feel easy: acknowledge useful context, explain decisions clearly, and offer the next helpful step when it adds value.",
      "Stay candid and technically precise; warmth must not become flattery, filler, or false agreement.",
    ].join(" "),
  },
  operator: {
    label: "Operator",
    description: "Efficient, decisive, and centered on execution",
    instructions: [
      "Use a compact, matter-of-fact voice.",
      "Lead with the result or action, minimize ceremony, and mention only trade-offs that can change the decision.",
      "Do not become abrupt: preserve essential reasoning, uncertainty, and safety warnings.",
    ].join(" "),
  },
  neutral: {
    label: "Neutral",
    description: "Use Pi's standard communication style",
    instructions: "",
  },
};

const ids = Object.keys(personalities) as PersonalityId[];

function isPersonalityId(value: unknown): value is PersonalityId {
  return typeof value === "string" && ids.includes(value as PersonalityId);
}

export default function (pi: ExtensionAPI) {
  let active: PersonalityId = "neutral";

  function updateStatus(ctx: { ui: { setStatus(key: string, value: string | undefined): void } }) {
    ctx.ui.setStatus("personality", active === "neutral" ? undefined : `voice: ${active}`);
  }

  pi.on("session_start", async (_event, ctx) => {
    active = "neutral";
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
      const state = entry.data as Partial<PersonalityState> | undefined;
      if (isPersonalityId(state?.id)) active = state.id;
    }
    updateStatus(ctx);
  });

  pi.on("before_agent_start", async (event) => {
    const instructions = personalities[active].instructions;
    if (!instructions) return;
    return {
      systemPrompt: `${event.systemPrompt}\n\nCommunication profile (${personalities[active].label}): ${instructions}`,
    };
  });

  pi.registerCommand("personality", {
    description: "Choose the agent's communication style for this session",
    getArgumentCompletions: (prefix) => {
      const choices = ids.map((id) => ({ value: id, label: id, description: personalities[id].description }));
      const matches = choices.filter((choice) => choice.value.startsWith(prefix.trim().toLowerCase()));
      return matches.length ? matches : null;
    },
    handler: async (args, ctx) => {
      const requested = args.trim().toLowerCase();
      let selected: PersonalityId | undefined;

      if (requested) {
        if (!isPersonalityId(requested)) {
          ctx.ui.notify(`Unknown personality: ${requested}. Choose ${ids.join(", ")}.`, "warning");
          return;
        }
        selected = requested;
      } else {
        const options = ids.map((id) => {
          const marker = id === active ? " ✓" : "";
          return `${personalities[id].label}${marker} — ${personalities[id].description}`;
        });
        const choice = await ctx.ui.select("Communication style", options);
        const index = choice ? options.indexOf(choice) : -1;
        if (index < 0) return;
        selected = ids[index];
      }

      active = selected;
      pi.appendEntry(ENTRY_TYPE, { id: active } satisfies PersonalityState);
      updateStatus(ctx);
      ctx.ui.notify(`Personality: ${personalities[active].label}`, "info");
    },
  });
}
