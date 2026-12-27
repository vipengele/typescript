import type { HttpServer } from "../server";

/** The default export of a Worker that only serves HTTP. */
export type Worker = {
  fetch(request: Request): Promise<Response>;
};

/**
 * The Worker that serves `server`. The server gets `request.url` as its target, so it reads the path
 * and query with the escapes the request has.
 */
export function toWorker(server: Pick<HttpServer, "handle">): Worker {
  return {
    fetch: ({ method, url, headers, body }) => server.handle({ method, target: url, headers, body }),
  };
}
