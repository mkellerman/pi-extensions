import { describe, expect, it } from "vitest";
import { locate, readingStrategy } from "../src/locate.ts";
import type { LocateProbes } from "../src/types.ts";

function probes(overrides: Partial<LocateProbes> & { present?: string[]; commands?: Record<string, string> } = {}): LocateProbes {
	const present = new Set(overrides.present ?? []);
	const commands = overrides.commands ?? {};
	return {
		which: overrides.which ?? ((c) => commands[c]),
		exists: overrides.exists ?? ((p) => present.has(p)),
		home: overrides.home ?? (() => "/home/me"),
	};
}

describe("locate", () => {
	it("resolves a vendor CLI from PATH and classifies the binary", () => {
		const found = locate(probes({ commands: { claude: "/opt/homebrew/Caskroom/claude-code/2.1.228/claude" } }), "claude-code");
		expect(found).toContainEqual(
			expect.objectContaining({ vendor: "claude-code", kind: "compiled-binary" }),
		);
	});

	it("classifies a vendor config tree as config-tree", () => {
		const found = locate(probes({ present: ["/home/me/.claude"] }), "claude-code");
		expect(found).toContainEqual(expect.objectContaining({ path: "/home/me/.claude", kind: "config-tree" }));
	});

	it("matches a vendor by alias substring", () => {
		const found = locate(probes({ commands: { claude: "/usr/local/bin/claude" } }), "claude");
		expect(found.some((a) => a.vendor === "claude-code")).toBe(true);
	});

	it("expands ~ against the injected home dir", () => {
		const found = locate(probes({ present: ["/custom/home/.codex"], home: () => "/custom/home" }), "codex");
		expect(found.some((a) => a.path === "/custom/home/.codex")).toBe(true);
	});

	it("returns everything when no vendor is given", () => {
		const found = locate(probes({ commands: { claude: "/bin/claude", codex: "/bin/codex" } }));
		const vendors = new Set(found.map((a) => a.vendor));
		expect(vendors.has("claude-code")).toBe(true);
		expect(vendors.has("codex")).toBe(true);
	});

	it("returns nothing when the vendor is unknown", () => {
		expect(locate(probes(), "not-a-real-agent")).toEqual([]);
	});

	it("gives a distinct reading strategy per artifact kind", () => {
		expect(readingStrategy("source-repo")).toMatch(/directly/i);
		expect(readingStrategy("compiled-binary")).toMatch(/steal_scan/);
		expect(readingStrategy("asar-archive")).toMatch(/extract/i);
	});
});
