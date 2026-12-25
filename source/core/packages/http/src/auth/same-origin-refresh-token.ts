import { redactUrl } from "@vipengele/ts-core-redaction";
import type { HttpFetch } from "../context";
import { HttpConfigError, OAuth2TokenError, OAuth2TokenRefusedError } from "../errors/http-errors";
import { resolveUrl } from "../url";
import type { OAuth2TokenSource } from "./token";
import { parseTokenPayload, readJson } from "./token-support";

/** Options for {@link sameOriginRefreshTokenSource}. */
export type SameOriginRefreshTokenSourceOptions = {
  /** The refresh endpoint: an absolute URL on the page origin, or a path resolved against it. */
  readonly url: string | URL;
  /** The logout endpoint, bound to the page origin like `url`; without it the source has no `signOut`. */
  readonly logoutUrl?: string | URL;
  /** The page origin both URLs are bound to; defaults to `globalThis.location.origin`. Any path is dropped. */
  readonly origin?: string;
  /** Headers sent on both POSTs beside `accept: application/json`, such as a CSRF header. Their values never appear in an error. */
  readonly headers?: Readonly<Record<string, string>>;
};

// biome-ignore lint/security/noSecrets: the function's name, flagged only for its entropy
const OWNER = "sameOriginRefreshTokenSource";
const HTTP_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:"]);

/** `globalThis.location.origin`, or `undefined` where there is no `location`; anything a host puts there is `unknown`. */
function locationOrigin(): unknown {
  const location: unknown = (globalThis as { readonly location?: unknown }).location;
  return (location as { readonly origin?: unknown } | null | undefined)?.origin;
}

/** The page origin as a URL with an empty path; an opaque `"null"` origin does not parse and fails. */
function pageOrigin(option: string | undefined): URL {
  const raw = option ?? locationOrigin();
  if (typeof raw !== "string") {
    throw new HttpConfigError(`${OWNER} needs an origin option where globalThis.location has no origin`);
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    // The platform TypeError is not the cause: it can carry the raw string.
    throw new HttpConfigError(`${OWNER} origin ${JSON.stringify(redactUrl(raw))} is not an http or https origin`);
  }
  if (!HTTP_PROTOCOLS.has(parsed.protocol)) {
    throw new HttpConfigError(`${OWNER} origin ${JSON.stringify(redactUrl(raw))} is not an http or https origin`);
  }
  return new URL(parsed.origin);
}

/**
 * Resolves `input` against `origin` and fails unless the result is an http or https URL on it. A
 * string the URL parser reads as absolute, such as `blob:https://app.test/x` or `localhost:3000/x`,
 * is taken as absolute, so the check sees its own scheme instead of a path joined to the origin.
 */
function bindToOrigin(name: string, input: string | URL, origin: URL): URL {
  const url = resolveUrl(typeof input === "string" && URL.canParse(input) ? new URL(input) : input, origin);
  if (!HTTP_PROTOCOLS.has(url.protocol) || url.origin !== origin.origin) {
    throw new HttpConfigError(`${OWNER} ${name} ${JSON.stringify(redactUrl(url.href))} is not on the page origin ${origin.origin}`);
  }
  return url;
}

/** Discards `response`'s body unread; a body that refuses to cancel has nothing left to give. */
async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/**
 * A token source for a browser app whose refresh token is an `HttpOnly` cookie on its own origin.
 * It holds no secret: each refresh POSTs to `url` with `credentials: "same-origin"`, the browser
 * attaches the cookie, and the endpoint answers with an OAuth2 token response that must carry an
 * `expires_in` above zero.
 *
 * Both POSTs use `redirect: "manual"`, which follows nothing and, unlike `"error"`, tells a
 * redirect from a network failure. They carry no body, honour the request's `signal` and send
 * `accept: application/json` with the given `headers`. Only a 401 from `url` is an
 * {@link OAuth2TokenRefusedError}, its body never read; any other non-2xx status, a redirect, a
 * failed request or an invalid response is an {@link OAuth2TokenError}, and only a failed request
 * keeps a `cause`. `signOut` exists when `logoutUrl` is given, and fails with an
 * {@link OAuth2TokenError} naming `logoutUrl` on a non-2xx status, a redirect or a failed request.
 * No message carries a header value, a token or response content.
 *
 * @throws HttpConfigError when there is no page origin (no `origin` option and no
 *   `globalThis.location.origin`), when it is opaque or not http or https, when `url` or
 *   `logoutUrl` is protocol-relative, carries userinfo or does not resolve to an http or https URL
 *   on the page origin, or when `headers` holds an invalid name or value.
 */
export function sameOriginRefreshTokenSource(options: SameOriginRefreshTokenSourceOptions): OAuth2TokenSource {
  const origin = pageOrigin(options.origin);
  const url = bindToOrigin("url", options.url, origin);
  const logoutUrl = options.logoutUrl === undefined ? undefined : bindToOrigin("logoutUrl", options.logoutUrl, origin);
  let headers: Headers;
  try {
    headers = new Headers({ accept: "application/json", ...options.headers });
  } catch {
    // The platform TypeError is not the cause: it can quote the value, which may be a secret.
    throw new HttpConfigError(`${OWNER} headers hold an invalid name or value`);
  }

  const post = async (target: URL, request: { readonly fetch: HttpFetch; readonly signal: AbortSignal }): Promise<Response> => {
    let response: Response;
    try {
      response = await request.fetch(target.href, {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: new Headers(headers),
        signal: request.signal,
      });
    } catch (cause) {
      throw new OAuth2TokenError({ tokenUrl: target, reason: "the request failed", unreachable: cause instanceof TypeError }, { cause });
    }
    // A browser hides a redirect behind an opaque response of status 0; elsewhere the 3xx itself arrives.
    if (response.type === "opaqueredirect" || response.redirected) {
      await discard(response);
      throw new OAuth2TokenError({ tokenUrl: target, reason: "the response was redirected", status: response.status || undefined });
    }
    return response;
  };

  return {
    async getToken(request) {
      const response = await post(url, request);
      if (response.status === 401) {
        await discard(response);
        throw new OAuth2TokenRefusedError({ tokenUrl: url, status: response.status });
      }
      if (!response.ok) {
        await discard(response);
        throw new OAuth2TokenError({ tokenUrl: url, reason: "unexpected status", status: response.status });
      }
      return parseTokenPayload(await readJson(response), { tokenUrl: url, now: request.clock(), requireExpiry: true });
    },
    ...(logoutUrl === undefined
      ? {}
      : {
          async signOut(request) {
            const response = await post(logoutUrl, request);
            await discard(response);
            if (!response.ok) {
              throw new OAuth2TokenError({ tokenUrl: logoutUrl, reason: "unexpected status", status: response.status });
            }
          },
        }),
  };
}
