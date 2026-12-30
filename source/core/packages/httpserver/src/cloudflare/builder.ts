import type { Logger } from "@vipengele/ts-core-observability/logger";
import { LOGGER_CATEGORY } from "../pipeline";
import { HttpServer } from "../server";
import { toWorker, type Worker } from "./to-worker";

/** What this builder calls of a Worker's Host, declared here so that the types need no optional peer installed. */
interface HostOfWorker {
  logger(category: string): Logger;
  handle(bindings: object, next: () => Response | Promise<Response>): Promise<Response>;
}

/**
 * Collects how a server is served as a Worker; `build` turns it into one.
 *
 * Mutable: every method changes the builder and returns it, and a second call replaces what the first set.
 */
export class WorkerBuilder {
  readonly #server: HttpServer;
  #logger: Logger | undefined;
  #host: HostOfWorker | undefined;

  /** Framework-internal: a builder comes from {@link workerBuilder}. */
  constructor(server: HttpServer) {
    this.#server = server;
  }

  /** Sets the logger the server writes its records to, in place of its own and of the Host's. */
  logger(logger: Logger): this {
    this.#logger = logger;
    return this;
  }

  /**
   * Has `host` run the server: every request is answered inside `host.handle`, with the Worker's bindings, so a
   * failed set-up answers 500 to all of them, the health endpoints' included. Without a logger given to this builder
   * or to the server's own, the server writes its records to the Host's.
   */
  hostedBy(host: HostOfWorker): this {
    this.#host = host;
    return this;
  }

  /** The Worker {@link toWorker} gives, run by the Host of {@link hostedBy} when there is one. */
  build(): Worker {
    const host = this.#host;
    const { definition } = this.#server;
    const logger = this.#logger ?? definition.logger ?? host?.logger(LOGGER_CATEGORY);
    const worker = toWorker(logger === definition.logger ? this.#server : new HttpServer({ ...definition, logger }));
    if (host === undefined) {
      return worker;
    }
    // A Worker's `env` is the object that holds its bindings.
    return { fetch: (request, env, ctx) => host.handle(env as object, () => worker.fetch(request, env, ctx)) };
  }
}

/** A builder of the Worker that serves `server`, which a Host can run. */
export function workerBuilder(server: HttpServer): WorkerBuilder {
  return new WorkerBuilder(server);
}
