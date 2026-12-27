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

/** How often a request looks again while the run of another request is under way. */
const POLL_MS = 50;

/** How long a request waits on others: one abandoned run, and the run that replaces it. */
const MAX_WAIT_MS = 2 * CHECK_TIMEOUT_MS;

type Checks = ReadonlyMap<string, HealthCheck>;

type Outcome = { readonly passed: boolean; readonly settledAt: number };

/** The run of a check that is under way. Its identity says whose run it is. */
type Claim = { readonly startedAt: number };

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
 * The paths are open to anyone, so one request at a time runs a check, and the last settled outcome
 * answers for a second. A Worker may not await the work of another request, so the others look for the
 * outcome on timers of their own. It can also end a request without settling its work, so a claim
 * expires after the time limit of a check, and another request takes it.
 *
 * A request waits 4 seconds on others at most, after which the check counts as failed. The longest
 * answer takes about 6 seconds: that wait, then a run of its own that times out.
 */
export function createHealth({
  liveness,
  readiness,
  logger,
  clock = systemClock,
  scheduler = systemScheduler,
}: HealthOptions): (request: HealthRequest) => Promise<Response> {
  const outcomes = new Map<string, Outcome>();
  const claims = new Map<string, Claim>();

  /** A negative age means the clock went back, and says nothing of how old the moment is. */
  function isWithin(lifetime: number, moment: number): boolean {
    const age = clock() - moment;
    return age >= 0 && age < lifetime;
  }

  async function allPass(checks: Checks, context: ExecutionContext): Promise<boolean> {
    const passed = await Promise.all(Array.from(checks, ([name, check]) => passes(name, check, context)));
    return passed.every(Boolean);
  }

  async function passes(name: string, check: HealthCheck, context: ExecutionContext): Promise<boolean> {
    for (let waited = 0; ; waited += POLL_MS) {
      const last = outcomes.get(name);
      if (last !== undefined && isWithin(OUTCOME_LIFETIME_MS, last.settledAt)) {
        return last.passed;
      }
      const current = claims.get(name);
      if (current === undefined || !isWithin(CHECK_TIMEOUT_MS, current.startedAt)) {
        break;
      }
      if (waited >= MAX_WAIT_MS) {
        return false;
      }
      await scheduler.sleep(POLL_MS);
    }
    // No await stands between the look above and this claim, or two requests could both take it.
    const claim: Claim = { startedAt: clock() };
    claims.set(name, claim);
    const passed = await run(name, check, context);
    // A run that lost its claim is older than the one that took it, so its outcome is not kept.
    if (claims.get(name) === claim) {
      claims.delete(name);
      outcomes.set(name, { passed, settledAt: clock() });
    }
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
