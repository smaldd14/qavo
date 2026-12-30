import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const FIXTURES = new URL("./fixtures/", import.meta.url).pathname;

/** Serves test/fixtures over HTTP on 127.0.0.1. Returns the base URL, the Host header of each request, and a close function. */
export async function serveFixtures(port = 0) {
  const hosts: string[] = [];
  const server = createServer(async (request, response) => {
    hosts.push(request.headers.host ?? "");
    let path = new URL(request.url ?? "/", "http://localhost").pathname;
    // /api/echo returns the JSON body that it got. /api/fail returns 500, like a broken backend.
    if (path === "/api/echo" || path === "/api/fail") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const [status, body] = path === "/api/echo" ? [200, { received: JSON.parse(Buffer.concat(chunks).toString() || "null") }] : [500, { error: "Database is down" }];
      return response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    }
    // /slow/<file> answers after 400 ms, like an API call.
    if (path.startsWith("/slow/")) {
      path = path.slice("/slow".length);
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    // /hang never answers.
    if (path === "/hang") return;
    // /attachment/<name> is a file download.
    if (path.startsWith("/attachment/")) {
      return response.writeHead(200, { "content-type": "text/csv", "content-disposition": `attachment; filename="${path.slice("/attachment/".length)}"` }).end("id,total\n1,20\n");
    }
    // /asset/<n>.svg is a tiny image, for pages that load hundreds of static files.
    if (path.startsWith("/asset/")) {
      return response.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    }
    const file = join(FIXTURES, path === "/" ? "index.html" : path);
    if (!file.startsWith(FIXTURES)) return response.writeHead(403).end();
    const body = await readFile(file).catch(() => null);
    if (!body) return response.writeHead(404).end("Not found");
    response.writeHead(200, { "content-type": file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".json") ? "application/json" : "text/plain" });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const { port: actualPort } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${actualPort}`,
    hosts,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
