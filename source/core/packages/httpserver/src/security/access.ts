import { type Scheduler, systemScheduler } from "@vipengele/ts-core-common";
import type { ExecutionContext, Principal } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import { redactPath } from "../access-log";
import type { DeclaredOperation } from "../document";
import { RequestRefusedError } from "../errors";
import type { MatchedOperation } from "../handler";
import { decodePath, pathOfTarget } from "../routing/target";
import type { AuthenticationRequest, Authenticator, Authorizer } from "./authenticator";
import type { QueryKeys } from "./query-keys";

/**
 * How long the authenticator has, and the authorizer. Above the 10 seconds the Google ID token verifier gives
 * a fetch of its keys.
 */
const DECISION_TIMEOUT_MS = 15_000;

/** What a built server decides access by. */
export type SecurityDefinition = {
  readonly authenticator?: Authenticator | undefined;
  readonly authorizer?: Authorizer | undefined;
  readonly queryKeys?: QueryKeys | undefined;
};

/** The two stages that decide who runs an operation. Each throws the refusal of the request. */
export type Access = {
  /** Whether a secured operation is a 401 to everybody, for want of an authenticator or an authorizer. */
  readonly closed: boolean;
  /**
   * The authentication stage, ahead of routing: establishes the caller, and refuses a request without one
   * unless `operation`, the one it matched, is open. A request that matched none is refused in the same way,
   * so that a caller without credentials cannot map which paths exist, except on a server without an
   * authenticator and without a secured operation, which has nothing to hide.
   */
  authenticate(
    context: ExecutionContext,
    operation: DeclaredOperation | undefined,
    request: Omit<AuthenticationRequest, "signal">,
  ): Promise<Principal | undefined>;
  /** The authorization stage: refuses `principal` unless the operation is open or the authorizer lets it through. */
  authorize(context: ExecutionContext, principal: Principal | undefined, operation: MatchedOperation): Promise<void>;
};

export function createAccess(
  {
    operations,
    authenticator,
    authorizer,
    scheduler = systemScheduler,
  }: { readonly operations: readonly DeclaredOperation[]; readonly scheduler?: Scheduler } & SecurityDefinition,
  logger: Logger,
): Access {
  const secured = operations.some((operation) => !isOpen(operation));
  const challenge = authenticator && { "WWW-Authenticate": authenticator.challenge };

  /** The one refusal of a caller without credentials, so that nothing tells one cause of it from another. */
  const unauthorized = () =>
    new RequestRefusedError({ status: 401, code: "unauthorized", message: "authentication required", headers: challenge });

  return {
    closed: secured && (authenticator === undefined || authorizer === undefined),

    async authenticate(context, operation, { method, target, headers }) {
      if (operation !== undefined && isOpen(operation)) {
        return undefined;
      }
      if (authenticator === undefined) {
        if (secured) {
          throw unauthorized();
        }
        return undefined;
      }
      let failure: { readonly reason: string; readonly error?: unknown } = { reason: "no valid credentials" };
      try {
        const principal = await withinTimeLimit(scheduler, "authenticator", (signal) =>
          authenticator.authenticate(context, { method, target, headers, signal }),
        );
        if (principal !== undefined) {
          // Throws for an invalid principal, whose caller is then not established either.
          context.authenticate(principal);
          return principal;
        }
      } catch (error) {
        failure = { reason: "the authenticator failed", error };
      }
      const message = "http request unauthenticated";
      const attributes = () => ({ method, path: redactPath(decodePath(pathOfTarget(target))), reason: failure.reason });
      // A failing authenticator can be an outage, which has to show at the default level.
      if ("error" in failure) {
        logger.warn(context, message, failure.error, attributes);
      } else {
        logger.debug(context, message, attributes);
      }
      throw unauthorized();
    },

    async authorize(context, principal, operation) {
      if (isOpen(operation)) {
        return;
      }
      if (principal === undefined || authorizer === undefined) {
        throw unauthorized();
      }
      let allowed: boolean;
      try {
        allowed = await withinTimeLimit(scheduler, "authorizer", (signal) => authorizer(context, principal, operation, signal));
      } catch (error) {
        // Wrapped, since a refusal thrown here would be answered in place of the 500.
        throw new Error("the authorizer failed", { cause: error });
      }
      // Code without types can answer anything, and only `true` is a yes.
      if (allowed !== true) {
        throw new RequestRefusedError({ status: 403, code: "forbidden", message: "forbidden" });
      }
    },
  };
}

/**
 * Settles as `call` does, or rejects once it has taken {@link DECISION_TIMEOUT_MS}, after which what it
 * settles with is ignored. The signal of `call` is aborted when the outcome settles.
 */
async function withinTimeLimit<T>(scheduler: Scheduler, who: string, call: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
  // Ends the timer of a call that settled, and tells one that timed out to stop.
  const settled = new AbortController();
  try {
    return await Promise.race([
      call(settled.signal),
      scheduler.sleep(DECISION_TIMEOUT_MS, settled.signal).then((): never => {
        throw new Error(`the ${who} timed out after ${DECISION_TIMEOUT_MS} ms`);
      }),
    ]);
  } finally {
    settled.abort();
  }
}

/** Whether anybody may run the operation. An empty requirement in the list still asks for credentials. */
function isOpen({ security }: Pick<DeclaredOperation, "security">): boolean {
  return security.length === 0;
}
