import { type Scheduler, systemScheduler } from "@vipengele/ts-core-common";
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import type { HealthCheck } from "../builder";

const LIVENESS_PATH = "/livez";

/** The paths the server answers itself, matched exactly and as sent. */
export const HEALTH_PATHS: ReadonlySet<string> = new Set([LIVENESS_PATH, "/readyz"]);

const CHECK_TIMEOUT_MS = 2000;

type Checks = ReadonlyMap<string, HealthCheck>;

/** What the health answer of one request is made of. */
export type HealthRequest = {
  readonly context: ExecutionContext;
  /** One of {@link HEALTH_PATHS}. */
  readonly path: string;
  readonly method: string;
  readonly liveness: Checks;
  readonly readiness: Checks;
  readonly logger: Logger;
  readonly scheduler?: Scheduler;
};

/**
 * Answers a health path: `/livez` runs the liveness checks, `/readyz` all of them. Every request runs
 * the checks itself, since a Worker may not await the work of another request. A HEAD request gets the
 * response of a GET, whose body the caller drops.
 */
export async function healthResponse(request: HealthRequest): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return textResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
  }
  const [live, ready] = await Promise.all([
    allPass(request.liveness, request),
    request.path === LIVENESS_PATH ? true : allPass(request.readiness, request),
  ]);
  const word = live ? (ready ? "ok" : "unready") : "down";
  // The length is that of the word and its newline, which are ASCII.
  return textResponse(word === "ok" ? 200 : 503, word, { "Content-Length": String(word.length + 1) });
}

async function allPass(checks: Checks, request: HealthRequest): Promise<boolean> {
  const passed = await Promise.all(Array.from(checks, ([name, check]) => passes(name, check, request)));
  return passed.every(Boolean);
}

/**
 * Whether `check` returns within the time limit. What it does after the limit is ignored. The log
 * alone says what failed.
 */
async function passes(name: string, check: HealthCheck, { context, logger, scheduler = systemScheduler }: HealthRequest): Promise<boolean> {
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
