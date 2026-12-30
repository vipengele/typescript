import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Service } from "@vipengele/ts-core-host";
import type { FastifyInstance } from "fastify";
import { HttpServerConfigError } from "../errors";

/** Where a hosted server listens. */
export type ListenAddress = {
  /** The port, or 0 for a free one, which `app.server.address()` then tells. */
  readonly port: number;
  /** A name or an IP address: `localhost` unless given, which no other machine reaches. A name is bound on the first address it resolves to. */
  readonly host?: string;
};

/** The service that listens on `address` with `app`, whose own `listen` throws from here on. */
export function hostedService(app: FastifyInstance, { port, host = "localhost" }: ListenAddress): Service {
  const { server } = app;
  const listen = app.listen as (options: { port: number; host: string }) => Promise<string>;
  app.listen = (() => {
    throw new HttpServerConfigError("a hosted server is started by its host: call the `run` of the host");
  }) as typeof app.listen;

  /** The open connections, over TLS both the TCP one and the TLS one on top, each with its exchanges that have not ended, in order. */
  const connections = new Map<Socket, Set<ServerResponse>>();
  const track = (socket: Socket): void => {
    connections.set(socket, new Set());
    socket.once("close", () => connections.delete(socket));
  };
  server.on("connection", track);
  server.on("secureConnection", track);
  server.on("request", (request: IncomingMessage, response: ServerResponse) => {
    const { socket } = request;
    const exchanges = connections.get(socket) as Set<ServerResponse>;
    exchanges.add(response);
    if (!server.listening) {
      announceClose(exchanges);
    }
    // An early answer closes before the rest of its request has arrived, and an answer can outlast its request.
    let open = 2;
    const closed = (): void => {
      open -= 1;
      if (open > 0) {
        return;
      }
      exchanges.delete(response);
      // Node keeps a connection answered after the server has closed open until its keep-alive timeout.
      if (!server.listening && exchanges.size === 0) {
        socket.destroySoon();
      }
    };
    request.once("close", closed);
    response.once("close", closed);
  });
  /** Closes the server and every connection without an open exchange. The others close when their last one ends. */
  const drain = (): void => {
    // Node takes a connection for idle whose answer has ended but is not yet written, and would cut it.
    server.closeIdleConnections = () => undefined;
    // Fastify closes it only after the `preClose` hooks.
    server.close();
    const busy = new Set<string>();
    for (const [socket, exchanges] of connections) {
      if (exchanges.size > 0) {
        busy.add(peerOf(socket));
        announceClose(exchanges);
      }
    }
    for (const socket of connections.keys()) {
      // By peer, which the TCP connection under a TLS one shares with it.
      if (!busy.has(peerOf(socket))) {
        socket.destroy();
      }
    }
  };
  const destroyAll = (): void => {
    for (const socket of connections.keys()) {
      socket.destroy();
    }
  };

  let stopping = false;
  /** Settles once the port is bound or cannot be. */
  let listening: Promise<unknown> | undefined;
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
      stopping = true;
      // Closing between the call to `listen` and its outcome would leave either undone.
      await listening?.catch(() => undefined);
      if (server.listening) {
        drain();
      }
      if (forced.aborted) {
        destroyAll();
      } else {
        forced.addEventListener("abort", destroyAll, { once: true });
      }
      await app.close();
    },
  };
}

const peerOf = ({ remoteAddress, remotePort }: Socket): string => `${remoteAddress} ${remotePort}`;

/** Has the last of the exchanges of a connection say `Connection: close`, and no other: Node closes after the one that does. */
function announceClose(exchanges: ReadonlySet<ServerResponse>): void {
  const last = [...exchanges].at(-1);
  for (const response of exchanges) {
    if (response.headersSent) {
      continue;
    }
    if (response === last) {
      response.setHeader("Connection", "close");
    } else {
      response.removeHeader("Connection");
    }
  }
}
