import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("permissions", {
    description: "Enable or disable tools available to the agent",
    handler: async (args, ctx) => {
      const tools = pi.getAllTools().map(({ name }) => name);
      const requested = args.trim();
      const tool = requested || await ctx.ui.select("Toggle tool access", tools);
      if (!tool) return;
      if (!tools.includes(tool)) {
        ctx.ui.notify(`Unknown tool: ${tool}`, "error");
        return;
      }

      const active = pi.getActiveTools();
      const enabled = !active.includes(tool);
      pi.setActiveTools(enabled ? [...active, tool] : active.filter((name) => name !== tool));
      ctx.ui.notify(`${tool}: ${enabled ? "enabled" : "disabled"}`, "info");
    },
  });
}
