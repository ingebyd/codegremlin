// Local fork change (see UPSTREAM.md), not in upstream pi-mono.
//
// fetch follows redirects by itself and, on a redirect to another origin, drops only `Authorization`
// (Fetch spec; Node and Bun do the same). The Anthropic SDK sends the key as `x-api-key`, which fetch
// then resends to whatever host the `Location` names, together with the prompt (307/308). This fetch
// follows a redirect only within the origin of the request and refuses one to another origin.

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Same limit as fetch. */
const MAX_REDIRECTS = 20;
/** Headers fetch drops when a redirect turns the request into a body-less GET. */
const BODY_HEADERS = ["content-type", "content-length", "content-encoding", "content-language", "content-location"];

/**
 * Headers come as byte strings (one char per byte). Servers that put raw UTF-8 in `Location` are
 * read as UTF-8, as fetch (undici) does before following, so `/modèles` stays `/mod%C3%A8les`.
 */
function utf8Location(location: string): string {
	if (!/[\x80-\xff]/.test(location) || /[^\x00-\xff]/.test(location)) return location;
	const bytes = Uint8Array.from(location, (c) => c.charCodeAt(0));
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return location;
	}
}

export const CROSS_ORIGIN_REDIRECT_REFUSED = "Refused to follow a redirect";

/**
 * The answer to a refused redirect: the redirect status (400 for an opaque one) with a plain-text body. The SDKs
 * turn it into an API error `"<status> Refused to follow a redirect ..."` and do not retry it
 * (`x-should-retry: false`; a thrown error would be retried and reported as "Connection error.").
 */
function refusal(status: number, from: URL, to: URL | undefined): Response {
	const target = to
		? `from ${from.origin} to ${to.origin}: the request carries the API key, which is not sent to another host`
		: `from ${from.origin}: this runtime (a browser) hides where the redirect goes, so it cannot be checked`;
	return new Response(
		`${CROSS_ORIGIN_REDIRECT_REFUSED} ${target}. Set the base URL to the address the server redirects to.`,
		{ status, headers: { "content-type": "text/plain; charset=utf-8", "x-should-retry": "false" } },
	);
}

/**
 * fetch for model SDK clients (`fetch` client option): redirects within the origin of the request are
 * followed as fetch follows them (method and body rules of the Fetch spec, up to 20 hops, headers
 * kept); a redirect to another origin (scheme, host or port) is not followed and answers with
 * {@link refusal}, so neither the key nor the request body leaves the configured origin. A caller that
 * sets `redirect` itself gets plain fetch.
 */
export async function fetchWithSameOriginRedirects(input: string | URL | Request, init?: RequestInit): Promise<Response> {
	if (init?.redirect !== undefined && init.redirect !== "follow") return fetch(input, init);

	let url: URL;
	let opts: RequestInit;
	if (input instanceof Request) {
		const request = new Request(input, init);
		if (request.redirect !== "follow") return fetch(request);
		const method = request.method.toUpperCase();
		url = new URL(request.url);
		opts = {
			method,
			headers: request.headers,
			body: method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer(),
			signal: request.signal,
		};
	} else {
		url = new URL(input);
		opts = { ...init };
	}
	let method = (opts.method ?? "GET").toUpperCase();
	let headers = new Headers(opts.headers);
	let body = opts.body;

	for (let hops = 0; ; hops++) {
		const response = await fetch(url, { ...opts, method, headers, body, redirect: "manual" });
		// Browsers answer `redirect: "manual"` with an opaque response (status 0, no Location), even
		// within the origin: refuse it with a readable error. The real status is unknown; 400 is one the
		// SDKs report as is and do not retry.
		if (response.type === "opaqueredirect") return refusal(400, url, undefined);
		const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
		if (location === null) return response;
		// The body of a redirect is not needed; a body that already failed must not change the decision.
		await response.body?.cancel().catch(() => {});

		const next = new URL(utf8Location(location), url);
		if (next.origin !== url.origin) return refusal(response.status, url, next);
		if (hops >= MAX_REDIRECTS) throw new TypeError(`Too many redirects (more than ${MAX_REDIRECTS})`);

		if (
			((response.status === 301 || response.status === 302) && method === "POST") ||
			(response.status === 303 && method !== "GET" && method !== "HEAD")
		) {
			method = "GET";
			body = undefined;
			headers = new Headers(headers);
			for (const name of BODY_HEADERS) headers.delete(name);
		} else if (body instanceof ReadableStream) {
			// fetch cannot replay a stream body either.
			throw new TypeError("Cannot follow a redirect of a request with a stream body");
		}
		url = next;
	}
}
