import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Take the strongest opposing or adversarial position to the following and argue it seriously.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("devil", {
    description: "Argue the strongest opposing position",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
