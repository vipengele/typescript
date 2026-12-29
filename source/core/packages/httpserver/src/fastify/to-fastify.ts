import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerOptions as HttpsServerOptions } from "node:https";
import { ExecutionContext, REQUEST_ID_HEADER, requestIdKey } from "@vipengele/ts-core-common/execution-context";
import { type Logger, Logging } from "@vipengele/ts-core-observability/logger";
import { type FastifyInstance, type FastifyServerOptions, fastify } from "fastify";
import type { HttpServer, ServerDefinition } from "../server";

/**
 * The options of the Fastify instance, without those the adapter sets itself, and without `handlerTimeout`,
 * which has no effect where the server answers instead of Fastify. HTTP/2 is not served.
 */
export type ToFastifyOptions = Omit<FastifyServerOptions, "rewriteUrl" | "return503OnClosing" | "handlerTimeout"> & {
  /** Serves HTTP/1.1 over TLS. */
  readonly https?: HttpsServerOptions | null;
};

/** How much of a request body left unread is discarded, and for how long, before the connection is closed. */
const DISCARD_BYTES = 16 * 1024 * 1024;
const DISCARD_MS = 5_000;

/** The headers of a response that describe the connection or its framing, which are Node's to choose. */
const CONNECTION_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "trailer", "upgrade"]);

/**
 * A Fastify instance that serves `server`: every request goes to `server.handle`, so a route, a body parser or a
 * hook that runs before a handler (from `onRequest` on) added to the instance never runs. `onResponse` and
 * `onRequestAbort` run, and see the URL `/`, and so do the application hooks (`onReady`, `onListen`, `preClose`,
 * `onClose`). The application calls `listen` and `close`.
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
    const hasBody = sent["transfer-encoding"] !== undefined || Number(sent["content-length"] ?? 0) > 0;
    // Ending the iteration leaves `incoming` alone: destroying it closes the socket before the answer is written.
    const chunks: AsyncIterator<Uint8Array> | undefined = hasBody ? incoming.iterator({ destroyOnReturn: false }) : undefined;

    response = await server.handle({ method, target: url, headers, body: chunks ? bodyOf(chunks) : null });

    if (outgoing.destroyed) {
      await response.body?.cancel();
      return;
    }
    for (const [name, value] of response.headers) {
      // A connection header of the response would override the framing Node chooses, and Node throws on a `Trailer`
      // header where an answer cannot be chunked. A declared length that differs from what is sent, over a body or
      // none, desyncs the connection: only an answer to HEAD and a 304 state one without sending it.
      if (CONNECTION_HEADERS.has(name) || (name === "content-length" && method !== "HEAD" && response.status !== 304)) {
        continue;
      }
      outgoing.appendHeader(name, value);
    }
    let { body } = response;
    if (chunks && !incoming.readableEnded) {
      // Node closes a connection that is not kept as soon as the answer has ended. With more of the request body
      // arriving, that resets the connection, and the client can lose the answer. What is left is discarded first,
      // but not before the answer's body has been read to its end, which may be made of the request's.
      if (incoming.httpVersion === "1.1") {
        const { socket } = incoming;
        const close = !outgoing.shouldKeepAlive || outgoing.hasHeader("connection");
        if (close) {
          // Node is to leave the connection open, and `Connection: close` would have it closed.
          outgoing.removeHeader("connection");
          outgoing.shouldKeepAlive = true;
        }
        // Ahead of Node's own listener, which discards without a limit a body nothing has started to read.
        outgoing.prependOnceListener("finish", async () => {
          if (!(await discardRest(chunks)) || close) {
            socket.destroySoon();
          }
        });
      } else {
        // Nothing keeps Node from closing after an answer to HTTP/1.0, so the answer's end waits instead.
        outgoing.shouldKeepAlive = false;
        body = (body ?? new Blob().stream()).pipeThrough(
          new TransformStream({
            async flush() {
              await discardRest(chunks);
            },
          }),
        );
      }
    }
    if (body === null) {
      // `writeHead` here would send an empty answer chunked: `end` alone gives it `Content-Length: 0`.
      outgoing.statusCode = response.status;
      outgoing.end();
      return;
    }
    outgoing.writeHead(response.status);
    const { process } = globalThis;
    const { pipeline, Readable } = process.getBuiltinModule("node:stream");
    // The headers go out now, not with the first chunk of a stream that may be long in coming.
    outgoing.flushHeaders();
    // A disconnect destroys the source, which cancels the body of the response.
    pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), outgoing, (error) => {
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

/** Reads what is left of a request body, and gives whether it ended within both limits. */
async function discardRest(chunks: AsyncIterator<Uint8Array>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // A client that disconnects can leave the read pending, and the timer is not to hold the process.
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, DISCARD_MS, false);
    timer.unref();
  });
  const discard = async () => {
    let size = 0;
    for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
      size += next.value.length;
      if (size > DISCARD_BYTES) {
        return false;
      }
    }
    return true;
  };
  try {
    return await Promise.race([discard(), expired]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The body whose chunks are `chunks`, read as it is asked for. */
function bodyOf(chunks: AsyncIterator<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await chunks.next();
        if (done) {
          controller.close();
        } else {
          controller.enqueue(value);
        }
      },
    },
    { highWaterMark: 0 },
  );
}
