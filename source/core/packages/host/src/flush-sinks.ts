import type { Scheduler } from "@vipengele/ts-core-common";
import { printable } from "./printable";
import type { FlushableSink } from "./set-up";

/** How long all the sinks together may take to flush. */
export const FLUSH_TIMEOUT_MS = 2_000;

/**
 * Flushes every sink at once, for {@link FLUSH_TIMEOUT_MS} at most, and leaves them open. It never
 * rejects: a flush that fails is written to the console, since the logger is what failed.
 */
export async function flushSinks(sinks: readonly FlushableSink[], scheduler: Scheduler): Promise<void> {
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
          console.error(`A log sink did not flush every record within ${FLUSH_TIMEOUT_MS} ms.`);
        }
      } catch (error) {
        console.error("A log sink failed to flush.", printable(error));
      }
    }),
  );
  timer.abort();
}
