import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { type Logger, Logging } from "@vipengele/ts-core-observability/logger";
import type { Listenable, ResilienceEvent, Unsubscribe } from "@vipengele/ts-core-resilience";

const MESSAGE = "circuit breaker state changed";

/**
 * Subscribes to `events` and writes one `warn` record, `"circuit breaker state changed"`, through
 * `logger` for each `circuit-state-changed` event, carrying `name`, `from`, `to` and `reason`,
 * under the Root Context: a breaker is shared by every execution that calls through it. Every other event kind is ignored. Returns the `Unsubscribe` that stops the logging.
 *
 * `logger` defaults to `Logging.logger("vipengele.http")`. Nothing subscribes unless this is called:
 * `loggingFilter` never does.
 */
export function logCircuitTransitions(events: Listenable<ResilienceEvent>, logger: Logger = Logging.logger("vipengele.http")): Unsubscribe {
  return events.on((event) => {
    if (event.kind === "circuit-state-changed") {
      logger.warn(ExecutionContext.root(), MESSAGE, undefined, { name: event.name, from: event.from, to: event.to, reason: event.reason });
    }
  });
}
