import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import { type CorsOptions, type CorsPolicy, readCors, readHosts, readOrigins } from "./boundary";
import { decoratedOperations } from "./decorators";
import { checkHandlers, operationKey, readDocuments } from "./document";
import { HttpServerConfigError, HttpServerStartupError } from "./errors";
import type { Handler, HttpResponse, RequestShape } from "./handler";
import { type Authenticator, type Authorizer, readQueryKeys } from "./security";
import { HttpServer, type ServerDefinition } from "./server";

/**
 * A health check of the application: it fails by throwing or rejecting. `signal` is aborted once the
 * outcome of the run is settled, by the time limit too: a check that waits on something passes it on,
 * or a run that timed out keeps holding what it waits on.
 */
export type HealthCheck = (ctx: ExecutionContext, signal: AbortSignal) => void | Promise<void>;

/** How the server runs one health check. */
export type HealthCheckOptions = {
  /** For how many milliseconds after a run settles its outcome answers further probes: 1000 by default. */
  readonly reuseMs?: number;
};

/** A health check as a built server holds it. */
export type RegisteredHealthCheck = { readonly check: HealthCheck; readonly reuseMs: number };

const DEFAULT_REUSE_MS = 1000;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_BODY_TIMEOUT_MS = 30_000;

/** The longest delay of a timer: a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Text of visible ASCII and spaces that does not begin with one, which every runtime takes as a header. */
const HEADER_VALUE = /^[!-~][ -~]*$/;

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
  #authenticator: Authenticator | undefined;
  #authorizer: Authorizer | undefined;
  readonly #liveness = new Map<string, RegisteredHealthCheck>();
  readonly #readiness = new Map<string, RegisteredHealthCheck>();
  #logger: Logger | undefined;
  #tracing: Tracing | undefined;
  #maxBodyBytes = DEFAULT_MAX_BODY_BYTES;
  #bodyTimeoutMs = DEFAULT_BODY_TIMEOUT_MS;
  #requireBounds = true;
  readonly #allowedHosts = new Set<string>();
  readonly #allowedOrigins = new Set<string>();
  #cors: CorsPolicy | undefined;
  #cacheControl = "no-store";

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
   * Has `authenticator` say who the caller of a request is. With one, an undeclared path or method is a 401 to
   * a caller without valid credentials, whether or not an operation is secured. Without one, every operation
   * with security in effect answers 401.
   *
   * @throws HttpServerConfigError when `authenticator` has no `authenticate` function, its `challenge` is
   * blank or no header value, or there is an authenticator already.
   */
  authenticator(authenticator: Authenticator): this {
    requireFunction(authenticator?.authenticate, "the authenticate of an authenticator");
    if (typeof authenticator.challenge !== "string" || !HEADER_VALUE.test(authenticator.challenge)) {
      throw new HttpServerConfigError("the challenge of an authenticator must be the value of a WWW-Authenticate header");
    }
    if (this.#authenticator !== undefined) {
      throw new HttpServerConfigError("there is an authenticator already");
    }
    this.#authenticator = authenticator;
    return this;
  }

  /**
   * Has `fn` say whether an authenticated caller may run an operation with security in effect. Without one,
   * every such operation answers 401.
   *
   * @throws HttpServerConfigError when `fn` is not a function or there is an authorizer already.
   */
  authorizer(fn: Authorizer): this {
    requireFunction(fn, "authorizer");
    if (this.#authorizer !== undefined) {
      throw new HttpServerConfigError("there is an authorizer already");
    }
    this.#authorizer = fn;
    return this;
  }

  /**
   * Adds a check that decides the answers of `/livez` and `/readyz`. However many probes arrive, the
   * server has at most one run of it inside the 2 second time limit, and reuses the outcome for
   * `options.reuseMs`.
   *
   * @throws HttpServerConfigError when `name` is blank or already a check's, `check` is not a function,
   * or `reuseMs` is given and is not a finite number above 0.
   */
  liveness(name: string, check: HealthCheck, options?: HealthCheckOptions): this {
    return this.#addCheck(this.#liveness, name, check, options);
  }

  /**
   * Adds a check that decides the answer of `/readyz` alone, run as one of {@link liveness} is.
   *
   * @throws HttpServerConfigError as {@link liveness} does.
   */
  readiness(name: string, check: HealthCheck, options?: HealthCheckOptions): this {
    return this.#addCheck(this.#readiness, name, check, options);
  }

  #addCheck(
    checks: Map<string, RegisteredHealthCheck>,
    name: string,
    check: HealthCheck,
    { reuseMs = DEFAULT_REUSE_MS }: HealthCheckOptions = {},
  ): this {
    if (typeof name !== "string" || name.trim() === "") {
      throw new HttpServerConfigError("a health check needs a name");
    }
    requireFunction(check, `the health check ${JSON.stringify(name)}`);
    if (this.#liveness.has(name) || this.#readiness.has(name)) {
      throw new HttpServerConfigError(`there is a health check ${JSON.stringify(name)} already`);
    }
    if (!Number.isFinite(reuseMs) || reuseMs <= 0) {
      throw new HttpServerConfigError(`the reuseMs of the health check ${JSON.stringify(name)} must be a finite number above 0`);
    }
    checks.set(name, { check, reuseMs });
    return this;
  }

  /**
   * Sets the largest request body, in bytes: 1 MiB (1048576) unless set. A larger one is refused with a 413.
   *
   * @throws HttpServerConfigError when `bytes` is not a positive safe integer.
   */
  maxBodyBytes(bytes: number): this {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new HttpServerConfigError("maxBodyBytes must be a positive safe integer");
    }
    this.#maxBodyBytes = bytes;
    return this;
  }

  /**
   * Sets how long a request body may take to arrive whole, its first byte included, in milliseconds: 30 seconds
   * (30000) unless set. A slower one is refused with a 408.
   *
   * @throws HttpServerConfigError when `ms` is not a positive integer of at most 2147483647.
   */
  bodyTimeoutMs(ms: number): this {
    if (!Number.isInteger(ms) || ms <= 0 || ms > MAX_TIMER_MS) {
      throw new HttpServerConfigError(`bodyTimeoutMs must be a positive integer of at most ${MAX_TIMER_MS}`);
    }
    this.#bodyTimeoutMs = ms;
    return this;
  }

  /**
   * Has `build` accept a string without a `maxLength` and an array without a `maxItems` in the parameters and
   * JSON bodies a caller sends. Only `maxBodyBytes` and the host then bound them.
   */
  allowUnboundedSchemas(): this {
    this.#requireBounds = false;
    return this;
  }

  /**
   * Adds hosts the server is reached by, such as `api.example`. A request for any other is refused with a 421, but
   * for `localhost` and IP literals, which are served on every port. A host without a port is served on every port,
   * and one with a port only when the request names that port, which a browser leaves out when it is the default
   * one. There are no wildcards.
   *
   * @throws HttpServerConfigError when one is not a name with or without a port.
   */
  allowedHosts(...hosts: string[]): this {
    for (const host of readHosts(hosts)) {
      this.#allowedHosts.add(host);
    }
    return this;
  }

  /**
   * Adds origins whose pages may send requests, such as `https://app.example`. A request with any other `Origin` is
   * refused with a 403, and one without an `Origin` is served. The server's own origin has to be added too when its
   * own pages send requests. An origin is compared whole, ignoring case; there are no wildcards. The pages of
   * another origin than the server's can read an answer only with {@link cors}.
   *
   * @throws HttpServerConfigError when one is not an origin as a browser sends it, as `null` and `*` are not.
   */
  allowedOrigins(...origins: string[]): this {
    for (const origin of readOrigins(origins)) {
      this.#allowedOrigins.add(origin);
    }
    return this;
  }

  /**
   * Has the pages of every allowed origin read the answers, and answers their preflights with a 204, for any path and
   * without credentials. Without it no answer says anything of CORS. A second call replaces the options.
   *
   * @throws HttpServerConfigError when `methods` is empty, a list holds `*` or what is no name, or `maxAgeSeconds` is
   * not a safe integer of 0 or more.
   */
  cors(options: CorsOptions): this {
    this.#cors = readCors(options);
    return this;
  }

  /**
   * Sets the `Cache-Control` of the responses with a status below 400 that an open operation's handler gives none:
   * `no-store` unless set. An error the handler answers gets `no-store`, since a shared cache could go on serving
   * it, and so does a secured operation's response, since a shared cache could give one caller's answer to another.
   * A `Cache-Control` of the handler's own wins over both. The value applies to neither refusals, preflights nor the
   * health endpoints: these have `no-store`, a refusal unless its own `headers` give a `Cache-Control`, which a
   * refusal with a 3xx status does not send.
   *
   * @throws HttpServerConfigError when `value` is blank or no header value.
   */
  cacheControl(value: string): this {
    if (typeof value !== "string" || !HEADER_VALUE.test(value)) {
      throw new HttpServerConfigError("cacheControl must be the value of a Cache-Control header");
    }
    this.#cacheControl = value;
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

  /**
   * @throws HttpServerStartupError listing every problem of the documents and of the handlers.
   * @throws HttpServerConfigError when there is {@link cors} and no allowed origin.
   */
  build(): HttpServer {
    if (this.#cors !== undefined && this.#allowedOrigins.size === 0) {
      throw new HttpServerConfigError("cors needs an allowed origin");
    }
    const read = readDocuments(this.#documents, { requireBounds: this.#requireBounds });
    const problems = [...read.problems, ...checkHandlers(read, this.#handlers, this.#catchAll !== undefined)];
    if (problems.length > 0) {
      throw new HttpServerStartupError(problems);
    }
    const definition: ServerDefinition = {
      operations: read.operations,
      handlers: new Map(this.#handlers.map(({ method, path, handler }) => [operationKey(method, path), handler])),
      catchAll: this.#catchAll,
      liveness: new Map(this.#liveness),
      readiness: new Map(this.#readiness),
      logger: this.#logger,
      tracing: this.#tracing,
      schemas: read.schemas,
      maxBodyBytes: this.#maxBodyBytes,
      bodyTimeoutMs: this.#bodyTimeoutMs,
      authenticator: this.#authenticator,
      authorizer: this.#authorizer,
      queryKeys: readQueryKeys(this.#documents, read.operations),
      allowedHosts: new Set(this.#allowedHosts),
      allowedOrigins: new Set(this.#allowedOrigins),
      cors: this.#cors,
      cacheControl: this.#cacheControl,
    };
    return new HttpServer(definition);
  }
}

function requireFunction(value: unknown, what: string): void {
  if (typeof value !== "function") {
    throw new HttpServerConfigError(`${what} must be a function`);
  }
}
