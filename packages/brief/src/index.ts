import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Answer in the fewest words possible without losing correctness. No preamble.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("brief", {
    description: "Answer in the fewest correct words",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
