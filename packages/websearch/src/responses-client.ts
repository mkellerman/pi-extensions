/**
 * responses-client.ts — Talk to the OpenAI Responses API with the hosted
 * `web_search` tool, and normalize the reply to text + citations.
 *
 * The request/response shapes follow the documented Responses API. The client
 * is transport-injected (FetchLike) so it is unit-testable without network.
 */

import type { Citation, FetchLike, FsReader, ResolvedAuth, WebResult } from "./types.js";

const DEFAULT_TOOL_TYPE = "web_search";

export interface QueryOptions {
	kind: "search" | "fetch";
	/** The search query, or the URL to fetch. */
	input: string;
	signal?: AbortSignal;
}

/** Build the model input string for a search vs. a fetch. */
function buildInput(opts: QueryOptions): Array<{ role: "user"; content: Array<{ type: "input_text"; text: string }> }> {
	const text =
		opts.kind === "fetch"
			? `Fetch the page at this URL and return its main readable content as clean text, followed by the source URL. If it cannot be retrieved, say so plainly.\n\nURL: ${opts.input}`
			: `Search the web for the following and answer concisely with the key facts. Cite the source URLs you used.\n\nQuery: ${opts.input}`;
	return [{ role: "user", content: [{ type: "input_text", text }] }];
}

/** Assemble the Responses API request body. */
export function buildBody(auth: ResolvedAuth, opts: QueryOptions, toolType: string): string {
	return JSON.stringify({
		model: auth.model,
		input: buildInput(opts),
		tools: [{ type: toolType }],
		tool_choice: "auto",
		store: false,
		stream: false,
	});
}

/** Extract text + url citations from a parsed Responses API JSON object. */
export function parseResponse(json: unknown): WebResult {
	const citations: Citation[] = [];
	const seen = new Set<string>();
	const texts: string[] = [];

	const addCitation = (url: unknown, title: unknown) => {
		if (typeof url === "string" && url && !seen.has(url)) {
			seen.add(url);
			citations.push({ url, title: typeof title === "string" ? title : undefined });
		}
	};

	const root = json as { output_text?: unknown; output?: unknown };
	if (Array.isArray(root.output)) {
		for (const item of root.output as Array<Record<string, unknown>>) {
			const content = item?.content;
			if (!Array.isArray(content)) continue;
			for (const block of content as Array<Record<string, unknown>>) {
				if (typeof block.text === "string") texts.push(block.text);
				const annotations = block.annotations;
				if (Array.isArray(annotations)) {
					for (const a of annotations as Array<Record<string, unknown>>) {
						if (a.type === "url_citation" || a.url) addCitation(a.url, a.title);
					}
				}
			}
		}
	}
	// Convenience field some responses include; use it if the walk found nothing.
	if (texts.length === 0 && typeof root.output_text === "string") texts.push(root.output_text);

	return { text: texts.join("\n").trim(), citations };
}

/** Parse an SSE stream body: concatenate data: lines, take the last full response object. */
export function parseSseFallback(body: string): unknown | undefined {
	let last: unknown;
	let completedItem: unknown;
	for (const line of body.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("data:")) continue;
		const payload = trimmed.slice(5).trim();
		if (!payload || payload === "[DONE]") continue;
		try {
			const obj = JSON.parse(payload) as {
				type?: string;
				item?: unknown;
				response?: { output?: unknown[]; output_text?: unknown };
				output?: unknown;
				output_text?: unknown;
			};
			if (obj.type === "response.output_item.done" && obj.item) completedItem = obj.item;
			else if (obj.response && (obj.response.output?.length || obj.response.output_text)) last = obj.response;
			else if (obj.output || obj.output_text) last = obj;
		} catch {
			// skip non-JSON keep-alive lines
		}
	}
	return last ?? (completedItem ? { output: [completedItem] } : undefined);
}

export interface QueryResult {
	ok: boolean;
	result?: WebResult;
	/** HTTP status when the call completed but failed. */
	status?: number;
	error?: string;
}

export async function webQuery(
	fetchImpl: FetchLike,
	fs: FsReader,
	auth: ResolvedAuth,
	opts: QueryOptions,
): Promise<QueryResult> {
	const toolType = fs.env("PI_WEBSEARCH_TOOL_TYPE") ?? DEFAULT_TOOL_TYPE;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Authorization: `Bearer ${auth.bearer}`,
	};
	for (const [name, value] of Object.entries(auth.headers ?? {})) {
		if (value !== null) headers[name] = value;
	}
	if (auth.mode === "chatgpt" && auth.accountId) headers["chatgpt-account-id"] = auth.accountId;

	const controller = new AbortController();
	const forwardAbort = () => controller.abort(opts.signal?.reason);
	if (opts.signal?.aborted) forwardAbort();
	else opts.signal?.addEventListener("abort", forwardAbort, { once: true });
	const timeout = setTimeout(() => controller.abort(new Error("Web request timed out.")), 120_000);

	let res: Awaited<ReturnType<FetchLike>>;
	let raw: string;
	try {
		res = await fetchImpl(auth.endpoint, {
			method: "POST",
			headers,
			body: buildBody(auth, opts, toolType),
			signal: controller.signal,
		});
		raw = await res.text();
	} catch (err) {
		const timedOut = controller.signal.aborted && !opts.signal?.aborted;
		return {
			ok: false,
			error: timedOut
				? `Web request timed out calling ${auth.endpoint}.`
				: `Network error calling ${auth.endpoint}: ${err instanceof Error ? err.message : String(err)}`,
		};
	} finally {
		clearTimeout(timeout);
		opts.signal?.removeEventListener("abort", forwardAbort);
	}
	if (!res.ok) {
		return { ok: false, status: res.status, error: summarizeHttpError(res.status, raw) };
	}

	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		json = parseSseFallback(raw);
		if (json === undefined) return { ok: false, error: "Could not parse the Responses API reply (not JSON or SSE)." };
	}
	return { ok: true, result: parseResponse(json) };
}

function summarizeHttpError(status: number, body: string): string {
	const snippet = body.length > 300 ? `${body.slice(0, 300)}…` : body;
	if (status === 401 || status === 403) {
		return `Pi authentication was rejected (${status}). Run \`/login\` to refresh or reconfigure it. Details: ${snippet}`;
	}
	if (status === 404) {
		return `Endpoint returned 404 — the Responses path may differ for this account. Override with PI_WEBSEARCH_ENDPOINT. Details: ${snippet}`;
	}
	return `Responses API error ${status}: ${snippet}`;
}
