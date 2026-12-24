import { isLevel, type Level, SEVERITY_NUMBERS } from "@vipengele/ts-core-common";
import type { BreadcrumbTrail, LogRecord, Sink } from "../logger/record";
import type { Mechanism } from "./event";
import type { Capture } from "./pipeline";
import { ReporterConfigError } from "./reporter-config-error";

/** What {@link Reporter.loggerSink} accepts. */
export interface LoggerSinkOptions {
  /** The lowest level a record carrying an error is reported at; `"error"` by default. */
  readonly minLevel?: Level;
  /**
   * Whether every record the sink receives is recorded as a breadcrumb into the trail of the
   * Unit of Work it was written in; on unless `false`.
   */
  readonly breadcrumbs?: boolean;
}

/** A Log Record's error, handed over by the logger rather than caught by the application. */
const LOGGED: Mechanism = { handled: true, source: "logger" };

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : `of type ${value === null ? "null" : typeof value}`;
}

/**
 * A logger {@link Sink} that reports every record carrying an `error` at `minLevel` or above
 * through `capture`, the record's category and message riding along as the `logger.category` and
 * `logger.message` attributes. The event carries the record's own context fields and trace, and the
 * trail of the context the record was written under. A record without an error, or below `minLevel`, is not reported.
 *
 * Unless `breadcrumbs` is `false`, every record the sink receives, reported or not, is then recorded
 * into the trail `write` was handed, which is the writing context's whenever `write` runs, behind a
 * batching sink included. The breadcrumb is the record's `time`, `message`, `category` and `level`
 * and no `data`: the record's attributes already hold the context's properties, which an event
 * carries once. A reported record is captured before it is recorded,
 * so an event never lists its own record in its trail.
 *
 * A `write` made while this sink's own capture is still on the stack — a transport or processor
 * logging back through the same logger — is recorded but not reported, so a record can never
 * report itself recursively. `write` never throws.
 *
 * @throws {ReporterConfigError} When `minLevel` is given and is not a level.
 */
export function createLoggerSink(capture: Capture, options?: LoggerSinkOptions): Sink {
  const minLevel = options?.minLevel === undefined ? "error" : options.minLevel;
  if (!isLevel(minLevel)) {
    throw new ReporterConfigError(`Invalid reporter logger sink minimum level ${describe(minLevel)}: expected a level.`);
  }
  const threshold = SEVERITY_NUMBERS[minLevel];
  const recordsBreadcrumbs = options?.breadcrumbs !== false;
  let capturing = false;

  const report = (record: LogRecord, error: NonNullable<LogRecord["error"]>, trail: BreadcrumbTrail): void => {
    const {
      time: _time,
      level,
      category,
      message,
      attributes,
      error: _error,
      trace,
      downstream_request_id: _requestId,
      ...fields
    } = record;
    capturing = true;
    try {
      capture(
        {
          kind: "serialized-exception",
          error,
          level,
          attributes: { ...attributes, "logger.category": category, "logger.message": message },
          fields,
          trace,
          trail,
        },
        { ...LOGGED },
      );
    } finally {
      capturing = false;
    }
  };

  return {
    write(record, _resource, trail) {
      if (!capturing && record.error !== undefined && SEVERITY_NUMBERS[record.level] >= threshold) {
        report(record, record.error, trail);
      }
      if (recordsBreadcrumbs) {
        trail.addBreadcrumb({ time: record.time, message: record.message, category: record.category, level: record.level });
      }
    },
  };
}
