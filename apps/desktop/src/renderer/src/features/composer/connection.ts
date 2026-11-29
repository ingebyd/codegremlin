// The one model connection of M2 (llama.app or GREMLIN_LLM_URL): its name and address as the composer
// and the model list show them. The protocol gives only `llmUrl` (and connectionId "local").

/** llama.app listens here by default (daemon/src/models.ts DEFAULT_LLM_URL). */
const LLAMA_APP_PORT = "9931";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** `127.0.0.1:9931` from `http://127.0.0.1:9931/v1`; the URL as given if it does not parse. */
export function connectionAddress(llmUrl: string | null): string {
  if (!llmUrl) return "";
  try {
    const u = new URL(llmUrl);
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return llmUrl;
  }
}

/** «llama.app» for llama.app's default address, else the server's `host:port`. */
export function connectionName(llmUrl: string | null): string {
  if (!llmUrl) return "";
  try {
    const u = new URL(llmUrl);
    if (LOCAL_HOSTS.has(u.hostname) && u.port === LLAMA_APP_PORT) return "llama.app";
  } catch {
    // fall through to the address
  }
  return connectionAddress(llmUrl);
}

/** Whether the connection is llama.app (its own hint text when the server is off). */
export function isLlamaApp(llmUrl: string | null): boolean {
  return connectionName(llmUrl) === "llama.app";
}
