import type { AttributesInput, Level } from "@vipengele/ts-core-common";
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Sink } from "../logger/record";
import { type Resource, Scope } from "@vipengele/ts-core-common/scope";
import { ReporterBuilder } from "./builder";
import type { Mechanism } from "./event";
import { setupIntegrations } from "./integration";
import { createLoggerSink, type LoggerSinkOptions } from "./logger-sink";
import { createCapture } from "./pipeline";
import { detectRuntimeContext } from "./runtime-context";

/** What {@link Reporter.captureException} accepts beside the error itself. */
export interface CaptureOptions {
  /** Normalized once, at capture, into the event's `attributes`. */
  readonly attributes?: AttributesInput;
  /** Defaults to `"error"`; a value that is not a level becomes `"error"` too. */
  readonly level?: Level;
}

/**
 * Turns captured errors and messages into Error Events and hands them to its transport. No capture
 * method throws, and each returns the event's id whether or not the event was delivered.
 *
 * A capture takes the Execution Context it is made under first. The event carries that context's
 * identity fields, properties, breadcrumb trail and span, and nothing ambient; work with no context
 * of its own passes `ExecutionContext.root()`. A capture whose context is not one is dropped.
 */
export interface Reporter {
  /** Captures `error` — an `Error` with its whole `cause`/`errors` chain, or any other thrown value. */
  captureException(context: ExecutionContext, error: unknown, options?: CaptureOptions): string;
  /** Captures `message` at `level`, `"error"` by default. */
  captureMessage(context: ExecutionContext, message: string, level?: Level): string;
  /**
   * A logger Sink that reports each record carrying an `error` at `minLevel` (`"error"` by default)
   * or above through this reporter's pipeline, as a handled event with mechanism source `"logger"`,
   * the record's level, context fields and trace, and its attributes plus `logger.category` and `logger.message`. A
   * record without an error is not reported, and neither is a write made while the same sink's
   * capture is still running. Each call returns a new sink.
   *
   * Unless `breadcrumbs` is `false`, every record the sink receives, reported or not, is recorded as
   * a breadcrumb — its time, message, category and level, no attributes — into the trail of the
   * Execution Context it was written under, after the record's own event is captured. That holds
   * wrapped in `createBatchingSink` too, where both happen at flush: an event then carries the trail
   * as it is at flush, which can hold breadcrumbs recorded after the record was written.
   *
   * @throws {ReporterConfigError} When `minLevel` is given and is not a level.
   */
  loggerSink(options?: LoggerSinkOptions): Sink;
  /** Delegates to the transport's `flush`; resolves `true` when there is no transport. */
  flush(timeoutMs?: number): Promise<boolean>;
  /**
   * Removes every integration, once, then delegates to the transport's `close`; resolves `true`
   * when there is no transport.
   */
  close(timeoutMs?: number): Promise<boolean>;
}

/** An error the application caught and handed over itself. */
const CAPTURED: Mechanism = { handled: true, source: "capture" };

/**
 * Writes each detected runtime-context key the Resource holds no value for, leaving every key that
 * already has one as it is. A throw anywhere — detecting, reading or writing the Resource — leaves
 * the Resource with whatever it holds and never reaches the caller.
 */
function fillRuntimeContext(): void {
  try {
    const current = Scope.resource();
    const unset: Partial<Record<keyof Resource, string>> = {};
    for (const [key, value] of Object.entries(detectRuntimeContext()) as [keyof Resource, string][]) {
      if (current[key] === undefined) {
        unset[key] = value;
      }
    }
    Scope.setResource(unset);
  } catch {
    // The Resource keeps what it holds; a reporter is worth more than its detected runtime context.
  }
}

/**
 * Creates a {@link Reporter} from a builder that starts from the defaults — no transport, the
 * high-resolution epoch clock, no integrations, the `secretKeys` redaction preset, no processors,
 * no `beforeSend`, a sample rate of 1, no ignored errors, deduplication on, and a rate limit with a
 * burst of 60 refilled at 60 tokens per minute — and that `configure` adds to. Without integrations, creating one installs
 * nothing beyond the runtime context it fills into the Resource: every other piece of state lives
 * in the returned object. Each integration is set up here, and whatever global state it installs
 * belongs to the reporter until `close()` removes it.
 *
 * Creating one detects the runtime, operating system, browser and device once and writes each
 * detected key to the Resource only when the Resource holds no value for it, so a value an
 * application sets through `Scope.setResource` — before or after — always wins, and a second
 * reporter fills only the keys still unset when it is created. Detection that fails leaves the
 * Resource as it is and the reporter working.
 */
export function createReporter(configure?: (builder: ReporterBuilder) => ReporterBuilder): Reporter {
  const initial = new ReporterBuilder();
  const {
    transport,
    clock,
    projectRoot,
    integrations,
    redaction,
    limits,
    enabledEnvironments,
    processors,
    beforeSend,
    sampleRate,
    random,
    ignoreErrors,
    dedupe,
    rateLimit,
    maxBreadcrumbs,
    beforeBreadcrumb,
  } = (configure === undefined ? initial : configure(initial)).build();
  fillRuntimeContext();
  const capture = createCapture({
    clock,
    transport,
    projectRoot,
    redaction,
    limits,
    enabledEnvironments,
    processors,
    beforeSend,
    sampleRate,
    random,
    ignoreErrors,
    dedupe,
    rateLimit,
    maxBreadcrumbs,
    beforeBreadcrumb,
  });
  const flush = async (timeoutMs?: number): Promise<boolean> => (transport === undefined ? true : transport.flush(timeoutMs));
  const teardown = setupIntegrations(integrations, {
    capture(context, error, { mechanism, level, attributes }) {
      return capture({ kind: "exception", context, error, level, attributes }, { ...mechanism });
    },
    flush,
  });

  return {
    captureException(context, error, options) {
      return capture({ kind: "exception", context, error, level: options?.level, attributes: options?.attributes }, { ...CAPTURED });
    },
    captureMessage(context, message, level) {
      return capture({ kind: "message", context, message, level }, { ...CAPTURED });
    },
    loggerSink(options) {
      return createLoggerSink(capture, options);
    },
    flush,
    async close(timeoutMs) {
      teardown();
      return transport === undefined ? true : transport.close(timeoutMs);
    },
  };
}
