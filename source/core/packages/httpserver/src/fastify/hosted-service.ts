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

  /** The open connections, over TLS both the TCP one and the TLS one on top, each with the bytes read when it opened. */
  const connections = new Map<Socket, number>();
  const track = (socket: Socket): void => {
    connections.set(socket, socket.bytesRead);
    socket.once("close", () => connections.delete(socket));
  };
  server.on("connection", track);
  server.on("secureConnection", track);
  // Node keeps a connection answered after the server has closed open until its keep-alive timeout.
  server.on("request", ({ socket }: IncomingMessage, response: ServerResponse) => {
    response.once("close", () => {
      if (!server.listening) {
        socket.destroySoon();
      }
    });
  });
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
        // Fastify closes it only after the `preClose` hooks.
        server.close();
        // Node does not count a connection that has sent nothing as idle.
        for (const [socket, openedAt] of connections) {
          if (socket.bytesRead === openedAt) {
            socket.destroy();
          }
        }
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
