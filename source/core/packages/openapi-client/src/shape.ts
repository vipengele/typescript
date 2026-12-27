/** The request methods an API Shape can declare, as OpenAPI spells them. */
export type Method = "get" | "put" | "post" | "patch" | "delete" | "head" | "options";

/** The type of each declared media type; empty when there is no content. */
export type MediaTypes = { readonly [mediaType: string]: unknown };

/** What one Operation takes and what it answers. A location without parameters, and a request without a body, is `{}`. */
export type OperationShape = {
  /** The path parameters by name. */
  readonly path: object;
  /** The query parameters by name; an optional one is an optional property. */
  readonly query: object;
  /** The header parameters by name; an optional one is an optional property. */
  readonly header: object;
  /** The request body by media type. */
  readonly body: MediaTypes;
  /** Whether a request without a body is refused. */
  readonly bodyRequired: boolean;
  /** The content of each answer by status: a number such as `200`, a range such as `"4XX"`, or `"default"`. */
  readonly answers: { readonly [status: number]: MediaTypes; readonly [range: `${number}XX`]: MediaTypes; readonly default?: MediaTypes };
};

/** What the types of a program say of an API: its Operations by path template, then by lower-case method. */
export type ApiShape = { readonly [path: string]: { readonly [M in Method]?: OperationShape } };

/** How OpenAPI writes a parameter of one location when it is not in the default style. */
export type ParameterStyle<Location extends "path" | "query" | "header" = "path" | "query" | "header"> = Location extends "query"
  ? { readonly style: "form" | "spaceDelimited" | "pipeDelimited" | "deepObject"; readonly explode: boolean }
  : { readonly explode: boolean };

/** The path templates of `Api` that declare the method `M`. */
export type PathsWith<Api extends ApiShape, M extends Method> = {
  [Path in keyof Api]: M extends keyof Api[Path] ? Path : never;
}[keyof Api];

/** The Operation of a path and a method. */
export type OperationAt<Api extends ApiShape, Path extends keyof Api, M extends Method> = Extract<
  M extends keyof Api[Path] ? Api[Path][M] : never,
  OperationShape
>;

/** `Values`, or `never` when it has no property: `{}` would accept any object. */
export type NonEmpty<Values> = [keyof Values] extends [never] ? never : Values;

type Digit = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

type StatusesOf<Hundreds extends number> = `${Hundreds}${Digit}${Digit}` extends infer Text
  ? Text extends `${infer Status extends number}`
    ? Status
    : never
  : never;

/** Every status a call names before it is returned. */
type NamedStatus = StatusesOf<3 | 4 | 5>;

type UsualSuccessStatus = 200 | 201 | 202 | 203 | 204 | 205 | 206;

/**
 * The successful statuses an Operation can answer: the exact ones it declares, with 200 to 206 beside
 * them under `2XX`, or 200 to 206 when it declares no exact one. `default` adds none to an exact one,
 * as it conventionally describes errors.
 */
export type SuccessStatus<Operation extends OperationShape> =
  | Extract<keyof Operation["answers"], StatusesOf<2>>
  | ("2XX" extends keyof Operation["answers"]
      ? UsualSuccessStatus
      : [Extract<keyof Operation["answers"], StatusesOf<2>>] extends [never]
        ? UsualSuccessStatus
        : never);

/** The statuses besides 2xx the document covers, exactly, by a range or by `default`. */
export type HandledStatus<Operation extends OperationShape> =
  | Extract<keyof Operation["answers"], NamedStatus>
  | ("default" extends keyof Operation["answers"] ? NamedStatus : never)
  | ("3XX" extends keyof Operation["answers"] ? StatusesOf<3> : never)
  | ("4XX" extends keyof Operation["answers"] ? StatusesOf<4> : never)
  | ("5XX" extends keyof Operation["answers"] ? StatusesOf<5> : never);

type RangeOf<Status extends number> = `${Status}` extends `${infer Hundreds}${Digit}${Digit}` ? `${Hundreds}XX` : never;

/**
 * The declared content of one status: its own, then its range's, then `default`'s. A status nothing
 * covers is JSON of an unknown type.
 */
export type ContentOf<Operation extends OperationShape, Status extends number> = Status extends keyof Operation["answers"]
  ? Operation["answers"][Status]
  : RangeOf<Status> extends keyof Operation["answers"]
    ? Operation["answers"][RangeOf<Status>]
    : "default" extends keyof Operation["answers"]
      ? Operation["answers"]["default"]
      : { readonly "application/json": unknown };

/** A media type in lower case, without its parameters. */
type Essence<MediaType extends string> = MediaType extends `${infer Type};${string}` ? Essence<Type> : Lowercase<Trimmed<MediaType>>;

type Trimmed<Text extends string> = Text extends `${infer Start} ` ? Trimmed<Start> : Text;

/** The members of `MediaType` that are JSON: `application/json` and every `+json` type. */
export type JsonMediaType<MediaType> = MediaType extends string
  ? Essence<MediaType> extends "application/json" | `${string}+json`
    ? MediaType
    : never
  : never;

/** The members of `MediaType` a JSON body can be declared under: the JSON ones, and the ranges that cover `application/json`. */
export type JsonCoveringMediaType<MediaType> =
  | JsonMediaType<MediaType>
  | (MediaType extends string ? (Essence<MediaType> extends "*/*" | "application/*" ? MediaType : never) : never);

/** The essences in `Range`: every one, those of one type, or that of a media type alone. */
type EssenceIn<Range extends string> =
  Essence<Range> extends "*/*" ? string : Essence<Range> extends `${infer Type}/*` ? `${Type}/${string}` : Essence<Range>;

/** The members of `MediaType` that share a media type with `Accepted`, where either can be a range. */
export type OverlappingMediaType<MediaType, Accepted extends string> = MediaType extends string
  ? Essence<MediaType> extends EssenceIn<Accepted>
    ? MediaType
    : Essence<Accepted> extends EssenceIn<MediaType>
      ? MediaType
      : never
  : never;

/** What a body that is not JSON is read as. */
export type NonJsonBody<MediaType extends string> = MediaType extends string
  ? Essence<MediaType> extends `text/${string}` | "application/xml" | `${string}+xml`
    ? string
    : Blob
  : never;

/** The media types of the content of each of `Status`. */
type MediaTypeOf<Operation extends OperationShape, Status extends number> = Status extends number
  ? keyof ContentOf<Operation, Status> & string
  : never;

/** The media types of the successful answers. */
export type SuccessMediaType<Operation extends OperationShape> = MediaTypeOf<Operation, SuccessStatus<Operation>>;

/** The members of `MediaType` that are an event stream, which has no end to read it to. */
type EventStreamMediaType<MediaType> = MediaType extends string
  ? Essence<MediaType> extends "text/event-stream"
    ? MediaType
    : never
  : never;

/** The declared media types, of any answer, that are neither JSON nor an event stream. */
export type NonJsonMediaType<Operation extends OperationShape> = {
  [Status in keyof Operation["answers"]]: Exclude<
    keyof Operation["answers"][Status] & string,
    JsonMediaType<keyof Operation["answers"][Status]> | EventStreamMediaType<keyof Operation["answers"][Status]>
  >;
}[keyof Operation["answers"]];
