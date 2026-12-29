import type { IncomingMessage, ServerResponse } from "node:http";
import { type FastifyBaseLogger, type FastifyInstance, type FastifyServerOptions, fastify } from "fastify";
import type { HttpServer } from "../server";

/** The options of the Fastify instance, without those the adapter sets itself. */
export type ToFastifyOptions = Omit<FastifyServerOptions, "rewriteUrl" | "return503OnClosing">;

// Any origin does: only the path, query and fragment of what is parsed against it are kept.
const ORIGIN = "http://localhost";

/**
 * A Fastify instance that serves `server`: every request goes to `server.handle`, so a route, a hook or a
 * body parser added to the instance serves nothing. The application calls `listen` and `close`.
 *
 * Fastify's own logger, when `options` turns it on, names every request's URL `/`.
 */
export function toFastify(server: Pick<HttpServer, "handle">, options?: ToFastifyOptions): FastifyInstance {
  const app = fastify({
    ...options,
    // Routing sees this, so no check of Fastify's on a URL applies; the hook reads `originalUrl`.
    rewriteUrl: () => "/",
    // A request that arrives while the instance closes is the server's to answer too.
    return503OnClosing: false,
  });
  // The first hook of the lifecycle, so that nothing of Fastify's reads the body or answers.
  app.addHook("onRequest", (request, reply, _done) => {
    reply.hijack();
    void answer(server, request.originalUrl, request.raw, reply.raw, request.log);
  });
  return app;
}

async function answer(
  server: Pick<HttpServer, "handle">,
  url: string,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  log: FastifyBaseLogger,
): Promise<void> {
  try {
    const { headers: sent, rawHeaders, method = "" } = incoming;
    const headers = new Headers();
    for (let index = 0; index < rawHeaders.length; index += 2) {
      headers.append(rawHeaders[index] as string, rawHeaders[index + 1] as string);
    }
    let unread = sent["transfer-encoding"] !== undefined || Number(sent["content-length"] ?? 0) > 0;
    const body = unread
      ? bodyOf(incoming, () => {
          unread = false;
        })
      : null;

    const response = await server.handle({ method, target: targetOf(url), headers, body });

    if (outgoing.destroyed) {
      await response.body?.cancel();
      return;
    }
    for (const [name, value] of response.headers) {
      outgoing.appendHeader(name, value);
    }
    // What is left of the body would be read as the next request, or keep the connection busy.
    if (unread) {
      outgoing.setHeader("Connection", "close");
    }
    outgoing.writeHead(response.status);
    if (response.body === null) {
      outgoing.end();
      return;
    }
    const { process } = globalThis;
    const { pipeline, Readable } = process.getBuiltinModule("node:stream");
    // The headers go out now, not with the first chunk of a stream that may be long in coming.
    outgoing.flushHeaders();
    // A disconnect destroys the source, which cancels the body of the response.
    pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), outgoing, (error) => {
      if (error) {
        log.info({ err: error }, "response body not sent whole");
      }
    });
  } catch (error) {
    log.error({ err: error }, "request not answered");
    if (outgoing.headersSent) {
      outgoing.destroy();
    } else {
      outgoing.writeHead(500, { Connection: "close" }).end();
    }
  }
}

/** `url` as the URL parser reads it, escapes kept, which is what a Worker is given. */
function targetOf(url: string): string {
  if (url.startsWith("/")) {
    // Concatenated: resolved against a base, a path that starts `//` would name a host.
    return new URL(`${ORIGIN}${url}`).href.slice(ORIGIN.length);
  }
  return URL.canParse(url) ? new URL(url).href : url;
}

/**
 * The body of `incoming`, read as it is asked for. `ended` is called once all of it has been read.
 * Cancelling leaves `incoming` alone: destroying it closes the socket before the answer is written.
 */
function bodyOf(incoming: IncomingMessage, ended: () => void): ReadableStream<Uint8Array> {
  const chunks: AsyncIterator<Uint8Array> = incoming.iterator({ destroyOnReturn: false });
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await chunks.next();
        if (done) {
          ended();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
    },
    { highWaterMark: 0 },
  );
}
