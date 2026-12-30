import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { FastifyInstance } from "fastify";
import { HttpServerConfigError } from "../errors";

/** Where a hosted server listens. */
export type ListenAddress = {
  /** The port, or 0 for a free one, which `app.server.address()` then tells. */
  readonly port: number;
  /** A name or an IP address: `localhost` unless given, which no other machine reaches. A name is bound on the first address it resolves to. */
  readonly host?: string;
};

/** The service a Host starts, waits on and stops, in the shape the Host takes. */
export interface HostedService {
  readonly name: string;
  readonly done: Promise<void>;
  start(): Promise<void>;
  stop(forced: AbortSignal): Promise<void>;
}

/** The exchanges of a connection that have not ended, by their count, and the answer of the last one admitted. */
type Connection = { open: number; last: ServerResponse | undefined };

/** The service that listens on `address` with `app`, whose own `listen` throws from here on. */
export function hostedService(app: FastifyInstance, { port, host = "localhost" }: ListenAddress): HostedService {
  const { server } = app;
  const listen = app.listen as (options: { port: number; host: string }) => Promise<string>;
  app.listen = (() => {
    throw new HttpServerConfigError("a hosted server is started by its host: call the `run` of the host");
  }) as typeof app.listen;

  let stopping = false;
  /** Settles once the port is bound or cannot be. */
  let listening: Promise<unknown> | undefined;

  /** The open connections, each once: over TLS by the TLS socket when its handshake has ended, and by the TCP one until then. */
  const connections = new Map<Socket, Connection>();
  /** The TCP sockets by their addresses, which are all that a TLS socket shares with the one under it. */
  const tcpSockets = new Map<string, Socket>();
  const track = (socket: Socket): void => {
    connections.set(socket, { open: 0, last: undefined });
    socket.once("close", () => connections.delete(socket));
  };
  server.on("connection", (socket: Socket) => {
    const addresses = addressesOf(socket);
    track(socket);
    tcpSockets.set(addresses, socket);
    socket.once("close", () => {
      // A client can reuse its port before the close of the connection it had is seen.
      if (tcpSockets.get(addresses) === socket) {
        tcpSockets.delete(addresses);
      }
    });
  });
  server.on("secureConnection", (socket: Socket) => {
    connections.delete(tcpSockets.get(addressesOf(socket)) as Socket);
    track(socket);
  });

  const answerers = server.listeners("request");
  server.removeAllListeners("request");
  // In place of Fastify's listener, since one beside it could not keep a request from the handler.
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    // Left unanswered: its connection closes when the last exchange admitted on it ends.
    if (stopping) {
      stopReading(request.socket);
      return;
    }
    const { socket } = request;
    const connection = connections.get(socket) as Connection;
    connection.open += 1;
    connection.last = response;
    // An early answer closes before the rest of its request has arrived, and an answer can outlast its request.
    let parts = 2;
    const closed = (): void => {
      parts -= 1;
      if (parts > 0) {
        return;
      }
      connection.open -= 1;
      // Node keeps a connection open whose answer did not say `Connection: close`.
      if (stopping && connection.open === 0) {
        socket.destroySoon();
      }
    };
    request.once("close", closed);
    response.once("close", closed);
    for (const answerer of answerers) {
      answerer.call(server, request, response);
    }
  });

  /**
   * Closes the server and every connection without an open exchange. The others close when their last one ends, and
   * no request is admitted from the call on. A repeated call changes nothing.
   */
  const drain = async (): Promise<void> => {
    stopping = true;
    // Closing between the call to `listen` and its outcome would leave either undone.
    await listening?.catch(() => undefined);
    // Node takes a connection for idle whose answer has ended but is not yet written, and would cut it.
    server.closeIdleConnections = () => undefined;
    server.close();
    for (const [socket, { open, last }] of connections) {
      if (open === 0) {
        socket.destroy();
      } else if (!last?.headersSent) {
        last?.setHeader("Connection", "close");
      }
    }
  };
  // Runs on every close of the instance, the application's own too, and ahead of the application's hooks.
  app.addHook("preClose", drain);
  const destroyAll = (): void => {
    for (const socket of connections.keys()) {
      socket.destroy();
    }
  };

  let fail!: (error: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    fail = reject;
    // The server closes before the `onClose` hooks run, for which a repeated `close` waits too.
    server.once("close", () => resolve(app.close()));
  });

  async function bind(): Promise<void> {
    const { process } = globalThis;
    // Fastify binds every address of `localhost`, each on a server of its own that the instance does not give out,
    // so that nothing could drain it.
    const { address } = await process.getBuiltinModule("node:dns/promises").lookup(host);
    await app.ready();
    if (stopping) {
      throw new DOMException("the server was stopped before its port was bound", "AbortError");
    }
    listening = listen.call(app, { port, host: address });
    await listening;
    server.on("error", fail);
  }

  return {
    name: "http",
    done,
    async start() {
      try {
        await bind();
      } catch (error) {
        // Runs the `onClose` hooks, whose failure `done` has too. A host does not stop a service that failed to start.
        app.close().catch(() => undefined);
        throw error;
      }
    },
    async stop(forced) {
      // Ahead of `app.close`, which waits for the application to be ready before it runs the hook.
      await drain();
      if (forced.aborted) {
        destroyAll();
      } else {
        forced.addEventListener("abort", destroyAll, { once: true });
      }
      await app.close();
    },
  };
}

/**
 * Keeps a client that goes on sending from filling the memory with requests that are never answered. What was
 * admitted on the connection has arrived in full before a request that is dropped.
 */
function stopReading(socket: Socket): void {
  const { process } = globalThis;
  // Node resumes a socket at the end of every message, and when an answer has been written.
  socket.resume = () => socket;
  // After a resumption that is already scheduled, which would undo the pause.
  process.nextTick(() => socket.pause());
}

const addressesOf = ({ remoteAddress, remotePort, localAddress, localPort }: Socket): string =>
  `${remoteAddress} ${remotePort} ${localAddress} ${localPort}`;
