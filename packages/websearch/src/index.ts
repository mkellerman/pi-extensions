/**
 * @mkellerman/pi-websearch — web search & fetch for pi, using credentials
 * already configured in pi.
 *
 * Registers `web_search` and `web_fetch`, asks the user to choose an authenticated
 * OpenAI model on first use, and resolves fresh credentials through pi for every
 * request. Credentials are never logged or persisted by this extension.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { webQuery } from "./responses-client.js";
import { type FetchLike, type FsReader, type ResolvedAuth, type WebResult } from "./types.js";

const systemFs: FsReader = { env: (name) => process.env[name] };

const systemFetch: FetchLike = (url, init) =>
	fetch(url, init) as unknown as ReturnType<FetchLike>;

function render(result: WebResult): string {
	if (!result.text && result.citations.length === 0) return "(no results)";
	const parts = [result.text];
	if (result.citations.length > 0) {
		parts.push("", "Sources:", ...result.citations.map((c) => `- ${c.title ? `${c.title} — ` : ""}${c.url}`));
	}
	return parts.join("\n").trim();
}

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}
type WebModel = ReturnType<ExtensionContext["modelRegistry"]["getAvailable"]>[number];

function accountId(token: string): string | undefined {
	try {
		const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as {
			"https://api.openai.com/auth"?: { chatgpt_account_id?: string };
		};
		return payload["https://api.openai.com/auth"]?.chatgpt_account_id;
	} catch {
		return undefined;
	}
}

function endpoint(provider: string, baseUrl: string | undefined, fs: FsReader): string {
	const override = fs.env("PI_WEBSEARCH_ENDPOINT");
	if (override) return override;
	const base = (fs.env("PI_WEBSEARCH_BASE_URL") ?? baseUrl ?? (provider === "openai-codex" ? "https://chatgpt.com/backend-api" : "https://api.openai.com/v1")).replace(/\/$/, "");
	return `${base}${provider === "openai-codex" ? "/codex/responses" : "/responses"}`;
}

function availableModels(ctx: ExtensionContext): WebModel[] {
	const available = ctx.modelRegistry.getAvailable().filter((model) => model.provider === "openai" || model.provider === "openai-codex");
	if (ctx.scopedModels.length === 0) return available;
	const scoped = new Set(ctx.scopedModels.map(({ model }) => `${model.provider}/${model.id}`));
	return available.filter((model) => scoped.has(`${model.provider}/${model.id}`));
}

async function chooseModel(ctx: ExtensionContext): Promise<WebModel | string> {
	const models = availableModels(ctx);
	if (models.length === 0) return "No authenticated OpenAI models are configured in pi. Run `/login` first.";
	if (!ctx.hasUI) return "Web search needs a model. Run `/websearch` in interactive mode first.";
	const labels = models.map((model) => `${model.provider}/${model.id}`);
	const choice = await ctx.ui.select("Web search model", labels);
	if (!choice) return "Web search model selection was cancelled.";
	return models[labels.indexOf(choice)] ?? "Selected web search model is no longer available.";
}

async function resolvePiAuth(ctx: ExtensionContext, model: WebModel, fs: FsReader): Promise<ResolvedAuth | string> {
	const resolved = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	if (!resolved.ok) return resolved.error;
	const bearer = resolved.apiKey ?? resolved.headers?.Authorization?.replace(/^Bearer\s+/i, "");
	if (!bearer) return `Pi has no usable credentials for ${model.provider}/${model.id}. Run \`/login\` first.`;
	return {
		mode: model.provider === "openai-codex" ? "chatgpt" : "api-key",
		bearer,
		accountId: model.provider === "openai-codex" ? accountId(bearer) : undefined,
		headers: resolved.headers,
		endpoint: endpoint(model.provider, resolved.baseUrl ?? model.baseUrl, fs),
		model: model.id,
	};
}

export default function (pi: ExtensionAPI, deps?: { fs?: FsReader; fetch?: FetchLike }) {
	const fs = deps?.fs ?? systemFs;
	const fetchImpl = deps?.fetch ?? systemFetch;
	let selectedModel: WebModel | undefined;
	let modelSelection: Promise<WebModel | string> | undefined;

	async function ensureModel(ctx: ExtensionContext, force = false): Promise<WebModel | string> {
		if (selectedModel && !force) return selectedModel;
		if (modelSelection) {
			if (!force) return modelSelection;
			try {
				await modelSelection;
			} catch {
				// A forced selection should still open after a failed automatic picker.
			}
			return ensureModel(ctx, true);
		}
		modelSelection = chooseModel(ctx).then((choice) => {
			if (typeof choice !== "string") selectedModel = choice;
			return choice;
		});
		try {
			return await modelSelection;
		} finally {
			modelSelection = undefined;
		}
	}

	async function run(ctx: ExtensionContext, kind: "search" | "fetch", input: string, signal?: AbortSignal) {
		const model = await ensureModel(ctx);
		if (typeof model === "string") return textResult(model);
		const auth = await resolvePiAuth(ctx, model, fs);
		if (typeof auth === "string") return textResult(auth);
		const outcome = await webQuery(fetchImpl, fs, auth, { kind, input, signal });
		if (!outcome.ok || !outcome.result) return textResult(outcome.error ?? "Unknown error.");
		return textResult(render(outcome.result));
	}

	pi.registerTool({
		name: "web_search",
		label: "Web search",
		description:
			"Search the web for current information and return a concise answer with source URLs. Use for anything beyond the training cutoff, live data, or facts you should verify. Authenticated with pi's configured OpenAI credentials.",
		promptSnippet: "Search the web for current information (via pi's OpenAI authentication)",
		parameters: Type.Object({
			query: Type.String({ description: "The search query — plain natural-language terms." }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			return run(ctx, "search", params.query, signal ?? undefined);
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web fetch",
		description:
			"Fetch the readable content of a specific URL and return it as clean text with the source. Use when you already have a URL to read. Authenticated with pi's configured OpenAI credentials.",
		promptSnippet: "Fetch and read a specific URL (via pi's OpenAI authentication)",
		parameters: Type.Object({
			url: Type.String({ description: "The absolute URL to fetch (http/https)." }),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			return run(ctx, "fetch", params.url, signal ?? undefined);
		},
	});

	pi.registerCommand("websearch", {
		description: "Choose the model used for web access, then optionally run a search (/websearch <query>)",
		handler: async (args, ctx) => {
			const model = await ensureModel(ctx, true);
			if (typeof model === "string") {
				ctx.ui.notify(model, "warning");
				return;
			}
			const auth = await resolvePiAuth(ctx, model, fs);
			if (typeof auth === "string") {
				ctx.ui.notify(auth, "warning");
				return;
			}
			ctx.ui.notify(`Web access will use ${model.provider}/${model.id} via pi authentication.`, "info");
			const query = args.trim();
			if (query) pi.sendUserMessage(`Use the web_search tool to answer: ${query}`);
		},
	});
}
