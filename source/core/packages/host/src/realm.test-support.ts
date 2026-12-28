import { resetRootContext } from "@vipengele/ts-core-common/testing";
import { type LogRecord, setWarnTarget, type Sink } from "@vipengele/ts-core-observability/logger";
import { vi } from "vitest";

const registry = globalThis as unknown as Record<symbol, unknown>;
const LOGGER_SLOTS = [Symbol.for("vipengele.logger.levels"), Symbol.for("vipengele.logger.provider.v2")];
const ROOT_SLOT = Symbol.for("vipengele:execution-context:v1");

/** Gives the next test an unconfigured logger and a Root Context that has not started. */
export function resetRealm(): void {
  vi.restoreAllMocks();
  setWarnTarget(undefined);
  for (const slot of LOGGER_SLOTS) {
    delete registry[slot];
  }
  resetRootContext();
}

/** Whether anything has asked for the Root Context, which generates its ID. */
export function hasRootContext(): boolean {
  return registry[ROOT_SLOT] !== undefined;
}

export function removeRootContext(): void {
  delete registry[ROOT_SLOT];
}

export interface RecordingSink extends Sink {
  readonly messages: string[];
}

export function recordingSink(): RecordingSink {
  const messages: string[] = [];
  return { messages, write: (record: LogRecord) => void messages.push(record.message) };
}

/** Silences `console[method]` and returns the arguments of each call to it. */
function capture(method: "info" | "error"): unknown[][] {
  const calls: unknown[][] = [];
  vi.spyOn(console, method).mockImplementation((...args) => void calls.push(args));
  return calls;
}

export const captureInfo = () => capture("info");
export const captureErrors = () => capture("error");

export function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("nothing was thrown");
}
