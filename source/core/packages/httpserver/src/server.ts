import type { Logger } from "@vipengele/ts-core-observability/logger";
import type { CorsPolicy } from "./boundary";
import { HttpServerBuilder, type RegisteredHealthCheck, type Tracing } from "./builder";
import type { CompiledSchemas, DeclaredOperation } from "./document";
import type { Handler } from "./handler";
import { createPipeline, type ServerRequest } from "./pipeline";
import type { Authenticator, Authorizer, QueryKeys } from "./security";

/** Everything a built server serves. It never changes. */
export type ServerDefinition = {
  /** The operations of the documents. */
  readonly operations: readonly DeclaredOperation[];
  /** The handlers by `operationKey` of method and path; an operation without one is served by `catchAll`. */
  readonly handlers: ReadonlyMap<string, Handler>;
  readonly catchAll: Handler | undefined;
  /** The checks by name. No name is in both. */
  readonly liveness: ReadonlyMap<string, RegisteredHealthCheck>;
  readonly readiness: ReadonlyMap<string, RegisteredHealthCheck>;
  readonly logger: Logger | undefined;
  readonly tracing: Tracing | undefined;
  /** The compiled schemas of each document, by the index an operation has of its own. */
  readonly schemas: readonly CompiledSchemas[];
  /** The largest request body, in bytes. */
  readonly maxBodyBytes: number;
  /** How long a request body may take to arrive whole, in milliseconds. */
  readonly bodyTimeoutMs: number;
  readonly authenticator: Authenticator | undefined;
  readonly authorizer: Authorizer | undefined;
  readonly queryKeys: QueryKeys;
  /** The hosts served beside `localhost` and IP literals, in lower case, each with or without a port. */
  readonly allowedHosts: ReadonlySet<string>;
  /** The origins served, in lower case. */
  readonly allowedOrigins: ReadonlySet<string>;
  /** What CORS grants the allowed origins, of which there is one at least, or `undefined` when it is off. */
  readonly cors: CorsPolicy | undefined;
  /** The `Cache-Control` of an open operation's response with a status below 400 that has none of its own. */
  readonly cacheControl: string;
};

/** Serves the operations of OpenAPI 3.1 documents. */
export class HttpServer {
  /** Framework-internal: what the request pipeline reads. */
  readonly definition: ServerDefinition;

  readonly #answer: (request: ServerRequest) => Promise<Response>;

  /** Framework-internal: a server comes from {@link HttpServerBuilder.build}. */
  constructor(definition: ServerDefinition) {
    this.definition = Object.freeze(definition);
    this.#answer = createPipeline(this.definition);
  }

  /** Answers a request, as a host adapter does. A failure is a response; only a throwing `Tracing` rejects. */
  handle(request: ServerRequest): Promise<Response> {
    return this.#answer(request);
  }

  static builder(): HttpServerBuilder {
    return new HttpServerBuilder();
  }
}
