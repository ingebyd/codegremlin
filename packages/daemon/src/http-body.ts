// Reading the answer of a server that may be anyone's (CONN-252): no more than `MAX_PROBE_BYTES` of it is taken.

/** Far above any real model list; a device that sends more is not asked further. */
export const MAX_PROBE_BYTES = 2 * 1024 * 1024;

/** The JSON body of `res`; null when it is not JSON, breaks off or is longer than `maxBytes` (unpacked). */
export async function limitedJson(res: Response, maxBytes = MAX_PROBE_BYTES): Promise<unknown> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch {
    return null;
  }
}

/** `timeoutMs` from now, or earlier when `signal` ends it. */
export const within = (timeoutMs: number, signal?: AbortSignal): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
