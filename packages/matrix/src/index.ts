import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Analyze the following as a system. Map its important components, dependencies, relationships, feedback loops, and failure modes.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("matrix", {
    description: "Map the system and its relationships",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
