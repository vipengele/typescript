import { type Clock, type Scheduler, systemClock, systemScheduler } from "@vipengele/ts-core-common";
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import type { RegisteredHealthCheck } from "../builder";
import type { ServerRequest } from "../pipeline";

const LIVENESS_PATH = "/livez";

/** The paths the server answers itself, matched exactly and as sent. */
export const HEALTH_PATHS: ReadonlySet<string> = new Set([LIVENESS_PATH, "/readyz"]);

const CHECK_TIMEOUT_MS = 2000;

/** Past the time limit, so only a run whose host stopped it is unsettled for this long. */
const LOST_AFTER_MS = 3000;

const POLL_INTERVAL_MS = 50;

/** What the health answers of one server are made of. */
export type HealthOptions = {
  readonly liveness: ReadonlyMap<string, RegisteredHealthCheck>;
  readonly readiness: ReadonlyMap<string, RegisteredHealthCheck>;
  readonly logger: Logger;
  readonly clock?: Clock;
  readonly scheduler?: Scheduler;
};

/** What the health answer of one request is made of. */
export type HealthRequest = Pick<ServerRequest, "method" | "waitUntil"> & {
  readonly context: ExecutionContext;
  /** One of {@link HEALTH_PATHS}. */
  readonly path: string;
};

/** One run of a check. Only the run itself writes its outcome, so a run that was replaced changes no other. */
type Run = {
  readonly started: number;
  /** When the run settled, or `undefined` until it does. */
  settled: number | undefined;
  passed: boolean;
};

/** A check and its latest run, which every request of the server shares. */
type Entry = RegisteredHealthCheck & { readonly name: string; run: Run | undefined };

/** Waits for the next poll of one request. */
type Tick = () => Promise<void>;

/**
 * Returns what answers the health paths of one server: `/livez` by the liveness checks, `/readyz` by
 * all of them. A request starts a run of a check only when there is neither a run to wait for nor an
 * outcome to reuse, so the number of requests does not raise how often a check runs. A HEAD request
 * gets the response of a GET, whose body the caller drops.
 */
export function createHealthStage(options: HealthOptions): (request: HealthRequest) => Promise<Response> {
  const { logger, clock = systemClock, scheduler = systemScheduler } = options;
  const liveness = entriesOf(options.liveness);
  const readiness = entriesOf(options.readiness);

  /**
   * Returns the poll timer of one request, whose waits all end together, so its timer work does not grow
   * with the number of checks it waits for.
   */
  function createTick(): Tick {
    let pending: Promise<void> | undefined;
    return () => {
      // Cleared before any waiter resumes, so one that waits again gets a new sleep.
      pending ??= scheduler.sleep(POLL_INTERVAL_MS).then(() => {
        pending = undefined;
      });
      return pending;
    };
  }

  async function allPass(entries: readonly Entry[], request: HealthRequest, tick: Tick): Promise<boolean> {
    const passed = await Promise.all(entries.map((entry) => passes(entry, request, tick)));
    return passed.every(Boolean);
  }

  async function passes(entry: Entry, request: HealthRequest, tick: Tick): Promise<boolean> {
    for (;;) {
      const { run } = entry;
      // Nothing is awaited between this look and the store in `start`, or two requests could both start a run.
      if (run?.settled !== undefined && clock() - run.settled < entry.reuseMs) {
        return run.passed;
      }
      if (run === undefined || run.settled !== undefined || isLost(run)) {
        return start(entry, request);
      }
      // Reads memory on a timer of its own request: workerd can fail a request that awaits another's promise.
      while (run.settled === undefined && !isLost(run)) {
        await tick();
      }
      if (!isLost(run)) {
        return run.passed;
      }
    }
  }

  async function start(entry: Entry, { context, waitUntil }: HealthRequest): Promise<boolean> {
    const run: Run = { started: clock(), settled: undefined, passed: false };
    // Stored before the check is called, which can itself ask for the health of the server.
    entry.run = run;
    const work = settle(run, entry, context);
    waitUntil?.(work);
    await work;
    return run.passed;
  }

  /**
   * Runs the check and writes to `run` whether it returned within the time limit. What it does after the
   * limit is ignored. The log alone says what failed. Never rejects.
   */
  async function settle(run: Run, { name, check }: Entry, context: ExecutionContext): Promise<void> {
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
      run.passed = true;
    } catch (error) {
      logger.warn(context, "health check failed", error, { check: name });
    } finally {
      run.settled = clock();
      settled.abort();
    }
  }

  /** Whether the run had not settled by the deadline. One that settles after it stays lost. */
  function isLost(run: Run): boolean {
    return (run.settled ?? clock()) - run.started >= LOST_AFTER_MS;
  }

  return async (request) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return textResponse(405, "Method Not Allowed", { Allow: "GET, HEAD" });
    }
    const tick = createTick();
    const [live, ready] = await Promise.all([
      allPass(liveness, request, tick),
      request.path === LIVENESS_PATH ? true : allPass(readiness, request, tick),
    ]);
    const word = live ? (ready ? "ok" : "unready") : "down";
    // The length is that of the word and its newline, which are ASCII.
    return textResponse(word === "ok" ? 200 : 503, word, { "Content-Length": String(word.length + 1) });
  };
}

function entriesOf(checks: ReadonlyMap<string, RegisteredHealthCheck>): readonly Entry[] {
  return Array.from(checks, ([name, { check, reuseMs }]) => ({ name, check, reuseMs, run: undefined }));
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
