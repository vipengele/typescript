import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerOptions as HttpsServerOptions } from "node:https";
import type { Transform } from "node:stream";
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

/** The category the server writes under without a logger of its own, here and in the pipeline. */
export const LOGGER_CATEGORY = "vipengele.httpserver";

/** How much of a request body left unread is discarded, and for how long, before the connection is closed. */
const DISCARD_BYTES = 16 * 1024 * 1024;
const DISCARD_MS = 5_000;

/** The headers that describe the connection or how a message is framed on it, which a response does not decide. */
const CONNECTION_HEADERS = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "proxy-connection",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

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
  const logger = server.definition?.logger ?? Logging.logger(LOGGER_CATEGORY);
  const app = fastify({
    ...options,
    // Routing sees this, so no check of Fastify's on a URL applies; the hook reads `originalUrl`.
    rewriteUrl: () => "/",
    // A request that arrives while the instance closes is the server's to answer too.
    return503OnClosing: false,
  });
  // Node drops the lines past its count without an error, the framing ones included, so the header size is the only limit.
  app.server.maxHeadersCount = 0;
  if (options?.clientErrorHandler === undefined) {
    // Fastify's handler logs the parser's error, whose packet holds the request's credentials.
    app.server.prependListener("clientError", (error) => {
      Reflect.deleteProperty(error, "rawPacket");
    });
  }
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
    if (chunks) {
      // Ahead of Node's own listener, which closes the connection or discards what is left without a limit.
      outgoing.prependOnceListener("finish", () => discardBeforeClose(incoming, chunks));
    }

    response = await server.handle({ method, target: url, headers, body: chunks ? bodyOf(chunks) : null });

    if (outgoing.destroyed) {
      await response.body?.cancel();
      return;
    }
    const { process } = globalThis;
    const { pipeline, Readable } = process.getBuiltinModule("node:stream");
    // All that can fail comes before `outgoing` is touched, so a 500 has nothing of the response to undo.
    const { fields, length } = headOf(response, method, incoming.httpVersion);
    const source = response.body && Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);

    outgoing.statusCode = response.status;
    for (const [name, value] of fields) {
      outgoing.appendHeader(name, value);
    }
    if (length !== undefined) {
      outgoing.setHeader("content-length", length);
    }
    if (source === null) {
      // Without a length of the answer's own, `end` gives it `Content-Length: 0`, and closes over HTTP/1.0.
      outgoing.end();
      return;
    }
    // The headers go out now, not with the first chunk of a stream that may be long in coming.
    outgoing.flushHeaders();
    // Node sends no byte of an answer to HEAD, so its length is not held to the body.
    const streams = length === undefined || method === "HEAD" ? [source, outgoing] : [source, exactly(length), outgoing];
    // A disconnect closes `outgoing` before it destroys the source. A source that closes short of its end while
    // `outgoing` is open has failed, and the code of that failure can be the one of a disconnect.
    let sourceFailed = false;
    source.once("close", () => {
      sourceFailed = !outgoing.closed && !source.readableEnded;
    });
    // Node hands an error given to `destroy` to the server's `clientError` listeners, among them an application's
    // handler, which would log the source's error unredacted.
    const { destroy } = outgoing;
    outgoing.destroy = () => destroy.call(outgoing);
    // A disconnect destroys the source, which cancels the body of the response.
    pipeline(streams, (error) => {
      if (!error) {
        return;
      }
      const context = failureContext(response);
      if (error.code === "ERR_STREAM_PREMATURE_CLOSE" && !sourceFailed) {
        logger.info(context, "response body not sent whole");
      } else {
        logger.error(context, "response body not sent whole", error);
      }
    });
  } catch (error) {
    logger.error(failureContext(response), "request not answered", error);
    // Not awaited, and a failure to cancel changes nothing of the answer.
    response?.body?.cancel().catch(() => undefined);
    outgoing.writeHead(500, { Connection: "close" }).end();
  }
}

/**
 * The header lines of `response` that are the application's, and the length its answer states. Throws on a value
 * Node refuses to send.
 *
 * Only an answer that sends no body (to HEAD, or a 304) or cannot be chunked (over HTTP/1.0) states the length the
 * response declares. Chunks carry the end of any other, whatever it declares. Over HTTP/1.0 the length is what tells
 * a body cut short from a whole one, but a `Content-Encoding` can be that of a body `fetch` has decoded, whose
 * length is another.
 */
function headOf(
  { headers, status, body }: Response,
  method: string,
  httpVersion: string,
): { readonly fields: readonly (readonly [string, string])[]; readonly length: number | undefined } {
  const { process } = globalThis;
  const { validateHeaderValue } = process.getBuiltinModule("node:http");
  const fields = [...headers].filter(([name]) => !CONNECTION_HEADERS.has(name));
  for (const [name, value] of fields) {
    validateHeaderValue(name, value);
  }
  const declared = headers.get("content-length") ?? "";
  const sendsNone = method === "HEAD" || status === 304;
  const needsLength = body !== null && httpVersion !== "1.1" && !headers.has("content-encoding");
  // Fifteen digits are those a number holds exactly.
  return { fields, length: /^\d{1,15}$/.test(declared) && (sendsNone || needsLength) ? Number(declared) : undefined };
}

/** Passes on a body of `length` bytes, and fails on one that is longer or shorter, before a byte too many. */
function exactly(length: number): Transform {
  const { process } = globalThis;
  const { Transform } = process.getBuiltinModule("node:stream");
  let left = length;
  return new Transform({
    transform(chunk: Uint8Array, _encoding, done) {
      left -= chunk.length;
      done(left < 0 ? new Error("the response body is longer than its Content-Length") : null, chunk);
    },
    flush(done) {
      done(left > 0 ? new Error("the response body is shorter than its Content-Length") : null);
    },
  });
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
 * Discards what is left of a request body once its answer has been written, and holds the close of the connection
 * until then: closing with more of the body arriving resets the connection, and the client can lose the answer.
 * `destroySoon` is what Node closes with after an answer, whatever its reason to close. A body over the limits ends
 * the connection.
 */
async function discardBeforeClose(incoming: IncomingMessage, chunks: AsyncIterator<Uint8Array>): Promise<void> {
  const { socket } = incoming;
  let closes = false;
  socket.destroySoon = () => {
    closes = true;
  };
  const ended = await discardRest(chunks);
  // Uncovers the method of the class.
  Reflect.deleteProperty(socket, "destroySoon");
  if (!ended) {
    incoming.destroy();
  } else if (closes) {
    socket.destroySoon();
  }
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
