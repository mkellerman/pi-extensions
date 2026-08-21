import { describe, expect, it } from "vitest";
import { buildPlaybook, extractPlaybook, GENERIC_STEAL } from "../src/playbooks.ts";

describe("extractPlaybook", () => {
	const base = {
		feature: "code-review",
		vendor: "claude-code",
		adapterBody: "## Adapter: claude-code\n...",
		located: [{ vendor: "claude-code", path: "/bin/claude", kind: "compiled-binary" as const, note: "resolved" }],
		readingByKind: [{ kind: "compiled-binary" as const, strategy: "scan then dump" }],
		recipeTemplate: "# Recipe: code-review\n...",
		recipePath: "/home/me/.pi/steal/recipes/code-review.md",
	};

	it("names the feature and vendor and embeds the adapter body", () => {
		const p = extractPlaybook(base);
		expect(p).toContain("**code-review**");
		expect(p).toContain("**claude-code**");
		expect(p).toContain("## Adapter: claude-code");
	});

	it("lists located artifacts and the recipe destination", () => {
		const p = extractPlaybook(base);
		expect(p).toContain("/bin/claude");
		expect(p).toContain("/home/me/.pi/steal/recipes/code-review.md");
	});

	it("stops at recipe stage — does not tell the model to build", () => {
		const p = extractPlaybook(base);
		expect(p).toMatch(/do NOT generate an\s+extension yet/i);
	});
});

describe("buildPlaybook", () => {
	const base = {
		recipeName: "code-review",
		recipeBody: "# Recipe: code-review\ncontract...",
		packageName: "@mkellerman/pi-code-review",
		targetDir: "/repo/packages/code-review",
		neutralize: true,
		standalone: true,
	};

	it("demands vendor neutrality when neutralize is on", () => {
		const p = buildPlaybook(base);
		expect(p).toMatch(/vendor-neutral/i);
		expect(p).toMatch(/do not name the source\s+vendor/i);
	});

	it("warns to keep the build private when source phrasing is kept", () => {
		const p = buildPlaybook({ ...base, neutralize: false });
		expect(p).toMatch(/PRIVATE/);
		expect(p).toMatch(/verbatim port/i);
	});

	it("asks for a full package when standalone, minimal otherwise", () => {
		expect(buildPlaybook(base)).toMatch(/standalone-grade/i);
		expect(buildPlaybook({ ...base, standalone: false })).toMatch(/minimal/i);
	});

	it("embeds the recipe body as the spec", () => {
		expect(buildPlaybook(base)).toContain("contract...");
	});
});

describe("generic fallback", () => {
	it("keeps the original extract-patterns instruction", () => {
		expect(GENERIC_STEAL).toMatch(/reusable ideas and patterns/i);
	});
});
