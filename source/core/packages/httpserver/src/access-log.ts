import { type Clock, systemClock } from "@vipengele/ts-core-common";
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import { redactUrlsInText, secretKeys } from "@vipengele/ts-core-redaction";

/** A request path as a record carries it: the secrets of any URL inside it redacted. */
export function redactPath(path: string): string {
  return redactUrlsInText(path, secretKeys);
}

/** The outcome of one request. The path has no query. */
export type AnsweredRequest = {
  readonly method: string;
  readonly path: string;
  readonly status: number;
};

/**
 * Starts timing a request. The function it returns writes the access record of that request, its
 * `duration` in integer nanoseconds on `clock`. A runtime may hold its clock still while code runs,
 * as Workers does, so the duration can be 0.
 */
export function startAccessRecord(
  logger: Logger,
  clock: Clock = systemClock,
): (context: ExecutionContext, request: AnsweredRequest) => void {
  const started = clock();
  return (context, { method, path, status }) => {
    const duration = Math.round((clock() - started) * 1e6);
    logger.info(context, "http request", () => ({ method, path: redactPath(path), status, duration }));
  };
}
