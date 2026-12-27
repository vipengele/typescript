import type { Method } from "./shape";

/** The type of a property, or `never` when it is missing or marked absent with `?: never`. */
type Declared<Holder, Key> = Key extends keyof Holder ? Exclude<Holder[Key], undefined> : never;

/** `Values`, or `{}` for what is absent. */
type OrEmpty<Values> = [Values] extends [never] ? Record<never, never> : Values;

type Parameters<Operation, Location extends string> = OrEmpty<Declared<Declared<Operation, "parameters">, Location>>;

/** OpenAPI ignores a header parameter of one of these names. */
type IgnoredHeader = "accept" | "content-type" | "authorization";

type WithoutIgnoredHeaders<Headers> = {
  [Name in keyof Headers as Lowercase<`${Name & (string | number)}`> extends IgnoredHeader ? never : Name]: Headers[Name];
};

/** Whether `Operation` has a request body and a request may not leave it out. */
type BodyRequired<Operation> = [Declared<Operation, "requestBody">] extends [never]
  ? false
  : Operation extends { requestBody: unknown }
    ? true
    : false;

type Operation<Generated> = {
  readonly path: Parameters<Generated, "path">;
  readonly query: Parameters<Generated, "query">;
  readonly header: WithoutIgnoredHeaders<Parameters<Generated, "header">>;
  readonly body: OrEmpty<Declared<Declared<Generated, "requestBody">, "content">>;
  readonly bodyRequired: BodyRequired<Generated>;
  readonly answers: {
    readonly [Status in keyof Declared<Generated, "responses">]: OrEmpty<Declared<Declared<Generated, "responses">[Status], "content">>;
  };
};

/**
 * The API Shape of `Paths`, the `paths` type openapi-typescript 7 writes for a document.
 *
 * Header parameters named `Accept`, `Content-Type` or `Authorization`, in any case, are left out, as
 * OpenAPI ignores them. Cookie parameters and the method `TRACE` are left out too.
 */
export type FromOpenApiTypescript<Paths extends object> = {
  readonly [Path in keyof Paths & string]: {
    readonly [M in keyof Paths[Path] as M extends Method ? ([Declared<Paths[Path], M>] extends [never] ? never : M) : never]: Operation<
      Declared<Paths[Path], M>
    >;
  };
};
