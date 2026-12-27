import type { DeclaredOperation } from "../document";
import { decodePath, escapePath, isEscapedWell } from "./target";

/** What a declared path holds for a request. */
export type Match = {
  /** `undefined` when the path does not declare the method. */
  readonly operation: DeclaredOperation | undefined;
  /** The decoded path parameters of `operation` by name. */
  readonly params: Readonly<Record<string, string>>;
  /** The methods of the path, sorted. */
  readonly allow: readonly string[];
};

/** Returns what the declared path matching `path` holds for `method`, or `undefined` when no declared path matches. */
export type Matcher = (method: string, path: string) => Match | undefined;

type Route = {
  /** Each segment of the path as the literal text around its parameters. */
  readonly segments: readonly (readonly string[])[];
  readonly methods: Map<string, DeclaredOperation>;
};

/**
 * Matches the path of a request, as sent, segment by segment. Of the paths that match, the one with
 * more literal text at the first segment where they differ wins, and only that one is asked for the
 * method. `HEAD` is served by `GET` where the path does not declare it.
 */
export function createMatcher(operations: readonly DeclaredOperation[]): Matcher {
  const shapes = new Map<string, Route>();
  for (const operation of operations) {
    const { shape } = operation.template;
    let route = shapes.get(shape);
    if (route === undefined) {
      route = { segments: shape.split("/").map((segment) => segment.split("{}")), methods: new Map() };
      shapes.set(shape, route);
    }
    route.methods.set(operation.method, operation);
  }
  const routes = [...shapes.values()].sort(byPrecedence).map((route) => {
    const get = route.methods.get("GET");
    if (get !== undefined && !route.methods.has("HEAD")) {
      route.methods.set("HEAD", get);
    }
    return { ...route, allow: [...route.methods.keys()].sort() };
  });

  return (method, path) => {
    const sent = escapePath(path).split("/");
    for (const { segments, methods, allow } of routes) {
      const values = matchPath(segments, sent);
      if (values === undefined) {
        continue;
      }
      // Literal text beside a parameter can cut an escape in two, which leaves no value to decode.
      if (!values.every(isEscapedWell)) {
        return undefined;
      }
      const operation = methods.get(method);
      // `fromEntries` defines own properties, so a parameter may be named `__proto__`.
      const params = Object.fromEntries(operation?.template.names.map((name, i) => [name, decodePath(values[i] as string)]) ?? []);
      return { operation, params, allow };
    }
    return undefined;
  };
}

function byPrecedence(a: Route, b: Route): number {
  for (const [i, x] of a.segments.entries()) {
    const y = b.segments[i];
    if (y === undefined) {
      return 1;
    }
    const order = y.join("").length - x.join("").length || compareText(x.join("{}"), y.join("{}"));
    if (order !== 0) {
      return order;
    }
  }
  return -1;
}

// The order of code units, which is the same in every locale.
function compareText(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}

/** The values of the parameters when every segment matches. */
function matchPath(segments: Route["segments"], sent: readonly string[]): string[] | undefined {
  if (segments.length !== sent.length) {
    return undefined;
  }
  const values: string[] = [];
  for (const [i, literals] of segments.entries()) {
    const found = matchSegment(literals, sent[i] as string);
    if (found === undefined) {
      return undefined;
    }
    values.push(...found);
  }
  return values;
}

// A parameter holds at least one character, and an earlier one takes as much as it can. Placing each
// literal as late as it goes, from the last, finds that in linear time, where a regular expression
// backtracks over what the client sent.
function matchSegment(literals: readonly string[], text: string): string[] | undefined {
  const [first, ...rest] = literals as [string, ...string[]];
  const last = rest.pop();
  if (last === undefined) {
    return text === first ? [] : undefined;
  }
  if (!text.startsWith(first) || !text.endsWith(last)) {
    return undefined;
  }
  const values: string[] = [];
  let end = text.length - last.length;
  for (const literal of rest.reverse()) {
    const at = text.lastIndexOf(literal, end - 1 - literal.length);
    if (at < 0 || at + literal.length >= end) {
      return undefined;
    }
    values.unshift(text.slice(at + literal.length, end));
    end = at;
  }
  if (end <= first.length) {
    return undefined;
  }
  values.unshift(text.slice(first.length, end));
  return values;
}
