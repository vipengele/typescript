import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";

/** Something a Host starts, waits on and stops, such as an HTTP server. */
export interface Service {
  /** Names the service in the Host's log records. */
  readonly name: string;
  /** Resolves when the service is ready; the next one starts only then. `ctx` is the Root Context. */
  start(ctx: ExecutionContext): Promise<void>;
  /**
   * Resolves when the service has finished, rejects when it has failed, and settles after `stop`.
   * The Host reads it once, when the service is added.
   */
  readonly done: Promise<void>;
  /**
   * Drains the service and resolves when that is done. `forced` aborts when it must close at once.
   * It may be called while `start` is pending, or with `forced` already aborted.
   */
  stop(forced: AbortSignal): Promise<void>;
}

export type ShutdownSignal = "SIGINT" | "SIGTERM";

/** Where the signals that end a Host arrive, such as the Node `process`. */
export interface SignalSource {
  on(signal: ShutdownSignal, listener: () => void): unknown;
  off(signal: ShutdownSignal, listener: () => void): unknown;
}
