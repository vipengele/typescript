import { OpenApiRequestError, type OpenApiRequestErrorDetails } from "./errors";
import type { Method, ParameterStyle } from "./shape";

type Location = OpenApiRequestErrorDetails["location"];

/** The parameters of one Operation that are not in their location's default style, by location and name. */
export type ParameterStyles = {
  readonly [L in Location]?: { readonly [name: string]: ParameterStyle<L> | undefined } | undefined;
};

/** The values given for the parameters of each location, by name. */
export type ParameterValues = { readonly [L in Location]?: object | undefined };

/** A request's parameters as they are sent. */
export type WrittenParameters = {
  /** The filled path and the query string, relative to the base URL. */
  readonly url: string;
  /** The header parameters as name and value. */
  readonly headers: [name: string, value: string][];
};

/** A parameter value with its texts encoded for its location. */
type Parts =
  | { readonly kind: "primitive"; readonly text: string }
  | { readonly kind: "array"; readonly items: readonly string[] }
  | { readonly kind: "object"; readonly members: readonly (readonly [string, string])[] };

const DELIMITERS = { spaceDelimited: "%20", pipeDelimited: "|" } as const;

const PLACEHOLDER = /\{([^{}]*)\}/g;

/** A template up to its first `?` or `#` outside a placeholder, where URL parsing ends the path. */
const TEMPLATE_PATH = /^(?:\{[^{}]*\}|[^?#])*/;

/** A segment of a template's path. URL parsing reads `\` as `/`. */
const TEMPLATE_SEGMENT = /(?:\{[^{}]*\}|[^/\\])+/g;

/** An empty segment, or a dot segment as URL parsing reads one, where `%2e` is a dot. */
const UNROUTABLE_SEGMENT = /^(?:\.|%2e){0,2}$/i;

function isGiven(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** `values[name]` when `values` has it as its own, so that a name such as `constructor` reads nothing inherited. */
function own<Values extends object>(values: Values | undefined, name: string): Values[keyof Values] | undefined {
  return values !== undefined && Object.hasOwn(values, name) ? values[name as keyof Values] : undefined;
}

function textOf(value: unknown): string {
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
    case "bigint":
      return String(value);
    default:
      throw new TypeError("not a primitive");
  }
}

/** Whether `value` is a record of members, in this realm or another. A `Date`, a `Map` or a class instance is not. */
function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype: object | null = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * The parts of `value`, or `undefined` when there is nothing to write. `undefined` and `null` are left
 * out, as a value, an item or a member, and an array or object left with nothing counts as not given.
 * Throws for what no style writes: a nested array or object, or anything else that is not a primitive.
 */
function partsOf(value: unknown, encode: (text: string) => string): Parts | undefined {
  if (!isGiven(value)) {
    return undefined;
  }
  if (Array.isArray(value)) {
    const items = value.filter(isGiven).map((item) => encode(textOf(item)));
    return items.length === 0 ? undefined : { kind: "array", items };
  }
  if (isPlainObject(value)) {
    const members = Object.entries(value)
      .filter(([, member]) => isGiven(member))
      .map(([key, member]) => [encode(key), encode(textOf(member))] as const);
    return members.length === 0 ? undefined : { kind: "object", members };
  }
  return { kind: "primitive", text: encode(textOf(value)) };
}

/** The style `simple`, of a path or header parameter. */
function simple(parts: Parts, explode: boolean): string {
  switch (parts.kind) {
    case "primitive":
      return parts.text;
    case "array":
      return parts.items.join(",");
    case "object":
      return explode ? parts.members.map((member) => member.join("=")).join(",") : parts.members.flat().join(",");
  }
}

/** The name and value of each pair a query parameter writes. Throws where OpenAPI's style table has no entry. */
function queryPairs(name: string, parts: Parts, { style, explode }: ParameterStyle<"query">): readonly (readonly [string, string])[] {
  if (style === "form") {
    if (explode && parts.kind === "array") {
      return parts.items.map((item) => [name, item] as const);
    }
    if (explode && parts.kind === "object") {
      return parts.members;
    }
    return [[name, simple(parts, false)]];
  }
  if (style === "deepObject") {
    if (explode && parts.kind === "object") {
      return parts.members.map(([key, member]) => [`${name}[${key}]`, member] as const);
    }
  } else if (!explode && parts.kind !== "primitive") {
    const texts = parts.kind === "array" ? parts.items : parts.members.flat();
    return [[name, texts.join(DELIMITERS[style])]];
  }
  throw new TypeError("not defined for this style");
}

/**
 * Writes the parameters of one request as OpenAPI says: `simple` in the path and headers, `form` with
 * `explode` in the query, unless `styles` says otherwise. Path and query texts are percent-encoded,
 * header values are not.
 *
 * Throws an {@link OpenApiRequestError} for a missing path parameter, for a path segment holding a
 * parameter that fills to nothing or to a dot segment, which would change the route, for a value that
 * cannot be written or encoded, and for a query parameter writing a name that the template's query holds
 * or, from an object, that is another parameter's.
 */
export function writeParameters(method: Method, path: string, values: ParameterValues, styles?: ParameterStyles): WrittenParameters {
  // The error takes no cause: what an engine throws here quotes the value.
  const refusal = (location: Location, parameter: string) =>
    new OpenApiRequestError({ method: method.toUpperCase(), path, location, parameter });

  const attempt = <Result>(location: Location, parameter: string, write: () => Result): Result => {
    try {
      return write();
    } catch {
      throw refusal(location, parameter);
    }
  };

  const fill = (name: string): string =>
    attempt("path", name, () => {
      const parts = partsOf(own(values.path, name), encodeURIComponent);
      if (parts === undefined) {
        throw new TypeError("missing");
      }
      return simple(parts, own(styles?.path, name)?.explode ?? false);
    });

  // An encoded value holds no `/`, `\`, `?` or `#`, so the template's segments are the filled path's segments.
  const afterPath = path.replace(TEMPLATE_PATH, "");
  const filledPath = path.slice(0, path.length - afterPath.length).replace(TEMPLATE_SEGMENT, (segment) => {
    let first: string | undefined;
    const written = segment.replace(PLACEHOLDER, (_, name: string) => {
      first ??= name;
      return fill(name);
    });
    if (first !== undefined && UNROUTABLE_SEGMENT.test(written)) {
      throw refusal("path", first);
    }
    return written;
  });
  const filled = filledPath + afterPath.replace(PLACEHOLDER, (_, name: string) => fill(name));

  // What is sent ends before the fragment.
  const hash = filled.indexOf("#");
  const end = hash === -1 ? filled.length : hash;
  const sent = filled.slice(0, end);
  const mark = sent.indexOf("?");

  // A name is written once: by the template's query, or by one parameter. Only an object writes names
  // other than its parameter's, and one that is also another parameter's, given or not, lets the object's
  // source choose that parameter's value. Names are compared exactly, once decoded: a server that ignores
  // case or reads `owner[]` as `owner` can still take such a key for the parameter, which is the
  // application's to rule out.
  const taken = new Set(new URLSearchParams(mark === -1 ? "" : sent.slice(mark)).keys());
  const query = Object.entries(values.query ?? {}).flatMap(([name, value]) =>
    attempt("query", name, () => {
      const parts = partsOf(value, encodeURIComponent);
      if (parts === undefined) {
        return [];
      }
      const style = own(styles?.query, name) ?? { style: "form", explode: true };
      const pairs = queryPairs(encodeURIComponent(name), parts, style);
      for (const written of new Set(pairs.map(([written]) => decodeURIComponent(written)))) {
        if (taken.has(written) || (written !== name && Object.hasOwn(values.query as object, written))) {
          throw new TypeError("a name already spoken for");
        }
        taken.add(written);
      }
      return pairs.map((pair) => pair.join("="));
    }),
  );

  const headers: WrittenParameters["headers"] = [];
  for (const [name, value] of Object.entries(values.header ?? {})) {
    attempt("header", name, () => {
      const parts = partsOf(value, (text) => text);
      if (parts !== undefined) {
        const written = simple(parts, own(styles?.header, name)?.explode ?? false);
        // `Headers` is the judge of what a header holds, and throws for what it refuses.
        new Headers().set(name, written);
        headers.push([name, written]);
      }
    });
  }

  // The query goes before the template's fragment, which is never sent, and joins a query the template
  // holds. A bare `?` there is replaced.
  const head = sent.replace(/\?$/, "");
  const url = query.length === 0 ? filled : `${head}${head.includes("?") ? "&" : "?"}${query.join("&")}${filled.slice(end)}`;

  return { url, headers };
}
