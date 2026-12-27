import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { HttpBody } from "@vipengele/ts-core-http";
import type {
  ApiShape,
  ContentOf,
  HandledStatus,
  JsonMediaType,
  Method,
  NonEmpty,
  NonJsonBody,
  NonJsonMediaType,
  OperationAt,
  OperationShape,
  ParameterStyle,
  PathsWith,
  SuccessMediaType,
  SuccessStatus,
} from "./shape";

/** A part of a request that `send` can be waiting for. */
type Part = "path" | "query" | "header" | "body" | "accept";

/** The parts `Operation` cannot be sent without. */
type RequiredPart<Operation extends OperationShape> =
  | ([keyof Operation["path"]] extends [never] ? never : "path")
  | (Record<never, never> extends Operation["query"] ? never : "query")
  | (Record<never, never> extends Operation["header"] ? never : "header")
  | (Operation["bodyRequired"] extends false ? never : "body")
  | ([SuccessMediaType<Operation>] extends [never]
      ? never
      : [JsonMediaType<SuccessMediaType<Operation>>] extends [never]
        ? "accept"
        : never);

/**
 * The arguments `body` takes, one tuple per declared media type. A union of tuples ties each value
 * to its own media type, where a type parameter would accept a mismatch for a union of media types.
 */
type BodyArguments<Operation extends OperationShape> = {
  [MediaType in keyof Operation["body"] & string]: MediaType extends "application/json"
    ? [value: Operation["body"][MediaType] | (Operation["bodyRequired"] extends false ? undefined : never)]
    : [value: [JsonMediaType<MediaType>] extends [never] ? HttpBody : Operation["body"][MediaType], mediaType: MediaType];
}[keyof Operation["body"] & string];

/** The JSON body of `Content`, or `never` when it declares none. */
type JsonBodyOf<Content> = Content[JsonMediaType<keyof Content> & keyof Content];

/** The body of `Content` read as `Accepted`, or `never` when it does not declare that media type. */
type AcceptedBodyOf<Content, Accepted extends string> = Accepted extends keyof Content ? NonJsonBody<Accepted> : never;

/**
 * What the body of an answer is read as, or `never` when the call cannot return that answer because
 * it reads none of the declared media types. A 304 has no body, whatever a range or `default` declares.
 */
type BodyOf<Operation extends OperationShape, Status extends number, Accepted extends string> = Status extends 304
  ? undefined
  : [keyof ContentOf<Operation, Status>] extends [never]
    ? undefined
    : [Accepted] extends [never]
      ? JsonBodyOf<ContentOf<Operation, Status>>
      : Status extends SuccessStatus<Operation>
        ? AcceptedBodyOf<ContentOf<Operation, Status>, Accepted>
        : AcceptedBodyOf<ContentOf<Operation, Status>, Accepted> | JsonBodyOf<ContentOf<Operation, Status>>;

/**
 * What a call of `Operation` returns: one member per status, so comparing `status` narrows `body`.
 * The types come from the document, and nothing checks the answer against them.
 *
 * `Handled` holds the statuses given to `handle`, and `Accepted` the media type given to `accept`.
 */
export type OpenApiAnswer<Operation extends OperationShape, Handled extends number = never, Accepted extends string = never> = {
  [Status in SuccessStatus<Operation> | Handled]: [BodyOf<Operation, Status, Accepted>] extends [never]
    ? never
    : {
        /** The response status code. */
        readonly status: Status;
        /** The response headers. */
        readonly headers: Headers;
        /** The body, `undefined` when the answer has none. */
        readonly body: BodyOf<Operation, Status, Accepted>;
      };
}[SuccessStatus<Operation> | Handled];

/**
 * One call of `Operation`, built up step by step and sent by `send`.
 *
 * Immutable: every step returns a new request and leaves this one unchanged. `Given` holds the parts
 * already given, `Handled` the statuses named, and `Accepted` the media type expected instead of JSON.
 */
export interface OpenApiRequest<
  Operation extends OperationShape,
  Given extends Part = never,
  Handled extends number = never,
  Accepted extends string = never,
> {
  /** Gives every path parameter, replacing any given before. */
  path(values: NonEmpty<Operation["path"]>): OpenApiRequest<Operation, Given | "path", Handled, Accepted>;
  /** Gives the query parameters, replacing any given before. */
  query(values: NonEmpty<Operation["query"]>): OpenApiRequest<Operation, Given | "query", Handled, Accepted>;
  /** Gives the header parameters, replacing any given before. */
  header(values: NonEmpty<Operation["header"]>): OpenApiRequest<Operation, Given | "header", Handled, Accepted>;
  /**
   * Gives the body, replacing any given before: the value alone for `application/json`, or a value and
   * another declared media type. A `+json` type takes its declared value, and any other what the HTTP
   * client sends as it is. `undefined` sends no body, where the document makes it optional.
   */
  body(...body: BodyArguments<Operation>): OpenApiRequest<Operation, Given | "body", Handled, Accepted>;
  /**
   * Names the statuses besides 2xx that `send` returns, replacing any named before. `send` rejects for
   * every other.
   */
  handle<Status extends HandledStatus<Operation> = never>(...statuses: Status[]): OpenApiRequest<Operation, Given, Status, Accepted>;
  /** Expects a declared answer that is not JSON, by its media type as the document writes it. */
  accept<MediaType extends NonJsonMediaType<Operation>>(
    mediaType: MediaType,
  ): OpenApiRequest<Operation, Given | "accept", Handled, MediaType>;
  /** Sets the signal that aborts the request. */
  signal(signal: AbortSignal): OpenApiRequest<Operation, Given, Handled, Accepted>;
  /** Sets a value in the attributes every filter of the HTTP client sees. */
  attribute(key: string | symbol, value: unknown): OpenApiRequest<Operation, Given, Handled, Accepted>;
  /**
   * Sends the request and resolves with its Answer. Callable once every required part is given; until
   * then its type names the parts that are missing.
   */
  readonly send: [Exclude<RequiredPart<Operation>, Given>] extends [never]
    ? (ctx: ExecutionContext) => Promise<OpenApiAnswer<Operation, Handled, Accepted>>
    : { readonly missing: Exclude<RequiredPart<Operation>, Given> };
}

/** `Operation` as `HEAD` answers it: no answer has a body, whatever content the document declares. */
type WithoutContent<Operation extends OperationShape> = {
  readonly [Member in keyof OperationShape]: Member extends "answers"
    ? { readonly [Status in keyof Operation["answers"]]: Record<never, never> }
    : Operation[Member];
};

/** Starts a request of one method. A union of paths gives a union of requests, so each step takes only what suits them all. */
type Start<Api extends ApiShape, M extends Method> = <Path extends PathsWith<Api, M>>(
  path: Path,
) => {
  [P in Path]: OpenApiRequest<M extends "head" ? WithoutContent<OperationAt<Api, P, M>> : OperationAt<Api, P, M>>;
}[Path];

/** Calls the Operations of `Api`. Each method accepts only the path templates that declare it. */
export interface OpenApiClient<Api extends ApiShape> {
  /** Starts a `GET` request. */
  readonly get: Start<Api, "get">;
  /** Starts a `PUT` request. */
  readonly put: Start<Api, "put">;
  /** Starts a `POST` request. */
  readonly post: Start<Api, "post">;
  /** Starts a `PATCH` request. */
  readonly patch: Start<Api, "patch">;
  /** Starts a `DELETE` request. */
  readonly delete: Start<Api, "delete">;
  /** Starts a `HEAD` request. */
  readonly head: Start<Api, "head">;
  /** Starts an `OPTIONS` request. */
  readonly options: Start<Api, "options">;
}

/** The styles of the parameters of one location, or `never` when it has none: `{}` would accept any name. */
type StylesOf<Parameters, Location extends "path" | "query" | "header"> = [keyof Parameters] extends [never]
  ? never
  : { readonly [Name in keyof Parameters]?: ParameterStyle<Location> };

/** The styles of one Operation's parameters, by location. */
type OperationStyles<Operation extends OperationShape> = {
  readonly path?: StylesOf<Operation["path"], "path">;
  readonly query?: StylesOf<Operation["query"], "query">;
  readonly header?: StylesOf<Operation["header"], "header">;
};

/** Every Operation of `Api`, written such as `"GET /things"`. */
type OperationName<Api extends ApiShape> = {
  [M in Method]: `${Uppercase<M>} ${PathsWith<Api, M> & string}`;
}[Method];

/** How a client writes its requests. */
export interface OpenApiClientOptions<Api extends ApiShape> {
  /**
   * The parameters the document does not leave in OpenAPI's default style, keyed such as
   * `"GET /things"`, then by location, then by name. The types do not carry a parameter's style, so an
   * exception that is not stated here goes unnoticed.
   */
  readonly styles?: {
    readonly [Name in OperationName<Api>]?: Name extends `${infer M} ${infer Path}`
      ? OperationStyles<OperationAt<Api, Path, Extract<Lowercase<M>, Method>>>
      : never;
  };
}
