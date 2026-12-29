import { HttpServerConfigError } from "../errors";
import type { ServerRequest } from "../pipeline";
import { isListed } from "./origins";

/** What a page of an allowed origin may do. No list takes `*`. */
export type CorsOptions = {
  /** The methods it may send, in upper case: at least one. */
  readonly methods: readonly string[];
  /** The request headers it may set, beside those that need no permission. */
  readonly headers?: readonly string[];
  /** The response headers it may read, beside those that need no permission. */
  readonly exposeHeaders?: readonly string[];
  /** Whether it may send cookies and read the answer: false by default. */
  readonly credentials?: boolean;
  /** For how many seconds a browser may keep the answer to a preflight: its own default when absent. */
  readonly maxAgeSeconds?: number;
};

type Fields = Readonly<Record<string, string | undefined>>;

/** The options as response headers; one that is `undefined` is not sent. */
export type CorsPolicy = {
  /** Those of the answer to a preflight alone. */
  readonly preflight: Fields;
  /** Those of every response, beside the origin. */
  readonly response: Fields;
};

const methodName = /^[A-Z]+(?:-[A-Z]+)*$/;

// A token of RFC 9110 without `*`.
const headerName = /^[\w!#$%&'+.^`|~-]+$/;

/**
 * Reads the options of CORS.
 *
 * @throws HttpServerConfigError when there is no method, a name is malformed or `*`, or `maxAgeSeconds` is not a
 * safe integer of 0 or more.
 */
export function readCors({ methods, headers = [], exposeHeaders = [], credentials, maxAgeSeconds }: CorsOptions): CorsPolicy {
  const allowedMethods = joined(methods, methodName, "methods");
  if (allowedMethods === undefined) {
    throw new HttpServerConfigError("the methods of cors must name at least one");
  }
  if (maxAgeSeconds !== undefined && !(Number.isSafeInteger(maxAgeSeconds) && maxAgeSeconds >= 0)) {
    throw new HttpServerConfigError("the maxAgeSeconds of cors must be a safe integer of 0 or more");
  }
  return {
    preflight: {
      "Access-Control-Allow-Methods": allowedMethods,
      "Access-Control-Allow-Headers": joined(headers, headerName, "headers"),
      "Access-Control-Max-Age": maxAgeSeconds?.toString(),
    },
    response: {
      // Code without types can give anything, and only `true` is a yes.
      "Access-Control-Allow-Credentials": credentials === true ? "true" : undefined,
      "Access-Control-Expose-Headers": joined(exposeHeaders, headerName, "exposeHeaders"),
    },
  };
}

function joined(names: readonly string[], pattern: RegExp, what: string): string | undefined {
  if (!Array.isArray(names) || !names.every((name) => typeof name === "string" && pattern.test(name))) {
    throw new HttpServerConfigError(`the ${what} of cors must be a list of names, in which * is none`);
  }
  return names.length === 0 ? undefined : names.join(", ");
}

export type Cors = {
  /** The CORS stage, behind the origin stage: the answer to a preflight, or `undefined` for any other request. */
  preflight(request: Pick<ServerRequest, "method" | "headers">): Response | undefined;
  /**
   * Has the headers of any response, a refusal included, say whether the page that sent `request` may read it.
   * What a handler set of these headers is replaced, so that it opens no more than the options do.
   */
  mark(response: Headers, request: Headers): void;
};

/** Returns what answers CORS for the origins in `allowed`: nothing without a policy. */
export function createCors(policy: CorsPolicy | undefined, allowed: ReadonlySet<string>): Cors {
  if (policy === undefined) {
    return { preflight: () => undefined, mark: () => undefined };
  }
  return {
    preflight({ method, headers }) {
      if (method !== "OPTIONS" || !headers.has("Origin") || !headers.has("Access-Control-Request-Method")) {
        return undefined;
      }
      const answer = new Response(null, { status: 204 });
      write(answer.headers, policy.preflight);
      return answer;
    },

    mark(response, request) {
      // On a response to a request without an origin too: a cache could give it to one with an origin.
      response.append("Vary", "Origin");
      const sent = request.get("Origin");
      const listed = sent !== null && isListed(sent, allowed);
      write(response, { ...policy.response, "Access-Control-Allow-Origin": listed ? sent : undefined });
    },
  };
}

function write(headers: Headers, fields: Fields): void {
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) {
      headers.delete(name);
    } else {
      headers.set(name, value);
    }
  }
}
