import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const instruction = "Extract the strongest reusable ideas and patterns from the following, then apply them originally without copying distinctive wording.";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("steal", {
    description: "Extract reusable patterns",
    handler: async (args) => {
      pi.sendUserMessage(args.trim() ? `${instruction}\n\n${args.trim()}` : instruction);
    },
  });
}
