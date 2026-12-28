import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import { decoratedOperations } from "./decorators";
import { checkHandlers, operationKey, readDocuments } from "./document";
import { HttpServerConfigError, HttpServerStartupError } from "./errors";
import type { Handler, HttpResponse, RequestShape } from "./handler";
import { HttpServer } from "./server";

/**
 * A health check of the application: it fails by throwing or rejecting. `signal` is aborted once the
 * outcome of the run is settled, by the time limit too: a check that waits on something passes it on,
 * or a run that timed out keeps holding what it waits on.
 */
export type HealthCheck = (ctx: ExecutionContext, signal: AbortSignal) => void | Promise<void>;

/** What of a request is known when its span opens. */
export type TracedRequest = {
  readonly method: string;
  /** The path, decoded and without the query, the secrets of any URL inside it redacted. */
  readonly path: string;
  /** The path template of the matched operation, or `undefined` when none matched. */
  readonly route: string | undefined;
  readonly headers: Headers;
};

/** The span of one request. */
export interface RequestSpan {
  /** The context the request continues under, holding the span. */
  readonly context: ExecutionContext;
  /** Calls `fn`, which answers the request, with the span active where the tracing has an active one. */
  run<T>(fn: () => T): T;
  /**
   * Records the outcome: the status answered, and what was thrown when the request failed with a server
   * error. Called once.
   */
  end(status: number, error?: unknown): void;
}

/** Traces the requests of a server, the health paths excepted. What `startSpan` or a span's `end` throws is not caught. */
export interface Tracing {
  /** Opens a span for a request, or adopts a server span already active. */
  startSpan(ctx: ExecutionContext, request: TracedRequest): RequestSpan;
}

type Registration = { readonly method: string; readonly path: string; readonly handler: Handler };

/**
 * Collects what a server serves; `build` turns it into an {@link HttpServer}.
 *
 * Mutable: every method changes the builder and returns it. A built server holds a snapshot, so
 * changing the builder afterwards does not affect it. A method that throws leaves the builder as it was.
 */
export class HttpServerBuilder {
  readonly #documents: unknown[] = [];
  readonly #handlers: Registration[] = [];
  #catchAll: Handler | undefined;
  readonly #liveness = new Map<string, HealthCheck>();
  readonly #readiness = new Map<string, HealthCheck>();
  #logger: Logger | undefined;
  #tracing: Tracing | undefined;

  /** Adds OpenAPI 3.1 documents, each an already parsed object. They are read by `build`. */
  documents(...parsed: unknown[]): this {
    this.#documents.push(...parsed);
    return this;
  }

  /**
   * Registers the decorated methods of each instance, to be called with it as `this`.
   *
   * @throws HttpServerConfigError when an instance has no decorated method.
   */
  controllers(...instances: object[]): this {
    const registrations = instances.flatMap((instance) => {
      const operations = decoratedOperations(instance);
      if (operations.length === 0) {
        throw new HttpServerConfigError("a controller has no decorated method");
      }
      return operations;
    });
    this.#handlers.push(...registrations);
    return this;
  }

  /**
   * Has `fn` serve `method`, in upper case, on `path`, which is written as the document writes it.
   *
   * @throws HttpServerConfigError when `method` or `path` is not a string, or `fn` is not a function.
   */
  handler<T extends RequestShape, R = HttpResponse["body"]>(method: string, path: string, fn: Handler<T, R>): this {
    if (typeof method !== "string" || typeof path !== "string") {
      throw new HttpServerConfigError("the method and the path of a handler must be strings");
    }
    requireFunction(fn, `the handler of ${method} ${path}`);
    // The documents, not the compiler, say what the request of an operation holds.
    this.#handlers.push({ method, path, handler: fn as unknown as Handler });
    return this;
  }

  /**
   * Has `fn` serve every declared operation that has no handler of its own.
   *
   * @throws HttpServerConfigError when `fn` is not a function or there is a catchAll already.
   */
  catchAll(fn: Handler): this {
    requireFunction(fn, "catchAll");
    if (this.#catchAll !== undefined) {
      throw new HttpServerConfigError("there is a catchAll already");
    }
    this.#catchAll = fn;
    return this;
  }

  /**
   * Adds a check that `/livez` and `/readyz` run.
   *
   * @throws HttpServerConfigError when `name` is blank or already a check's, or `check` is not a function.
   */
  liveness(name: string, check: HealthCheck): this {
    return this.#addCheck(this.#liveness, name, check);
  }

  /**
   * Adds a check that `/readyz` runs.
   *
   * @throws HttpServerConfigError as {@link liveness} does.
   */
  readiness(name: string, check: HealthCheck): this {
    return this.#addCheck(this.#readiness, name, check);
  }

  #addCheck(checks: Map<string, HealthCheck>, name: string, check: HealthCheck): this {
    if (typeof name !== "string" || name.trim() === "") {
      throw new HttpServerConfigError("a health check needs a name");
    }
    requireFunction(check, `the health check ${JSON.stringify(name)}`);
    if (this.#liveness.has(name) || this.#readiness.has(name)) {
      throw new HttpServerConfigError(`there is a health check ${JSON.stringify(name)} already`);
    }
    checks.set(name, check);
    return this;
  }

  /** Sets the logger the server writes its records to. */
  logger(logger: Logger): this {
    this.#logger = logger;
    return this;
  }

  /** Sets what traces the requests. */
  tracing(tracing: Tracing): this {
    this.#tracing = tracing;
    return this;
  }

  /** @throws HttpServerStartupError listing every problem of the documents and of the handlers. */
  build(): HttpServer {
    const read = readDocuments(this.#documents);
    const problems = [...read.problems, ...checkHandlers(read, this.#handlers, this.#catchAll !== undefined)];
    if (problems.length > 0) {
      throw new HttpServerStartupError(problems);
    }
    return new HttpServer({
      operations: read.operations,
      handlers: new Map(this.#handlers.map(({ method, path, handler }) => [operationKey(method, path), handler])),
      catchAll: this.#catchAll,
      liveness: new Map(this.#liveness),
      readiness: new Map(this.#readiness),
      logger: this.#logger,
      tracing: this.#tracing,
    });
  }
}

function requireFunction(value: unknown, what: string): void {
  if (typeof value !== "function") {
    throw new HttpServerConfigError(`${what} must be a function`);
  }
}
