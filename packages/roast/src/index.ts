import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Critique the following bluntly. Identify concrete weaknesses and how to fix them; do not soften useful feedback.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("roast", {
    description: "Give blunt, constructive criticism",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
