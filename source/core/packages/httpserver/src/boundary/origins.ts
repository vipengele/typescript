import { HttpServerConfigError, RequestRefusedError } from "../errors";

// A scheme and an authority. Two Origin headers are joined by a comma, which it does not hold, and `null` has no scheme.
const origin = /^[a-z][a-z0-9+.-]*:\/\/[a-z0-9._:[\]-]+$/;

const web = /^https?:/;

/**
 * Reads the origins of a builder call, in lower case.
 *
 * @throws HttpServerConfigError when one is not written as a browser sends it, and so could match no request.
 */
export function readOrigins(origins: readonly string[]): readonly string[] {
  return origins.map((given) => {
    const read = typeof given === "string" ? given.toLowerCase() : "";
    // A browser leaves the default port out. The URL of another scheme does not tell its origin.
    if (!origin.test(read) || (web.test(read) && !(URL.canParse(read) && new URL(read).origin === read))) {
      throw new HttpServerConfigError(
        `an allowed origin must be a scheme, a host and any port but the default one, such as "https://app.example", not ${JSON.stringify(given)}`,
      );
    }
    return read;
  });
}

/** Whether `allowed` lists the origin of the request, which has one. */
export function isListed(sent: string, allowed: ReadonlySet<string>): boolean {
  return allowed.has(sent.toLowerCase());
}

/** Returns the origin stage: it refuses a request with an `Origin` that is not in `allowed`, the server's own included. */
export function createOriginCheck(allowed: ReadonlySet<string>): (headers: Headers) => void {
  return (headers) => {
    const sent = headers.get("Origin");
    if (sent !== null && !isListed(sent, allowed)) {
      throw new RequestRefusedError({ status: 403, code: "forbidden_origin", message: "the server does not serve this origin" });
    }
  };
}
