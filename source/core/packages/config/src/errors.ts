import { VipengeleError } from "@vipengele/ts-core-common";
import type { ConfigurationProblem } from "./types";

/** The `code` every {@link ConfigurationError} carries. */
export const CONFIGURATION_ERROR_CODE = "config.invalid";

/** Raised when a configuration cannot be loaded, holding every problem found; the message has one line per problem. */
export class ConfigurationError extends VipengeleError {
  readonly code = CONFIGURATION_ERROR_CODE;
  readonly problems: readonly ConfigurationProblem[];

  constructor(problems: readonly ConfigurationProblem[]) {
    super(problems.map((problem) => problem.message).join("\n"));
    this.problems = problems;
  }
}

/** Narrows `value` to a {@link ConfigurationError}; matches on `code`, not class identity. */
export function isConfigurationError(value: unknown): value is ConfigurationError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === CONFIGURATION_ERROR_CODE;
}
