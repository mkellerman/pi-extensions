import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listRecipes, readRecipe, recipePath, recipeTemplate, saveRecipe, stealDir } from "../src/recipe-store.ts";

const mocked = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => {
	const os = await importOriginal<typeof import("node:os")>();
	return { ...os, homedir: () => mocked.home };
});

beforeEach(() => {
	mocked.home = mkdtempSync(join(tmpdir(), "steal-store-"));
});
afterEach(() => rmSync(mocked.home, { recursive: true, force: true }));

describe("recipe-store", () => {
	it("roots the store under ~/.pi/steal", () => {
		expect(stealDir()).toBe(join(mocked.home, ".pi", "steal"));
	});

	it("slugifies recipe names into paths", () => {
		expect(recipePath("Code Review!")).toBe(join(mocked.home, ".pi", "steal", "recipes", "code-review.md"));
	});

	it("saves and reads a recipe round-trip", () => {
		const path = saveRecipe("my-feature", "# Recipe: my-feature\n\nbody");
		expect(path).toBe(recipePath("my-feature"));
		expect(readRecipe("my-feature")).toContain("body");
	});

	it("lists recipes with their first heading as description", () => {
		saveRecipe("alpha", "# Recipe: alpha feature\n\nx");
		saveRecipe("beta", "no heading here");
		const recipes = listRecipes();
		expect(recipes.map((r) => r.name)).toEqual(["alpha", "beta"]);
		expect(recipes[0].description).toBe("Recipe: alpha feature");
		expect(recipes[1].description).toBeUndefined();
	});

	it("returns undefined for a missing recipe", () => {
		expect(readRecipe("nope")).toBeUndefined();
	});

	it("returns an empty list when the store is empty", () => {
		expect(listRecipes()).toEqual([]);
	});

	it("templates a recipe with the feature and vendor filled in", () => {
		const tpl = recipeTemplate("code-review", "claude-code");
		expect(tpl).toContain("# Recipe: code-review");
		expect(tpl).toContain("vendor: claude-code");
		expect(tpl).toMatch(/Deviation ledger/);
		expect(tpl).toMatch(/Neutralization notes/);
	});
});
