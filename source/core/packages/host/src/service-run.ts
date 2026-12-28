import type { Scheduler } from "@vipengele/ts-core-common";
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Logger } from "@vipengele/ts-core-observability/logger";
import { HostError } from "./errors";
import { flushSinks } from "./flush-sinks";
import type { Service, ShutdownSignal, SignalSource } from "./service";
import type { FlushableSink } from "./set-up";

/** A service and its `done`, read when it was added. */
export interface AddedService {
  readonly service: Service;
  readonly done: Promise<void>;
}

export interface ServiceRunOptions {
  readonly context: ExecutionContext;
  readonly logger: Logger;
  /** Reports a sink that fails to flush. */
  readonly consoleLogger: Logger;
  /** `undefined` in a runtime without process signals. */
  readonly signals: SignalSource | undefined;
  readonly gracePeriodMs: number;
  readonly scheduler: Scheduler;
  readonly flushable: readonly FlushableSink[];
}

/**
 * - `running`: services start, and the run waits for them to finish.
 * - `stopping`: a failure or a signal ended that; no further service starts.
 * - `forced`: the services left are told to close at once and not waited for.
 * - `stopped`: no service is waited for any more; a signal has nothing left to end.
 */
type Phase = "running" | "stopping" | "forced" | "stopped";

/**
 * What the next signal does:
 * - `first`: it begins the shutdown, unless a failure has, and opens the repeat window.
 * - `repeat`: the window is open, so it counts as the first one again and is ignored.
 * - `second`: it forces the stop.
 */
type NextSignal = "first" | "repeat" | "second";

interface HostedService {
  readonly service: Service;
  /** Resolves once `done` has settled, either way. */
  readonly settled: Promise<void>;
  /** How far the Host has taken the service. `refused` is a `start` that rejected before `stop` was called. */
  state: "waiting" | "starting" | "started" | "refused" | "stopping";
  /** Whether `done` has resolved. */
  finished: boolean;
  /** The error the service last failed with. */
  failure: { readonly error: unknown } | undefined;
}

/** One Ctrl-C can arrive twice, from the terminal and from a parent such as `npm run` that forwards it. */
const REPEAT_WINDOW_MS = 500;

const SIGNALS: readonly ShutdownSignal[] = ["SIGINT", "SIGTERM"];

/** Calls `fn`, turning what it throws into a rejection. */
async function attempt(fn: () => Promise<void>): Promise<void> {
  await fn();
}

function aborted({ signal }: AbortController): Promise<void> {
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/**
 * A finished service has nothing to stop. One whose `start` is pending is still at work, so it is
 * stopped even when its `done` has resolved.
 */
function needsStop({ state, finished }: HostedService): boolean {
  return state === "starting" || (state === "started" && !finished);
}

/** One run of a Host's services, from the first start until `run()` may settle. */
export class ServiceRun {
  readonly #options: ServiceRunOptions;
  readonly #services: readonly HostedService[];
  readonly #shutdown = new AbortController();
  readonly #forced = new AbortController();
  /** Ends the grace period and the repeat window once no service is waited for. */
  readonly #timers = new AbortController();
  readonly #shutdownBegan = aborted(this.#shutdown);
  readonly #forcedBegan = aborted(this.#forced);
  #phase: Phase = "running";
  #nextSignal: NextSignal = "first";
  #failure: { readonly error: unknown } | undefined;

  constructor(added: readonly AddedService[], options: ServiceRunOptions) {
    this.#options = options;
    this.#services = added.map(({ service, done }) => {
      const settled = done.then(
        () => {
          hosted.finished = true;
        },
        (error: unknown) => this.#fail(error, hosted),
      );
      const hosted: HostedService = { service, settled, state: "waiting", finished: false, failure: undefined };
      return hosted;
    });
  }

  /** Resolves or rejects as `NodeHost.run` does. */
  async execute(): Promise<void> {
    const { signals, flushable } = this.#options;
    const onSignal = (): void => this.#signal();
    for (const signal of SIGNALS) {
      signals?.on(signal, onSignal);
    }
    // Lets a `done` that has already rejected begin the shutdown before anything starts.
    await undefined;
    await this.#startAll();
    await Promise.race([Promise.all(this.#services.map(({ settled }) => settled)), this.#shutdownBegan]);
    await this.#stopAll();
    this.#phase = "stopped";
    this.#timers.abort();
    await flushSinks(flushable, this.#options);
    for (const signal of SIGNALS) {
      signals?.off(signal, onSignal);
    }
    if (this.#failure !== undefined) {
      throw this.#failure.error;
    }
  }

  async #startAll(): Promise<void> {
    for (const hosted of this.#services) {
      if (this.#phase !== "running") {
        return;
      }
      hosted.state = "starting";
      const started = attempt(() => hosted.service.start(this.#options.context)).then(
        () => {
          if (hosted.state === "starting") {
            hosted.state = "started";
          }
        },
        (error: unknown) => {
          if (hosted.state === "starting") {
            hosted.state = "refused";
            this.#fail(error, hosted);
          }
        },
      );
      await Promise.race([started, this.#shutdownBegan]);
    }
  }

  /** Stops what still runs, last started first. Once the stop is forced it only calls each `stop`, without waiting. */
  async #stopAll(): Promise<void> {
    for (const hosted of [...this.#services].reverse()) {
      if (needsStop(hosted)) {
        hosted.state = "stopping";
        const stopped = attempt(() => hosted.service.stop(this.#forced.signal))
          .catch((error: unknown) => this.#fail(error, hosted))
          .then(() => hosted.settled);
        await Promise.race([stopped, this.#forcedBegan]);
      }
    }
  }

  /**
   * The first failure is what the run rejects with; any later one, however late, is logged. A service
   * that reports the same error again has not failed again: a `stop` that returns the service's `done`
   * rejects with it too. Two services that report the same error are two failures.
   */
  #fail(error: unknown, hosted?: HostedService): void {
    if (hosted !== undefined) {
      if (hosted.failure !== undefined && hosted.failure.error === error) {
        return;
      }
      hosted.failure = { error };
    }
    if (this.#failure === undefined) {
      this.#failure = { error };
    } else {
      const attributes = hosted && { service: hosted.service.name };
      this.#options.logger.error(this.#options.context, "host failure after the first", error, attributes);
    }
    this.#beginShutdown();
  }

  #signal(): void {
    if (this.#nextSignal === "second") {
      this.#force(new HostError("host.interrupted", "A second signal arrived before every service had stopped."));
    } else if (this.#nextSignal === "first") {
      this.#nextSignal = "repeat";
      this.#options.scheduler.sleep(REPEAT_WINDOW_MS, this.#timers.signal).then(
        () => {
          this.#nextSignal = "second";
        },
        () => {},
      );
      this.#beginShutdown();
    }
  }

  #beginShutdown(): void {
    if (this.#phase !== "running") {
      return;
    }
    this.#phase = "stopping";
    this.#shutdown.abort();
    const { gracePeriodMs, scheduler } = this.#options;
    scheduler.sleep(gracePeriodMs, this.#timers.signal).then(
      () => this.#force(new HostError("host.grace-expired", `Not every service had stopped within ${gracePeriodMs} ms.`)),
      () => {},
    );
  }

  #force(error: HostError): void {
    if (this.#phase !== "stopping") {
      return;
    }
    this.#phase = "forced";
    this.#fail(error);
    this.#forced.abort();
  }
}
