import { type BodyLimits, createBodyPlanner, readBody } from "./body";
import type { DeclaredOperation } from "./document";
import { type FieldError, RequestRefusedError } from "./errors";
import type { HttpRequest } from "./handler";
import { readParameters, type SentParameters } from "./parameters";
import type { ServerRequest } from "./pipeline";
import type { SecurityDefinition } from "./security";
import type { ServerDefinition } from "./server";

const MAX_FAILURES = 100;

/** What a handler is given of a request that matches its operation. */
export type CheckedValues = Pick<HttpRequest, "path" | "query" | "header" | "cookie" | "body">;

/**
 * Returns what checks a request against its operation and converts what it sends. The parameters are
 * judged first, then the body.
 *
 * The check throws a `RequestRefusedError`: a 400 listing at most 100 failures, those of the parameters
 * before those of the body, or the 415, 413 or 408 of a body that is not read whole, whatever the parameters hold.
 */
export function createRequestCheck({
  operations,
  schemas,
  queryKeys,
  ...limits
}: Pick<ServerDefinition, "operations" | "schemas"> & Pick<SecurityDefinition, "queryKeys"> & BodyLimits): (
  operation: DeclaredOperation,
  sent: SentParameters & Pick<ServerRequest, "body">,
) => Promise<CheckedValues> {
  const planBody = createBodyPlanner(schemas);
  const bodies = new Map(operations.map((operation) => [operation, planBody(operation)]));

  return async (operation, sent) => {
    const parameters = readParameters(operation.plans, sent, queryKeys?.get(operation));
    const body = await readBody(bodies.get(operation), sent, limits);
    const errors: readonly FieldError[] = [...parameters.failures, ...body.failures].slice(0, MAX_FAILURES);
    if (errors.length > 0) {
      throw new RequestRefusedError({ status: 400, code: "bad_request", message: "bad request", errors });
    }
    return { ...parameters.values, body: body.value };
  };
}
