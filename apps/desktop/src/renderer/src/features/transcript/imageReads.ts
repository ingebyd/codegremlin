// Pictures of the open session's user messages read from the daemon (`image.read`, POLISH-176): for the transcript's
// thumbnails and for «Повторить ход», through one cache and one limit of reads at a time.
import type { DaemonClient, SessionImage } from "@code-gremlin/client";

/**
 * `data:` URLs of pictures read with `image.read`, by name, for one session: opening another drops them. At most
 * `MAX_CACHED` kept (the oldest go first); a failed read is not kept, so it is tried again the next time it is drawn.
 */
const fetched = new Map<string, Promise<string>>();
let fetchedSession: string | null = null;
const MAX_CACHED = 32;

/** At most `MAX_READS` reads at a time: a long transcript does not ask for all its pictures at once. */
const MAX_READS = 2;
let reading = 0;
const waitingReads: (() => void)[] = [];

function limited<T>(run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const go = () => {
      reading++;
      run()
        .then(resolve, reject)
        .finally(() => {
          reading--;
          waitingReads.shift()?.();
        });
    };
    if (reading < MAX_READS) go();
    else waitingReads.push(go);
  });
}

/** The picture's `data:` URL; "" when it cannot be read. */
export function readCached(client: DaemonClient, sessionId: string, name: string): Promise<string> {
  if (fetchedSession !== sessionId) {
    fetched.clear();
    fetchedSession = sessionId;
  }
  const hit = fetched.get(name);
  if (hit) return hit;
  const p = limited(() => client.readImage(sessionId, name)).then(
    (r) => `data:${r.mimeType};base64,${r.data}`,
    () => {
      if (fetched.get(name) === p) fetched.delete(name);
      return "";
    },
  );
  fetched.set(name, p);
  while (fetched.size > MAX_CACHED) fetched.delete(fetched.keys().next().value!);
  return p;
}

/** The picture's type and data (for a message sent again); throws when it cannot be read. */
export async function readImageData(client: DaemonClient, sessionId: string, name: string): Promise<Pick<SessionImage, "mimeType" | "data">> {
  const url = await readCached(client, sessionId, name);
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
  if (!m) throw new Error(`image ${name} cannot be read`);
  return { mimeType: m[1]!, data: m[2]! };
}
