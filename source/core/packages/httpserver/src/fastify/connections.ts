import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";

type Connection = {
  readonly socket: Socket;
  /** The responses still to be sent, or whose request is still arriving, in the order they are sent in. */
  readonly responses: Set<ServerResponse>;
  /** The bytes read when the connection last fell idle. More of them are the beginning of a request. */
  idleAt: number;
};

/**
 * Has `server.close()` drain: a request it has begun to read is answered, and every connection without one is
 * closed. Returns what closes every connection at once.
 *
 * Node's own choice of idle connections, which this replaces, destroys one whose answer has ended and is not
 * flushed, which cuts that answer short, and leaves out one that has sent nothing, which then holds the server open.
 */
export function drainOnClose(server: Server): () => void {
  // Over TLS, both the TCP connection and the TLS one on top of it, which is the one that carries the requests.
  const connections = new Map<Socket, Connection>();

  const closeIfIdle = ({ socket, responses, idleAt }: Connection): void => {
    if (responses.size === 0 && socket.bytesRead === idleAt) {
      socket.destroySoon();
    }
  };

  const track = (socket: Socket): void => {
    const connection: Connection = { socket, responses: new Set(), idleAt: socket.bytesRead };
    connections.set(socket, connection);
    socket.once("close", () => connections.delete(socket));
    // A TLS handshake can end after the server has closed.
    if (!server.listening) {
      afterNextRead(() => closeIfIdle(connection));
    }
  };
  server.on("connection", track);
  server.on("secureConnection", track);

  // Ahead of the listener that answers.
  server.prependListener("request", (request: IncomingMessage, response: ServerResponse) => {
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
      connection.idleAt = request.socket.bytesRead;
      if (!server.listening) {
        closeIfIdle(connection);
      }
    };
    // Closing with a request body still arriving resets the connection, and the client can lose the answer.
    request.once("close", onClose);
    response.once("close", onClose);
  });

  // `close` calls this, just before it stops listening.
  server.closeIdleConnections = () => {
    for (const connection of connections.values()) {
      announceClose(connection);
    }
    afterNextRead(() => {
      for (const connection of connections.values()) {
        closeIfIdle(connection);
      }
    });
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
