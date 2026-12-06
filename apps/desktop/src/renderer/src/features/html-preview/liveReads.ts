// Live reads of a drawing for the frames of «Холст» (CNV-169, REL-195). Main keeps one snapshot URL per window and
// file and retires the last when a new one is made (the preview tab's read of the same file, or a canvas frame's), and
// keeps only `MAX_SNAPSHOTS` in all: a URL is good only while nothing read the file since and few other files were
// read, which the page cannot see. So a read is shared only while it is under way (frames asking together get one URL
// and never retire each other's); a frame that goes live later reads afresh, never a URL kept from before (404). A
// frame already showing its page keeps it: the iframe loaded it.

export type LiveRead = { ok: true; url: string } | { ok: false; code: string };

const inFlight = new Map<string, Promise<LiveRead>>();

/** For tests: forget the reads under way. */
export function resetLiveReads(): void {
  inFlight.clear();
}

/** The live read of `file` at `version`, shared with the frames asking for it while it is under way. */
export function readLive(sessionId: string, file: string, version: string | undefined): Promise<LiveRead> {
  const api = window.agent!.htmlPreview!;
  const key = `${sessionId}\n${file}\n${version ?? ""}`;
  const found = inFlight.get(key);
  if (found) return found;
  const p = api.read(sessionId, file).then((r): LiveRead => (r.ok ? { ok: true, url: r.url } : { ok: false, code: r.code }));
  const done = () => {
    if (inFlight.get(key) === p) inFlight.delete(key);
  };
  p.then(done, done);
  inFlight.set(key, p);
  return p;
}
