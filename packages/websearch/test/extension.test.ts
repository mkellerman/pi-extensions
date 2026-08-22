import { describe, expect, it } from "vitest";
import extension from "../src/index.ts";
import type { FetchLike, FsReader } from "../src/types.ts";

const model = { provider: "openai-codex", id: "gpt-5.6-sol", baseUrl: "https://chatgpt.com/backend-api" };

function makePi(authenticated = true) {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const ctx = {
		hasUI: true,
		scopedModels: [],
		modelRegistry: {
			getAvailable: () => (authenticated ? [model] : []),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "header.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF9hY2NvdW50X2lkIjoiYWNjdC0xIn19.sig" }),
		},
		ui: { select: async () => "openai-codex/gpt-5.6-sol", notify: (_message: string) => {} },
	};
	return {
		pi: {
			registerTool: (t: any) => tools.set(t.name, t),
			registerCommand: (n: string, o: any) => commands.set(n, o),
			sendUserMessage: (_m: string) => {},
			events: { on: () => () => {}, emit: () => {} },
			on: () => {},
		},
		ctx,
		tools,
		commands,
	};
}

const okFetch: FetchLike = async () => ({
	ok: true,
	status: 200,
	text: async () => JSON.stringify({ output: [{ content: [{ text: "the answer", annotations: [{ url: "https://src" }] }] }] }),
});

const env: FsReader = { env: () => undefined };

describe("web-access extension", () => {
	it("registers web_search, web_fetch, and /websearch", () => {
		const { pi, tools, commands } = makePi();
		extension(pi as never, { fs: env, fetch: okFetch });
		expect(tools.has("web_search")).toBe(true);
		expect(tools.has("web_fetch")).toBe(true);
		expect(commands.has("websearch")).toBe(true);
	});

	it("asks for a model on first use and reuses it", async () => {
		const { pi, ctx, tools } = makePi();
		let selections = 0;
		ctx.ui.select = async () => {
			selections++;
			return "openai-codex/gpt-5.6-sol";
		};
		extension(pi as never, { fs: env, fetch: okFetch });
		const tool = tools.get("web_search");
		const first = await tool.execute("id", { query: "q" }, undefined, undefined, ctx);
		const second = await tool.execute("id", { query: "q" }, undefined, undefined, ctx);
		expect(first.content[0].text).toContain("Sources:");
		expect(second.content[0].text).toContain("the answer");
		expect(selections).toBe(1);
	});

	it("shares one model picker across concurrent first-use calls", async () => {
		const { pi, ctx, tools } = makePi();
		let selections = 0;
		ctx.ui.select = async () => {
			selections++;
			await Promise.resolve();
			return "openai-codex/gpt-5.6-sol";
		};
		extension(pi as never, { fs: env, fetch: okFetch });
		const tool = tools.get("web_search");
		await Promise.all([
			tool.execute("first", { query: "a" }, undefined, undefined, ctx),
			tool.execute("second", { query: "b" }, undefined, undefined, ctx),
		]);
		expect(selections).toBe(1);
	});

	it("opens a fresh forced picker after an automatic picker already in flight", async () => {
		const { pi, ctx, tools, commands } = makePi();
		let selections = 0;
		let releaseFirst!: () => void;
		const firstSelection = new Promise<void>((resolve) => { releaseFirst = resolve; });
		ctx.ui.select = async () => {
			selections++;
			if (selections === 1) await firstSelection;
			return "openai-codex/gpt-5.6-sol";
		};
		extension(pi as never, { fs: env, fetch: okFetch });
		const automatic = tools.get("web_search").execute("first", { query: "a" }, undefined, undefined, ctx);
		await Promise.resolve();
		const forced = commands.get("websearch").handler("", ctx);
		releaseFirst();
		await Promise.all([automatic, forced]);
		expect(selections).toBe(2);
	});

	it("reports when pi has no authenticated OpenAI model", async () => {
		const { pi, ctx, tools } = makePi(false);
		extension(pi as never, { fs: env, fetch: okFetch });
		const result = await tools.get("web_search").execute("id", { query: "q" }, undefined, undefined, ctx);
		expect(result.content[0].text).toMatch(/\/login/);
	});

	it("/websearch always asks for a model", async () => {
		const { pi, ctx, commands } = makePi();
		let notified = "";
		ctx.ui.notify = (message: string) => {
			notified = message;
		};
		extension(pi as never, { fs: env, fetch: okFetch });
		await commands.get("websearch").handler("", ctx);
		expect(notified).toContain("openai-codex/gpt-5.6-sol");
	});
});
