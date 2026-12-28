import { type ConfigureCallback, type Logger, Logging } from "@vipengele/ts-core-observability/logger";

/**
 * The Logger a Host reports with when the application's logging cannot carry the report: it is not
 * set up, or one of its sinks is what failed. It has a provider of its own, whose sink, redaction
 * and processors are what `configure` adds, and which `VPG_LOG` does not reach.
 */
export function createConsoleLogger(configure: ConfigureCallback): Logger {
  return Logging.createProvider((builder) => configure(builder.ignoreEnvironment())).logger("vipengele.host");
}
