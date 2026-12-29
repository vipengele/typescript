import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerOptions as HttpsServerOptions } from "node:https";
import { ExecutionContext, REQUEST_ID_HEADER, requestIdKey } from "@vipengele/ts-core-common/execution-context";
import { type Logger, Logging } from "@vipengele/ts-core-observability/logger";
import { type FastifyInstance, type FastifyServerOptions, fastify } from "fastify";
import type { HttpServer, ServerDefinition } from "../server";

/** The options of the Fastify instance, without those the adapter sets itself. HTTP/2 is not served. */
export type ToFastifyOptions = Omit<FastifyServerOptions, "rewriteUrl" | "return503OnClosing"> & {
  /** Serves HTTP/1.1 over TLS. */
  readonly https?: HttpsServerOptions | null;
};

/**
 * A Fastify instance that serves `server`: every request goes to `server.handle`, so a route, a hook or a
 * body parser added to the instance serves nothing. The application calls `listen` and `close`.
 *
 * A failure to answer is written through the server's logger, never Fastify's, which would copy the error's
 * properties unredacted. Fastify's own logger, when `options` turns it on, names every request's URL `/`.
 */
export function toFastify(
  server: Pick<HttpServer, "handle"> & { readonly definition?: Pick<ServerDefinition, "logger"> },
  options?: ToFastifyOptions,
): FastifyInstance {
  const logger = server.definition?.logger ?? Logging.logger("vipengele.httpserver");
  const app = fastify({
    ...options,
    // Routing sees this, so no check of Fastify's on a URL applies; the hook reads `originalUrl`.
    rewriteUrl: () => "/",
    // A request that arrives while the instance closes is the server's to answer too.
    return503OnClosing: false,
  });
  // The first hook of the lifecycle, so that nothing of Fastify's reads the body or answers. The server
  // is given the URL as sent: a path is matched as written.
  app.addHook("onRequest", (request, reply, _done) => {
    reply.hijack();
    void answer(server, request.originalUrl, request.raw, reply.raw, logger);
  });
  return app;
}

async function answer(
  server: Pick<HttpServer, "handle">,
  url: string,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  logger: Logger,
): Promise<void> {
  let response: Response | undefined;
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

    response = await server.handle({ method, target: url, headers, body });

    if (outgoing.destroyed) {
      await response.body?.cancel();
      return;
    }
    for (const [name, value] of response.headers) {
      // No trailers are sent, and Node throws on a `Trailer` header where an answer cannot be chunked.
      // A body can be longer than its declared length, as a decoded one of `fetch` is, and the excess would
      // be read as the next answer. Without the header Node frames the body itself.
      if (name === "trailer" || (name === "content-length" && response.body !== null)) {
        continue;
      }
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
      if (!error) {
        return;
      }
      const context = failureContext(response);
      if (error.code === "ERR_STREAM_PREMATURE_CLOSE") {
        logger.info(context, "response body not sent whole");
      } else {
        logger.error(context, "response body not sent whole", error);
      }
    });
  } catch (error) {
    logger.error(failureContext(response), "request not answered", error);
    // Not awaited, and a failure to cancel changes nothing of the answer.
    response?.body?.cancel().catch(() => undefined);
    if (outgoing.headersSent) {
      outgoing.destroy();
    } else {
      // Those of the response that failed, which are not the 500's to send.
      for (const name of outgoing.getHeaderNames()) {
        outgoing.removeHeader(name);
      }
      outgoing.writeHead(500, { Connection: "close" }).end();
    }
  }
}

/** What a failure to send `response` is written under: the Root Context, with the answer's Request ID. */
function failureContext(response: Response | undefined): ExecutionContext {
  const context = ExecutionContext.root().child("http.fastify");
  const requestId = response?.headers.get(REQUEST_ID_HEADER);
  if (requestId) {
    context.set(requestIdKey, requestId);
  }
  return context;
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
