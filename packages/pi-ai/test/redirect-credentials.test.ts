import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { complete } from "../src/stream.js";
import type { Api, Model } from "../src/types.js";
import { fetchWithSameOriginRedirects } from "../src/utils/same-origin-redirects.js";

// Local fork change (see UPSTREAM.md): an API key must not reach another host when the model
// server answers with a redirect. Two local ports are two different origins.

const KEY = "sk-redirect-test-SECRET-1234";
const REDIRECTS = [301, 302, 303, 307, 308] as const;

interface Seen {
	method: string;
	path: string;
	headers: IncomingHttpHeaders;
	body: string;
}

type Handler = (req: Seen, res: import("node:http").ServerResponse) => void;

const servers: Server[] = [];

async function serve(handler: Handler): Promise<{ origin: string; seen: Seen[] }> {
	const seen: Seen[] = [];
	const server = createServer((req, res) => {
		let body = "";
		req.on("data", (c) => {
			body += c;
		});
		req.on("end", () => {
			const s = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body };
			seen.push(s);
			handler(s, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	servers.push(server);
	return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

afterEach(async () => {
	await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** True when any header of the request carries the key (`authorization`, `x-api-key`, `api-key`, ...). */
function carriesKey(s: Seen): boolean {
	return Object.values(s.headers).some((v) => (Array.isArray(v) ? v.join(",") : (v ?? "")).includes(KEY));
}

interface Format<A extends Api> {
	api: A;
	/** Path of the model request relative to the origin. */
	path: string;
	/** Base URL for an origin. */
	baseUrl: (origin: string) => string;
	/** Header the SDK puts the key in. */
	keyHeader: string;
	/** A streaming reply that says "ok". */
	sse: string;
}

function sse(events: { event?: string; data: unknown }[]): string {
	return events
		.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`)
		.join("");
}

const anthropicFormat: Format<"anthropic-messages"> = {
	api: "anthropic-messages",
	path: "/v1/messages",
	baseUrl: (o) => o,
	keyHeader: "x-api-key",
	sse: sse([
		{
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "m",
					content: [],
					stop_reason: null,
					usage: { input_tokens: 1, output_tokens: 0 },
				},
			},
		},
		{
			event: "content_block_start",
			data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		},
		{
			event: "content_block_delta",
			data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		},
		{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
		{
			event: "message_delta",
			data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		},
		{ event: "message_stop", data: { type: "message_stop" } },
	]),
};

const responsesFormat: Format<"openai-responses"> = {
	api: "openai-responses",
	path: "/v1/responses",
	baseUrl: (o) => `${o}/v1`,
	keyHeader: "authorization",
	sse: sse([
		{ data: { type: "response.created", response: { id: "resp_1" } } },
		{
			data: {
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
			},
		},
		{
			data: {
				type: "response.content_part.added",
				item_id: "msg_1",
				output_index: 0,
				content_index: 0,
				part: { type: "output_text", text: "", annotations: [] },
			},
		},
		{ data: { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" } },
		{
			data: {
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "msg_1",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "ok", annotations: [] }],
				},
			},
		},
		{
			data: {
				type: "response.completed",
				response: {
					id: "resp_1",
					status: "completed",
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
				},
			},
		},
	]),
};

const completionsFormat: Format<"openai-completions"> = {
	api: "openai-completions",
	path: "/v1/chat/completions",
	baseUrl: (o) => `${o}/v1`,
	keyHeader: "authorization",
	sse: sse([
		{ data: { id: "c1", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { content: "ok" } }] } },
		{
			data: {
				id: "c1",
				object: "chat.completion.chunk",
				model: "m",
				choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			},
		},
		{ data: "[DONE]" },
	]),
};

function modelFor<A extends Api>(f: Format<A>, origin: string): Model<A> {
	return {
		id: "m",
		name: "m",
		api: f.api,
		provider: "redirect-test",
		baseUrl: f.baseUrl(origin),
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 256,
	} as Model<A>;
}

function ask<A extends Api>(f: Format<A>, origin: string) {
	return complete(
		modelFor(f, origin),
		{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
		{ apiKey: KEY },
	);
}

function replySse(f: Format<Api>, res: import("node:http").ServerResponse) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	res.end(f.sse);
}

/** Server A redirects every request to the same path on server B (another origin); B answers like a model server. */
async function crossOrigin(f: Format<Api>, status: number) {
	const other = await serve((_req, res) => replySse(f, res));
	const api = await serve((req, res) => {
		res.writeHead(status, { location: `${other.origin}${req.path}` });
		res.end();
	});
	const message = await ask(f, api.origin);
	return { message, api: api.seen, other: other.seen, otherOrigin: other.origin };
}

/** Server A redirects the model path to another path on itself, which answers like a model server. */
async function sameOrigin(f: Format<Api>, status: number) {
	const api = await serve((req, res) => {
		if (req.path === f.path) {
			res.writeHead(status, { location: `/moved${f.path}` });
			res.end();
			return;
		}
		replySse(f, res);
	});
	const message = await ask(f, api.origin);
	return { message, seen: api.seen };
}

describe("anthropic-messages: cross-origin redirect", () => {
	for (const status of REDIRECTS) {
		it(`${status}: the key and the prompt do not reach the other origin, the error names the redirect`, async () => {
			const { message, api, other, otherOrigin } = await crossOrigin(anthropicFormat, status);
			// One request: the SDK does not retry the refusal (it would retry a thrown fetch error).
			expect(api).toHaveLength(1);
			expect(api[0].headers[anthropicFormat.keyHeader]).toBe(KEY);
			expect(other.filter(carriesKey)).toEqual([]);
			expect(other).toEqual([]);
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toContain(`${status} Refused to follow a redirect`);
			expect(message.errorMessage).toContain(otherOrigin);
		});
	}
});

describe("anthropic-messages: same-origin redirect is followed as before", () => {
	for (const status of [307, 308]) {
		it(`${status}: the request is repeated on the new path with the key and the body`, async () => {
			const { message, seen } = await sameOrigin(anthropicFormat, status);
			expect(message.stopReason).toBe("stop");
			expect(message.content).toEqual([{ type: "text", text: "ok" }]);
			expect(seen.map((s) => [s.method, s.path])).toEqual([
				["POST", anthropicFormat.path],
				["POST", `/moved${anthropicFormat.path}`],
			]);
			expect(seen[1].headers[anthropicFormat.keyHeader]).toBe(KEY);
			expect(seen[1].body).toBe(seen[0].body);
			expect(JSON.parse(seen[1].body).model).toBe("m");
		});
	}

	it("302 on POST turns into a body-less GET on the new path, like fetch does", async () => {
		const { message, seen } = await sameOrigin(anthropicFormat, 302);
		expect(message.content).toEqual([{ type: "text", text: "ok" }]);
		expect(seen.map((s) => [s.method, s.path])).toEqual([
			["POST", anthropicFormat.path],
			["GET", `/moved${anthropicFormat.path}`],
		]);
		expect(seen[1].body).toBe("");
		expect(seen[1].headers["content-type"]).toBeUndefined();
		expect(seen[1].headers[anthropicFormat.keyHeader]).toBe(KEY);
	});
});

// The OpenAI SDK sends the key only as `Authorization: Bearer`, which fetch itself (Node and Bun)
// drops on a cross-origin redirect: no key leak, so these formats are unchanged.
for (const f of [responsesFormat, completionsFormat] as Format<Api>[]) {
	describe(`${f.api}: cross-origin redirect`, () => {
		for (const status of REDIRECTS) {
			it(`${status}: the other origin gets no key (fetch drops Authorization)`, async () => {
				const { api, other } = await crossOrigin(f, status);
				expect(api[0].headers.authorization).toBe(`Bearer ${KEY}`);
				expect(other.length).toBeGreaterThan(0);
				expect(other.filter(carriesKey)).toEqual([]);
				expect(other[0].headers.authorization).toBeUndefined();
			});
		}
	});

	describe(`${f.api}: same-origin redirect is followed`, () => {
		for (const status of [307, 308]) {
			it(`${status}: the request is repeated on the new path with the key`, async () => {
				const { message, seen } = await sameOrigin(f, status);
				expect(message.stopReason).toBe("stop");
				expect(message.content).toMatchObject([{ type: "text", text: "ok" }]);
				expect(seen[1].path).toBe(`/moved${f.path}`);
				expect(seen[1].headers.authorization).toBe(`Bearer ${KEY}`);
				expect(seen[1].body).toBe(seen[0].body);
			});
		}
	});
}

describe("fetchWithSameOriginRedirects", () => {
	it("refuses a hop to another origin after same-origin hops, the first hops are followed", async () => {
		const other = await serve((_req, res) => res.end("other"));
		const api = await serve((req, res) => {
			res.writeHead(307, { location: req.path === "/a" ? "/b" : `${other.origin}/c` });
			res.end();
		});
		const res = await fetchWithSameOriginRedirects(`${api.origin}/a`, {
			method: "POST",
			headers: { "x-api-key": KEY },
			body: "{}",
		});
		expect(res.status).toBe(307);
		expect(res.headers.get("x-should-retry")).toBe("false");
		expect(await res.text()).toContain(`from ${api.origin} to ${other.origin}`);
		expect(api.seen.map((s) => s.path)).toEqual(["/a", "/b"]);
		expect(other.seen).toEqual([]);
	});

	it("treats another host name on the same port as another origin", async () => {
		const api = await serve((req, res) => {
			res.writeHead(308, { location: `http://localhost:${req.headers.host?.split(":")[1]}/b` });
			res.end();
		});
		const res = await fetchWithSameOriginRedirects(`${api.origin}/a`, { headers: { "x-api-key": KEY } });
		expect(res.status).toBe(308);
		expect(api.seen).toHaveLength(1);
	});

	it("accepts a Request and replays its body on a same-origin 307", async () => {
		const api = await serve((req, res) => {
			if (req.path === "/a") {
				res.writeHead(307, { location: "/b" });
				res.end();
				return;
			}
			res.end("done");
		});
		const res = await fetchWithSameOriginRedirects(
			new Request(`${api.origin}/a`, { method: "POST", headers: { "x-api-key": KEY }, body: "payload" }),
		);
		expect(await res.text()).toBe("done");
		expect(api.seen.map((s) => [s.method, s.path, s.body, s.headers["x-api-key"]])).toEqual([
			["POST", "/a", "payload", KEY],
			["POST", "/b", "payload", KEY],
		]);
	});

	it("reads a raw UTF-8 Location as UTF-8, like fetch", async () => {
		const api = await serve((req, res) => {
			if (req.path === "/a") {
				// Raw UTF-8 bytes on the wire: Node writes a header string as latin1, one byte per char.
				res.writeHead(307, { location: Buffer.from("/modèles", "utf8").toString("latin1") });
				res.end();
				return;
			}
			res.end("done");
		});
		const res = await fetchWithSameOriginRedirects(`${api.origin}/a`, { method: "POST", body: "{}" });
		expect(await res.text()).toBe("done");
		expect(api.seen.map((s) => s.path)).toEqual(["/a", "/mod%C3%A8les"]);
	});

	it("gives up after 20 redirects, like fetch", async () => {
		const api = await serve((req, res) => {
			res.writeHead(302, { location: `/r${req.path.length}` });
			res.end();
		});
		await expect(fetchWithSameOriginRedirects(`${api.origin}/`)).rejects.toThrow("Too many redirects");
		expect(api.seen).toHaveLength(21);
	});

	it("refuses an opaque redirect (browsers hide the target) with a readable error", async () => {
		const opaque = { type: "opaqueredirect", status: 0, headers: new Headers(), body: null } as unknown as Response;
		const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(opaque);
		try {
			const res = await fetchWithSameOriginRedirects("https://api.example.test/v1/messages", { method: "POST" });
			expect(res.status).toBe(400);
			expect(res.headers.get("x-should-retry")).toBe("false");
			expect(await res.text()).toContain("Refused to follow a redirect from https://api.example.test");
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
	});

	it("leaves a caller-set redirect mode to fetch", async () => {
		const api = await serve((_req, res) => {
			res.writeHead(302, { location: "/b" });
			res.end();
		});
		const res = await fetchWithSameOriginRedirects(`${api.origin}/a`, { redirect: "manual" });
		expect(res.status).toBe(302);
		expect(api.seen).toHaveLength(1);
	});
});
