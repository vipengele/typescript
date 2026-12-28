import type { SerializedError } from "@vipengele/ts-core-common";
import { type Logger, Logging, type LogRecord, type Sink } from "@vipengele/ts-core-observability/logger";

const WITHHELD = "a thrown value whose content is not shown";

/**
 * Each link of the chain with its type, message, code and stack alone. A value that is not an `Error`
 * is withheld whole: its message is its content, and a thrown string cannot be told from an object
 * whose `toJSON` returns one, such as a `URL`.
 */
function withoutProperties({ type, message, code, stack, synthetic, cause, errors }: SerializedError): SerializedError {
  return {
    type,
    message: synthetic ? WITHHELD : message,
    code,
    stack,
    synthetic,
    cause: cause && withoutProperties(cause),
    errors: errors?.map(withoutProperties),
  };
}

/** Takes out everything the application keeps under keys of its own: the context's properties and those of each error. */
function reportOnly(record: LogRecord): LogRecord {
  return { ...record, attributes: {}, error: record.error && withoutProperties(record.error) };
}

/**
 * The Logger a Host reports with when the application's logging cannot carry the report: it is not
 * set up, or one of its sinks is what failed. It writes to `sink` alone, and no setting of the
 * application or of `VPG_LOG` reaches it. Which keys the application holds to be private cannot be
 * known here, so a report carries no value under a key but an error's `code`, and is not redacted.
 */
export function createConsoleLogger(sink: Sink): Logger {
  return Logging.createProvider((builder) =>
    builder
      .ignoreEnvironment()
      .redaction(null)
      .addSink(sink, { processors: [reportOnly] }),
  ).logger("vipengele.host");
}
