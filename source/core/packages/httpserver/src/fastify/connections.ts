import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

type Connection = {
  readonly socket: Socket;
  /** The responses still to be sent, or whose request is still arriving, in the order they are sent in. */
  readonly responses: Set<ServerResponse>;
  /** The bytes read when the connection was opened, those of the handshake over TLS. */
  readonly openedAt: number;
};

/**
 * Has `server.close()` drain: a request it has begun to read is answered, and every connection without one is
 * closed. Returns what closes every connection at once.
 *
 * Node's own `closeIdleConnections`, which this replaces, destroys a connection whose answer has ended and is not
 * flushed, which cuts that answer short, and leaves out one that has sent nothing, which then holds the server open.
 * It still tells which of the others are idle: only its parser knows whether the bytes read last begin a request.
 */
export function drainOnClose(server: Server): () => void {
  // Over TLS, both the TCP connection and the TLS one on top of it, which is the one that carries the requests.
  const connections = new Map<Socket, Connection>();

  const { closeIdleConnections } = server;

  /** The connections Node would close as idle. It destroys them at once, so `destroy` is covered for that call. */
  const idleToNode = (): Set<Socket> => {
    const idle = new Set<Socket>();
    for (const socket of connections.keys()) {
      socket.destroy = () => {
        idle.add(socket);
        return socket;
      };
    }
    closeIdleConnections.call(server);
    for (const socket of connections.keys()) {
      // Uncovers the method of the class.
      Reflect.deleteProperty(socket, "destroy");
    }
    return idle;
  };

  /** Closes those of `judged` that are idle: another connection can have bytes that have arrived and are not read. */
  const closeIdle = (judged: Iterable<Connection>): void => {
    const idle = idleToNode();
    for (const { socket, responses, openedAt } of judged) {
      if (responses.size === 0 && (socket.bytesRead === openedAt || idle.has(socket))) {
        socket.destroySoon();
      }
    }
  };

  const track = (socket: Socket): void => {
    const connection: Connection = { socket, responses: new Set(), openedAt: socket.bytesRead };
    connections.set(socket, connection);
    socket.once("close", () => connections.delete(socket));
    // A TLS handshake can end after the server has closed.
    if (!server.listening) {
      afterNextRead(() => closeIdle([connection]));
    }
  };
  server.on("connection", track);
  server.on("secureConnection", track);

  const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
    const connection = connections.get(request.socket) as Connection;
    const { responses } = connection;
    responses.add(response);
    if (!server.listening) {
      announceClose(connection);
    }
    let open = 2;
    const onClose = (): void => {
      open -= 1;
      if (open > 0) {
        return;
      }
      responses.delete(response);
      // An answer that says the connection closes has had Node end it.
      if (!server.listening && request.socket.writable) {
        closeIdle([connection]);
      }
    };
    // Closing with a request body still arriving resets the connection, and the client can lose the answer.
    request.once("close", onClose);
    response.once("close", onClose);
  };
  // Ahead of the listener that answers.
  server.prependListener("request", onRequest);
  // An `Expect` other than 100-continue has Node emit this in place of `request`, and answer 417 only without a listener.
  server.on("checkExpectation", (request: IncomingMessage, response: ServerResponse) => {
    onRequest(request, response);
    response.writeHead(417).end();
  });

  // `close` calls this, just before it stops listening.
  server.closeIdleConnections = () => {
    for (const connection of connections.values()) {
      announceClose(connection);
    }
    afterNextRead(() => closeIdle(connections.values()));
  };

  return () => {
    for (const { socket } of connections.values()) {
      socket.destroy();
    }
  };
}

/**
 * Says in the last answer of `connection`, unless its headers are sent, that the connection closes, so that the client
 * sends no further request on it. Said in an earlier one, it would leave the pipelined requests behind it unanswered,
 * so no other says it, and with the last one's headers sent none does: the connection is closed once it is idle.
 */
function announceClose({ responses }: Connection): void {
  const earlier = [...responses];
  const last = earlier.pop();
  for (const response of earlier) {
    if (!response.headersSent) {
      response.removeHeader("Connection");
    }
  }
  if (last?.headersSent === false) {
    last.setHeader("Connection", "close");
  }
}

/** Calls `fn` once what has already arrived on the sockets is read: the first turn of the event loop may be past its reads. */
function afterNextRead(fn: () => void): void {
  setImmediate(() => setImmediate(fn));
}
