import type { Logger } from "@vipengele/ts-core-observability/logger";
import type { FastifyInstance } from "fastify";
import { HttpServerConfigError } from "../errors";
import { LOGGER_CATEGORY } from "../pipeline";
import { HttpServer } from "../server";
import { type HostedService, hostedService, type ListenAddress } from "./hosted-service";
import { type ToFastifyOptions, toFastify } from "./to-fastify";

/** What this builder calls of a process's Host, declared here so that the types need no optional peer installed. */
interface HostOfProcess {
  logger(category: string): Logger;
  add(service: HostedService): void;
}

/**
 * Collects how a server is served with Fastify; `build` turns it into a Fastify instance.
 *
 * Mutable: every method changes the builder and returns it, and a second call replaces what the first set.
 */
export class FastifyBuilder {
  readonly #server: HttpServer;
  readonly #options: ToFastifyOptions | undefined;
  #logger: Logger | undefined;
  #host: HostOfProcess | undefined;
  #address: ListenAddress | undefined;

  /** Framework-internal: a builder comes from {@link fastifyBuilder}. */
  constructor(server: HttpServer, options: ToFastifyOptions | undefined) {
    this.#server = server;
    this.#options = options;
  }

  /** Sets the logger the server writes its records to, in place of its own and of the Host's. */
  logger(logger: Logger): this {
    this.#logger = logger;
    return this;
  }

  /**
   * Has `host` run the server, as its service `http`. Without a logger given to this builder or to the server's own,
   * the server writes its records to the Host's.
   *
   * The Host stops the server by draining it: no new connection is accepted, one without a request in flight is
   * closed, and the requests in flight are answered, the last on each connection with `Connection: close`, until the
   * Host forces every connection closed. A request arriving after the stop on an open connection is dropped without
   * being run. The instance's own `close` drains it too. A request whose headers have not fully arrived is closed unanswered, and
   * one whose body has not can hold the drain. A client that is slow to read still gets its whole answer.
   * Fastify's option `forceCloseConnections: true` cuts the requests in flight instead.
   */
  hostedBy(host: HostOfProcess): this {
    this.#host = host;
    return this;
  }

  /** Sets where a hosted server listens. Without a Host, the application calls `listen` on the instance. */
  listen(address: ListenAddress): this {
    this.#address = address;
    return this;
  }

  /**
   * The Fastify instance {@link toFastify} gives. With {@link hostedBy} it is added to the Host, whose `run` starts
   * it, and its own `listen` throws an {@link HttpServerConfigError}.
   *
   * @throws HttpServerConfigError when there is one of {@link hostedBy} and {@link listen} without the other.
   * @throws HostError `host.already-running` when the Host has been run.
   */
  build(): FastifyInstance {
    const host = this.#host;
    const address = this.#address;
    const { definition } = this.#server;
    const logger = this.#logger ?? definition.logger ?? host?.logger(LOGGER_CATEGORY);
    const server = logger === definition.logger ? this.#server : new HttpServer({ ...definition, logger });
    if (host === undefined && address === undefined) {
      return toFastify(server, this.#options);
    }
    if (host === undefined || address === undefined) {
      throw new HttpServerConfigError("a hosted server needs both `hostedBy` and `listen`, and one without a host neither");
    }
    const app = toFastify(server, this.#options);
    host.add(hostedService(app, address));
    return app;
  }
}

/** A builder of the Fastify instance that serves `server`, which a Host can run. */
export function fastifyBuilder(server: HttpServer, options?: ToFastifyOptions): FastifyBuilder {
  return new FastifyBuilder(server, options);
}
