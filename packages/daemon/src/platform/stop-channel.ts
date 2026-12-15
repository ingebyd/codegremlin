// How a daemon is asked to stop where a signal cannot ask (Windows, WIN-245: `kill` ends the process at once, with
// nothing saved). The daemon listens on a local pipe named after its pid. A request carries a proof made from the
// daemon's token, not the token: a program that took the pipe's name first learns nothing it can connect with.
import { createHmac, timingSafeEqual } from "node:crypto";
import { connect, createServer, type Server } from "node:net";

const OK = "ok\n";
/** A request is one short line; a connection that sends more, or nothing in time, is dropped. */
const MAX_REQUEST = 256;
const REQUEST_MS = 2000;

const proofOf = (token: string, pid: number) => createHmac("sha256", token).update(`stop ${pid}`).digest("hex");

/** Listens on `path` for requests to stop process `pid`; `stop` runs once for each good one. Never keeps the process up. */
export function serveStop(path: string, token: string, pid: number, stop: () => void): Promise<Server> {
  const want = Buffer.from(proofOf(token, pid));
  const server = createServer((socket) => {
    let text = "";
    socket.setEncoding("utf8");
    socket.setTimeout(REQUEST_MS, () => socket.destroy());
    socket.on("error", () => {});
    socket.on("data", (chunk: string) => {
      text += chunk;
      const end = text.indexOf("\n");
      if (end < 0) {
        if (text.length > MAX_REQUEST) socket.destroy();
        return;
      }
      socket.removeAllListeners("data");
      const got = Buffer.from(text.slice(0, end));
      if (got.length !== want.length || !timingSafeEqual(got, want)) return void socket.destroy();
      socket.end(OK);
      stop();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      server.on("error", () => {});
      server.unref();
      resolve(server);
    });
  });
}

/** Asks process `pid`, which listens on `path`, to stop. True: it took the request. Never throws. */
export function requestStop(path: string, token: string, pid: number, timeoutMs = REQUEST_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    let text = "";
    const end = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => end(false), timeoutMs);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.write(`${proofOf(token, pid)}\n`));
    socket.on("data", (chunk: string) => {
      text += chunk;
      if (text.length >= OK.length) end(text === OK);
    });
    socket.on("error", () => end(false));
    socket.on("close", () => end(false));
  });
}
