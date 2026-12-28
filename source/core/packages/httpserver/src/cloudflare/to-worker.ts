import type { HttpServer } from "../server";

/** The default export of a Worker that only serves HTTP. */
export type Worker = {
  fetch(request: Request, env: unknown, ctx: { waitUntil(work: Promise<unknown>): void }): Promise<Response>;
};

/**
 * The Worker that serves `server`. The server gets `request.url` as its target, so it reads the path
 * and query with the escapes the request has.
 */
export function toWorker(server: Pick<HttpServer, "handle">): Worker {
  return {
    fetch: ({ method, url, headers, body }, _env, ctx) =>
      // `ctx.waitUntil` throws when called detached from `ctx`.
      server.handle({ method, target: url, headers, body, waitUntil: (work) => ctx.waitUntil(work) }),
  };
}
