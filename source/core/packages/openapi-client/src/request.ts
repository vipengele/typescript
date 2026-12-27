import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { HttpBody, HttpClient, RequestBuilder } from "@vipengele/ts-core-http";
import { isJsonMediaType, readAnswer } from "./answer";
import { type ParameterStyles, type ParameterValues, writeParameters } from "./parameters";
import type {
  ApiShape,
  ContentOf,
  HandledStatus,
  JsonCoveringMediaType,
  JsonMediaType,
  MediaRange,
  MediaTypeIn,
  Method,
  NonEmpty,
  NonJsonBody,
  NonJsonMediaType,
  OperationAt,
  OperationShape,
  OverlappingMediaType,
  ParameterStyle,
  PathsWith,
  RangeBody,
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
 * The arguments `body` takes, one tuple per media type declared exactly. A union of tuples ties each value
 * to its own media type, where a type parameter would accept a mismatch for a union of media types.
 */
type BodyArguments<Operation extends OperationShape> = {
  [MediaType in ExactMediaType<Operation>]: MediaType extends "application/json"
    ? [value: Operation["body"][MediaType] | (Operation["bodyRequired"] extends false ? undefined : never)]
    : [value: [JsonMediaType<MediaType>] extends [never] ? HttpBody : Operation["body"][MediaType], mediaType: MediaType];
}[ExactMediaType<Operation>];

/** The media types the body of `Operation` is declared under that are not a range. */
type ExactMediaType<Operation extends OperationShape> = Exclude<keyof Operation["body"] & string, MediaRange<keyof Operation["body"]>>;

/**
 * The call `body` also takes where the document declares a range: a value and the concrete media type.
 * It is apart from {@link BodyArguments} because its type parameter would keep a request for a union of
 * paths from taking a body, and only here is one needed, to tell a JSON type in a range from any other.
 */
type RangeBodyStep<Operation extends OperationShape, Next> = [MediaRange<keyof Operation["body"]>] extends [never]
  ? unknown
  : <MediaType extends MediaTypeIn<MediaRange<keyof Operation["body"]> & string>>(
      value: RangeBody<Operation["body"], MediaType, HttpBody>,
      mediaType: MediaType,
    ) => Next;

/** The declared values of `Content` that a parsed JSON body can have, or `never` when none of its media types covers JSON. */
type JsonBodyOf<Content> = Content[JsonCoveringMediaType<keyof Content> & keyof Content];

/** What a body read as `Accepted` is, or `never` when none of the declared `MediaTypes` overlaps it. */
type AcceptedBodyOf<MediaTypes, Accepted extends string> = Accepted extends string
  ? [OverlappingMediaType<MediaTypes, Accepted>] extends [never]
    ? never
    : NonJsonBody<Accepted>
  : never;

/**
 * What the body of an answer is read as, or `never` when the call cannot return that answer because
 * it reads none of the declared media types. This restates the rule of `readAnswer`: JSON is parsed
 * without `accept`, and for a refusal whatever is accepted. A 204, 205 or 304 has no body, whatever
 * the document, a range or `default` declares.
 */
type BodyOf<Operation extends OperationShape, Status extends number, Accepted extends string> = Status extends 204 | 205 | 304
  ? undefined
  : [keyof ContentOf<Operation, Status>] extends [never]
    ? undefined
    : [Accepted] extends [never]
      ? JsonBodyOf<ContentOf<Operation, Status>>
      : Status extends SuccessStatus<Operation>
        ? AcceptedBodyOf<keyof ContentOf<Operation, Status>, Accepted>
        :
            | JsonBodyOf<ContentOf<Operation, Status>>
            | AcceptedBodyOf<Exclude<keyof ContentOf<Operation, Status>, JsonMediaType<keyof ContentOf<Operation, Status>>>, Accepted>;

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
   *
   * Under a declared range, such as `image/*`, give the concrete media type, such as `image/png`: it is
   * sent as the `Content-Type`. A JSON one takes the declared value of the narrowest range it is in, and
   * one known only at run time, such as `image/${string}`, takes a `Blob`.
   */
  readonly body: ((...body: BodyArguments<Operation>) => OpenApiRequest<Operation, Given | "body", Handled, Accepted>) &
    RangeBodyStep<Operation, OpenApiRequest<Operation, Given | "body", Handled, Accepted>>;
  /**
   * Names the statuses besides 2xx that `send` returns, replacing any named before. `send` rejects for
   * every other, and for a named one whose non-empty body is in a media type the call does not read. A redirect
   * that `fetch` follows never reaches it.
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

/** What a request holds until it is sent. Never changed: each step copies it. */
type RequestState = {
  readonly http: HttpClient;
  readonly method: Method;
  /** The path template. */
  readonly path: string;
  readonly styles: ParameterStyles | undefined;
  readonly values: ParameterValues;
  readonly body?: { readonly value: unknown; readonly mediaType: string } | undefined;
  readonly handled: readonly number[];
  readonly accepted?: string;
  readonly signal?: AbortSignal;
  readonly attributes: readonly (readonly [key: string | symbol, value: unknown])[];
};

/**
 * A `FormData` body gets no `Content-Type` from here: the runtime writes it, with the boundary. A `Blob` is
 * sent as it is under any media type, a JSON one included, as `JSON.stringify` would make it `{}`.
 */
function withBody(builder: RequestBuilder, { value, mediaType }: NonNullable<RequestState["body"]>): RequestBuilder {
  const typed = value instanceof FormData ? builder : builder.header("content-type", mediaType);
  return isJsonMediaType(mediaType) && !(value instanceof Blob) ? typed.jsonBody(value) : typed.body(value as HttpBody);
}

/** Writes the request, sends it through the HTTP client and reads its Answer. Every failure rejects. */
async function send(state: RequestState, ctx: ExecutionContext) {
  const { http, method, path, styles, values, body, accepted, signal, attributes } = state;
  // `request` quotes a URL it cannot resolve, so the template is resolved before any value is written.
  http.request(method, path);
  const { url, headers } = writeParameters(method, path, values, styles);
  let builder = http.request(method, url);
  for (const [name, value] of headers) {
    builder = builder.header(name, value);
  }
  builder = builder.header(
    "accept",
    accepted === undefined
      ? "application/json, application/problem+json, */*;q=0.1"
      : `${accepted}, application/json;q=0.9, application/problem+json;q=0.9`,
  );
  if (body !== undefined) {
    builder = withBody(builder, body);
  }
  if (signal !== undefined) {
    builder = builder.signal(signal);
  }
  for (const [key, value] of attributes) {
    builder = builder.attribute(key, value);
  }
  return readAnswer(await builder.exchange(ctx), state);
}

/**
 * The runtime of an {@link OpenApiRequest}. It is one object for every Operation, so its type is
 * `unknown` here and the client states what it is.
 */
export function createRequest(state: RequestState): unknown {
  const next = (changes: Partial<RequestState>) => createRequest({ ...state, ...changes });
  return {
    path: (path: object) => next({ values: { ...state.values, path } }),
    query: (query: object) => next({ values: { ...state.values, query } }),
    header: (header: object) => next({ values: { ...state.values, header } }),
    body: (value: unknown, mediaType = "application/json") => next({ body: value === undefined ? undefined : { value, mediaType } }),
    handle: (...handled: number[]) => next({ handled }),
    accept: (accepted: string) => next({ accepted }),
    signal: (signal: AbortSignal) => next({ signal }),
    attribute: (key: string | symbol, value: unknown) => next({ attributes: [...state.attributes, [key, value]] }),
    send: (ctx: ExecutionContext) => send(state, ctx),
  };
}
