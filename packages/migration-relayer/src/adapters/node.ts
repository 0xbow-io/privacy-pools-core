import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { pathToFileURL } from "node:url";
import { handle, MAX_BODY_BYTES } from "../http.js";

const TOO_LARGE = Symbol("too large");

const readBody = (
  req: IncomingMessage,
): Promise<string | null | typeof TOO_LARGE> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      // Stop buffering once over the cap, but keep draining the socket.
      if (size <= MAX_BODY_BYTES) chunks.push(c);
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES) resolve(TOO_LARGE);
      else
        resolve(chunks.length ? Buffer.concat(chunks).toString("utf8") : null);
    });
    req.on("error", reject);
  });

/**
 * A (req, res) listener. This is also the signature Google Cloud Functions
 * (gen 2, @google-cloud/functions-framework) expects, so the same export
 * serves both: `--entry-point=migrationRelayer`.
 */
export const migrationRelayer = async (
  req: IncomingMessage,
  res: ServerResponse,
) => {
  // The Cloud Functions framework has already consumed the stream and kept the
  // bytes in req.rawBody; plain Node has not.
  const preRead = (req as IncomingMessage & { rawBody?: Buffer }).rawBody;
  const body = preRead ? preRead.toString("utf8") : await readBody(req);
  if (body === TOO_LARGE) {
    res.writeHead(413, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Request body too large" }));
    return;
  }
  const out = await handle({
    method: req.method ?? "GET",
    path: new URL(req.url ?? "/", "http://localhost").pathname,
    body,
  });
  res.writeHead(out.status, out.headers);
  res.end(out.body);
};

/** Google Cloud Run, a container, or `node dist/adapters/node.js` on any host. Listens on $PORT. */
export const startServer = (port = Number(process.env.PORT ?? 8080)) => {
  const server = createServer((req, res) => {
    migrationRelayer(req, res).catch(() => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    });
  });
  server.listen(port);
  return server;
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  startServer();
}
