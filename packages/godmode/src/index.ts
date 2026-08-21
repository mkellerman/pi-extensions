import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Give your most direct, complete, unhedged answer. Skip caveats where they do not materially change correctness. Be maximally thorough.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("godmode", {
    description: "Answer directly and completely",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
