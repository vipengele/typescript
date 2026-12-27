import { type Clock, type Scheduler, systemClock, systemScheduler } from "@vipengele/ts-core-common";
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import type { HealthCheck } from "../builder";

const LIVENESS_PATH = "/livez";

/** The paths the server answers itself, matched exactly and as sent. */
export const HEALTH_PATHS: ReadonlySet<string> = new Set([LIVENESS_PATH, "/readyz"]);

const CHECK_TIMEOUT_MS = 2000;

/** How long a settled outcome answers for its check. */
const OUTCOME_LIFETIME_MS = 1000;

type Checks = ReadonlyMap<string, HealthCheck>;

type Outcome = { readonly passed: boolean; readonly settledAt: number };

/** What the health answers of one server are made of. No name is in both maps. */
export type HealthOptions = {
  readonly liveness: Checks;
  readonly readiness: Checks;
  readonly logger: Logger;
  readonly clock?: Clock;
  readonly scheduler?: Scheduler;
};

export type HealthRequest = {
  readonly context: ExecutionContext;
  /** One of {@link HEALTH_PATHS}. */
  readonly path: string;
  readonly method: string;
};

/**
 * Returns what answers the health paths of one server: `/livez` asks the liveness checks, `/readyz` all
 * of them. A HEAD request gets the response of a GET, whose body the caller drops.
 *
 * The paths are open to anyone, so the last settled outcome of each check answers for a second, and a
 * request in that second does not run it. Known limit: requests that overlap before an outcome settles
 * each run the check. A Worker may not await the work of another request, and can end a request
 * without settling its work, so neither a shared promise nor a "running" flag can hold them back.
 */
export function createHealth({
  liveness,
  readiness,
  logger,
  clock = systemClock,
  scheduler = systemScheduler,
}: HealthOptions): (request: HealthRequest) => Promise<Response> {
  const outcomes = new Map<string, Outcome>();

  async function allPass(checks: Checks, context: ExecutionContext): Promise<boolean> {
    const passed = await Promise.all(Array.from(checks, ([name, check]) => passes(name, check, context)));
    return passed.every(Boolean);
  }

  async function passes(name: string, check: HealthCheck, context: ExecutionContext): Promise<boolean> {
    const last = outcomes.get(name);
    if (last !== undefined) {
      const age = clock() - last.settledAt;
      // A negative age means the clock went back, and says nothing of how old the outcome is.
      if (age >= 0 && age < OUTCOME_LIFETIME_MS) {
        return last.passed;
      }
    }
    const passed = await run(name, check, context);
    outcomes.set(name, { passed, settledAt: clock() });
    return passed;
  }

  /**
   * Whether `check` returns within the time limit. What it does after the limit is ignored. The log
   * alone says what failed.
   */
  async function run(name: string, check: HealthCheck, context: ExecutionContext): Promise<boolean> {
    // Ends the timer of a check that settled, and tells a check that timed out to stop.
    const settled = new AbortController();
    try {
      await Promise.race([
        // Makes a rejection of a synchronous throw.
        (async () => check(context, settled.signal))(),
        scheduler.sleep(CHECK_TIMEOUT_MS, settled.signal).then(() => {
          throw new Error(`the health check timed out after ${CHECK_TIMEOUT_MS} ms`);
        }),
      ]);
      return true;
    } catch (error) {
      logger.warn(context, "health check failed", error, { check: name });
      return false;
    } finally {
      settled.abort();
    }
  }

  return async ({ context, path, method }) => {
    if (method !== "GET" && method !== "HEAD") {
      return textResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
    }
    const [live, ready] = await Promise.all([allPass(liveness, context), path === LIVENESS_PATH ? true : allPass(readiness, context)]);
    const word = live ? (ready ? "ok" : "unready") : "down";
    // The length is that of the word and its newline, which are ASCII.
    return textResponse(word === "ok" ? 200 : 503, word, { "Content-Length": String(word.length + 1) });
  };
}

/** A plain-text answer of one line, which no cache keeps and no browser sniffs. */
function textResponse(status: number, line: string, headers: Record<string, string>): Response {
  return new Response(`${line}\n`, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}
