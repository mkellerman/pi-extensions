import { describe, expect, it } from "vitest";
import { buildBody, parseResponse, parseSseFallback, webQuery } from "../src/responses-client.ts";
import type { FetchLike, FsReader, ResolvedAuth } from "../src/types.ts";

const AUTH: ResolvedAuth = {
	mode: "api-key",
	bearer: "sk-test",
	endpoint: "https://api.openai.com/v1/responses",
	model: "gpt-5.6-sol",
};

const CHATGPT_AUTH: ResolvedAuth = {
	mode: "chatgpt",
	bearer: "jwt",
	accountId: "acct-1",
	endpoint: "https://chatgpt.com/backend-api/codex/responses",
	model: "gpt-5.6-sol",
};

const fs: FsReader = { env: () => undefined };

/** A fetch stub capturing the request and returning a canned response. */
function stubFetch(response: { ok?: boolean; status?: number; body: string }): FetchLike & { calls: Array<{ url: string; init: any }> } {
	const calls: Array<{ url: string; init: any }> = [];
	const fn = (async (url: string, init: any) => {
		calls.push({ url, init });
		return { ok: response.ok ?? true, status: response.status ?? 200, text: async () => response.body };
	}) as FetchLike & { calls: Array<{ url: string; init: any }> };
	fn.calls = calls;
	return fn;
}

describe("buildBody", () => {
	it("requests the web_search tool with the model and non-streaming", () => {
		const body = JSON.parse(buildBody(AUTH, { kind: "search", input: "who won" }, "web_search"));
		expect(body.model).toBe("gpt-5.6-sol");
		expect(body.tools).toEqual([{ type: "web_search" }]);
		expect(body.store).toBe(false);
		expect(body.stream).toBe(false);
		expect(body.input).toEqual([
			{ role: "user", content: [{ type: "input_text", text: expect.stringContaining("who won") }] },
		]);
	});

	it("frames a fetch differently from a search", () => {
		const fetchBody = JSON.parse(buildBody(AUTH, { kind: "fetch", input: "https://x.com" }, "web_search"));
		expect(fetchBody.input[0].content[0].text).toMatch(/Fetch the page/i);
		expect(fetchBody.input[0].content[0].text).toContain("https://x.com");
	});
});

describe("parseResponse", () => {
	it("extracts output_text and url citations from the output array", () => {
		const json = {
			output: [
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "The sky is blue.",
							annotations: [{ type: "url_citation", url: "https://sky.example", title: "Sky" }],
						},
					],
				},
			],
		};
		const r = parseResponse(json);
		expect(r.text).toBe("The sky is blue.");
		expect(r.citations).toEqual([{ url: "https://sky.example", title: "Sky" }]);
	});

	it("dedupes repeated citation URLs", () => {
		const json = {
			output: [
				{ content: [{ text: "a", annotations: [{ url: "https://x" }, { url: "https://x" }] }] },
			],
		};
		expect(parseResponse(json).citations).toHaveLength(1);
	});

	it("falls back to the top-level output_text convenience field", () => {
		expect(parseResponse({ output_text: "hi" }).text).toBe("hi");
	});
});

describe("parseSseFallback", () => {
	it("unwraps the final response object from an SSE stream", () => {
		const sse = [
			'data: {"type":"response.created"}',
			'data: {"response":{"output_text":"streamed answer"}}',
			"data: [DONE]",
		].join("\n");
		const obj = parseSseFallback(sse) as { output_text?: string };
		expect(obj?.output_text).toBe("streamed answer");
	});

	it("keeps the completed output item when the final response omits output", () => {
		const sse = [
			'data: {"type":"response.output_item.done","item":{"content":[{"text":"answer","annotations":[{"url":"https://example.com"}]}]}}',
			'data: {"type":"response.completed","response":{"output":[]}}',
		].join("\n");
		expect(parseResponse(parseSseFallback(sse)).text).toBe("answer");
	});
});

describe("webQuery", () => {
	it("sends auth + account headers and returns a parsed result", async () => {
		const fetchImpl = stubFetch({
			body: JSON.stringify({ output: [{ content: [{ text: "answer", annotations: [{ url: "https://s" }] }] }] }),
		});
		const out = await webQuery(fetchImpl, fs, CHATGPT_AUTH, { kind: "search", input: "q" });
		expect(out.ok).toBe(true);
		expect(out.result?.text).toBe("answer");
		expect(fetchImpl.calls[0].init.headers.Authorization).toBe("Bearer jwt");
		expect(fetchImpl.calls[0].init.headers["chatgpt-account-id"]).toBe("acct-1");
	});

	it("does not send an account header in api-key mode", async () => {
		const fetchImpl = stubFetch({ body: JSON.stringify({ output_text: "x" }) });
		await webQuery(fetchImpl, fs, AUTH, { kind: "search", input: "q" });
		expect(fetchImpl.calls[0].init.headers["chatgpt-account-id"]).toBeUndefined();
	});

	it("parses an SSE body when the reply is not plain JSON", async () => {
		const fetchImpl = stubFetch({ body: 'data: {"response":{"output_text":"streamed"}}\ndata: [DONE]' });
		const out = await webQuery(fetchImpl, fs, AUTH, { kind: "search", input: "q" });
		expect(out.result?.text).toBe("streamed");
	});

	it("gives a login hint on 401 in chatgpt mode", async () => {
		const fetchImpl = stubFetch({ ok: false, status: 401, body: "unauthorized" });
		const out = await webQuery(fetchImpl, fs, CHATGPT_AUTH, { kind: "search", input: "q" });
		expect(out.ok).toBe(false);
		expect(out.error).toMatch(/\/login/);
	});
	it("returns a network error when reading the response body fails", async () => {
		const fetchImpl: FetchLike = async () => ({
			ok: true,
			status: 200,
			text: async () => {
				throw new Error("connection reset");
			},
		});
		const out = await webQuery(fetchImpl, fs, AUTH, { kind: "fetch", input: "https://example.com" });
		expect(out.ok).toBe(false);
		expect(out.error).toMatch(/connection reset/);
	});

	it("suggests the endpoint override on 404", async () => {
		const fetchImpl = stubFetch({ ok: false, status: 404, body: "nope" });
		const out = await webQuery(fetchImpl, fs, AUTH, { kind: "search", input: "q" });
		expect(out.error).toMatch(/PI_WEBSEARCH_ENDPOINT/);
	});
});
