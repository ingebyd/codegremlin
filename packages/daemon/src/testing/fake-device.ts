// A fake of GitHub's OAuth device flow (LINK-107): the device code endpoint and the token endpoint that is polled
// for the grant and takes refresh tokens (rotated). As GitHub does, errors come with HTTP 200 and a JSON `error`.
// Access tokens it issues go into `access` (the set a fake MCP server takes); every request is recorded.

/** What one poll of the token endpoint answers. */
export type PollAnswer = "pending" | "slow_down" | "denied" | "expired" | "approve" | "503";

export interface FakeDevice {
  url: string;
  codeUrl: string;
  tokenUrl: string;
  /** Requests seen: path, form body and when (ms). */
  requests: Array<{ path: string; body: URLSearchParams; at: number }>;
  /** Answers of the next polls, in order; once empty every poll is `pending`. */
  script: PollAnswer[];
  /** `interval` of the device code answer, and the one a `slow_down` names (the last one plus 5). */
  interval: number;
  /** `expires_in` of the device code answer. */
  expiresIn: number;
  userCode: string;
  /** The device code endpoint answers `device_flow_disabled`. */
  disabled: boolean;
  /** `expires_in` of new access tokens (seconds); `null`: none (tokens that do not expire, no refresh token). */
  tokenExpiresIn: number | null;
  /** How a refresh is answered: a new pair, `bad_refresh_token`, a 500, or a 503 with an OAuth error body (passing failures). */
  refreshAnswer: "grant" | "bad" | "500" | "503" | "garbled";
  /** Access tokens the MCP server takes (shared with it). */
  access: Set<string>;
  /** Refresh tokens the token endpoint takes. */
  refresh: Set<string>;
  stop(): Promise<void>;
}

export function startFakeDevice(access: Set<string>): FakeDevice {
  let n = 0;
  const deviceCodes = new Set<string>();
  const state: FakeDevice = {
    url: "",
    codeUrl: "",
    tokenUrl: "",
    requests: [],
    script: [],
    interval: 1,
    expiresIn: 900,
    userCode: "WDJB-MJHT",
    disabled: false,
    tokenExpiresIn: 28800,
    refreshAnswer: "grant",
    access,
    refresh: new Set(),
    stop: async () => {},
  };
  const json = (v: unknown, status = 200) => Response.json(v, { status });
  const grant = () => {
    const at = `ghu_access${++n}`;
    state.access.add(at);
    if (state.tokenExpiresIn === null) return { access_token: at, token_type: "bearer", scope: "repo,read:org" };
    const rt = `ghr_refresh${n}`;
    state.refresh.add(rt);
    return { access_token: at, token_type: "bearer", scope: "repo,read:org", expires_in: state.tokenExpiresIn, refresh_token: rt, refresh_token_expires_in: 15897600 };
  };
  const http = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = new URLSearchParams(await req.text());
      state.requests.push({ path, body, at: Date.now() });
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      if ((req.headers.get("accept") ?? "") !== "application/json") return new Response("access_token=form-encoded", { status: 200 });
      if (path === "/login/device/code") {
        if (state.disabled) return json({ error: "device_flow_disabled", error_description: "Device Flow must be explicitly enabled for this App" });
        if (!body.get("client_id")) return json({ error: "incorrect_client_credentials" });
        const deviceCode = `dc${++n}`;
        deviceCodes.add(deviceCode);
        return json({ device_code: deviceCode, user_code: state.userCode, verification_uri: "https://github.com/login/device", expires_in: state.expiresIn, interval: state.interval });
      }
      if (path === "/login/oauth/access_token") {
        if (body.get("client_secret")) return json({ error: "unexpected_client_secret" });
        const type = body.get("grant_type");
        if (type === "refresh_token") {
          if (state.refreshAnswer === "500") return new Response("oops", { status: 500 });
          if (state.refreshAnswer === "503") return json({ error: "temporarily_unavailable" }, 503);
          if (state.refreshAnswer === "garbled") return new Response('{"access_tok', { status: 200, headers: { "content-type": "application/json" } });
          const rt = body.get("refresh_token") ?? "";
          if (state.refreshAnswer === "bad" || !state.refresh.has(rt)) return json({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." });
          state.refresh.delete(rt);
          return json(grant());
        }
        if (type !== "urn:ietf:params:oauth:grant-type:device_code") return json({ error: "unsupported_grant_type" });
        if (!deviceCodes.has(body.get("device_code") ?? "")) return json({ error: "incorrect_device_code" });
        const next = state.script.shift() ?? "pending";
        if (next === "pending") return json({ error: "authorization_pending" });
        if (next === "503") return json({ error: "server_error" }, 503);
        if (next === "slow_down") {
          state.interval += 5;
          return json({ error: "slow_down", interval: state.interval });
        }
        deviceCodes.delete(body.get("device_code")!);
        if (next === "denied") return json({ error: "access_denied" });
        if (next === "expired") return json({ error: "expired_token" });
        return json(grant());
      }
      return new Response("not found", { status: 404 });
    },
  });
  state.url = `http://127.0.0.1:${http.port}`;
  state.codeUrl = `${state.url}/login/device/code`;
  state.tokenUrl = `${state.url}/login/oauth/access_token`;
  state.stop = async () => {
    await http.stop(true);
  };
  return state;
}
