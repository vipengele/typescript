import type { ExecutionContext, Principal } from "@vipengele/ts-core-common/execution-context";
import { HttpServerConfigError } from "../errors";
import type { MatchedOperation } from "../handler";
import type { ServerRequest } from "../pipeline";

/** What of a request says who its caller is. Its body is left out: that of a refused caller is not read. */
export type AuthenticationRequest = Pick<ServerRequest, "method" | "target" | "headers"> & {
  /**
   * Aborted when the authentication settles, the time limit included. An authenticator that waits on something
   * passes it on, or its work outlives the request's 401.
   */
  readonly signal: AbortSignal;
};

/** Says who the caller of a request is. */
export interface Authenticator {
  /** The `WWW-Authenticate` header of a 401, such as `Bearer`. Read once, when the server is built. */
  readonly challenge: string;
  /**
   * Resolves to the caller, or to `undefined` for a request without valid credentials. Both `undefined` and
   * a throw are answered 401, so a caller cannot tell an outage from a refusal. A throw, or an invalid
   * principal, is logged at `warn` with the error, so the message of an error must hold no credential.
   * `undefined` is logged at `debug`. One that has not settled after 15 seconds counts as a throw, and what
   * it resolves to afterwards is ignored.
   *
   * The server gives the principal to `ctx.authenticate` itself. Properties set on `ctx` reach the
   * {@link Authorizer} and the handler. It is called for an undeclared path or method too, and never for an
   * operation the document leaves open.
   */
  authenticate(ctx: ExecutionContext, request: AuthenticationRequest): Promise<Principal | undefined>;
}

/**
 * Says whether the caller may run an operation. Only `true` lets the request through: `false` is answered 403
 * and a throw 500. One that has not settled after 15 seconds counts as a throw, and what it resolves to
 * afterwards is ignored. It is asked before the parameters and the body are read, and never about an operation
 * the document leaves open. The server gives the schemes and scopes of `operation.security` no meaning of its
 * own.
 *
 * `signal` is aborted when the authorization settles, the time limit included. An authorizer that waits on
 * something passes it on, or its work outlives the request's 500.
 */
export type Authorizer = (
  ctx: ExecutionContext,
  principal: Principal,
  operation: MatchedOperation,
  signal: AbortSignal,
) => boolean | Promise<boolean>;

// One token68 of RFC 7235. Two Authorization headers are joined by a comma, which it does not hold.
const BEARER = /^Bearer +([\w.~+/-]+=*)$/i;

/**
 * Returns an {@link Authenticator} that reads the token of `Authorization: Bearer <token>` and has `verify`
 * say whose it is. A request without such a header has no valid credentials, and `verify` is not called.
 * `verify` gets the `signal` of the {@link AuthenticationRequest}, and has its 15 second limit.
 *
 * @throws HttpServerConfigError when `verify` is not a function.
 */
export function bearerAuthenticator(
  verify: (ctx: ExecutionContext, token: string, signal: AbortSignal) => Promise<Principal | undefined>,
): Authenticator {
  if (typeof verify !== "function") {
    throw new HttpServerConfigError("the verify of a bearerAuthenticator must be a function");
  }
  return {
    challenge: "Bearer",
    authenticate: async (ctx, { headers, signal }) => {
      const token = BEARER.exec(headers.get("Authorization") ?? "")?.[1];
      return token === undefined ? undefined : verify(ctx, token, signal);
    },
  };
}
