import type { Scheduler } from "@vipengele/ts-core-common";
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import type { FlushableSink } from "./set-up";

/** How long all the sinks together may take to flush. */
export const FLUSH_TIMEOUT_MS = 2_000;

export interface FlushOptions {
  readonly scheduler: Scheduler;
  /** Writes to none of the sinks being flushed, since one of them is what failed. */
  readonly consoleLogger: Logger;
  readonly context: ExecutionContext;
}

/**
 * Flushes every sink at once, for {@link FLUSH_TIMEOUT_MS} at most, and leaves them open. It never
 * rejects: a flush that fails is logged with `consoleLogger`, and a Logger call never throws.
 */
export async function flushSinks(sinks: readonly FlushableSink[], { scheduler, consoleLogger, context }: FlushOptions): Promise<void> {
  const timer = new AbortController();
  // `false` is also what the logger's own sinks resolve to when they could not flush in time.
  const expired = scheduler.sleep(FLUSH_TIMEOUT_MS, timer.signal).then(
    () => false,
    () => undefined,
  );
  await Promise.all(
    sinks.map(async (sink) => {
      try {
        if ((await Promise.race([sink.flush(FLUSH_TIMEOUT_MS), expired])) === false) {
          consoleLogger.error(context, `A log sink did not flush every record within ${FLUSH_TIMEOUT_MS} ms.`);
        }
      } catch (error) {
        consoleLogger.error(context, "A log sink failed to flush.", error);
      }
    }),
  );
  timer.abort();
}
