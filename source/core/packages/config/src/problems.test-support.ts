import { isConfigurationError } from "./errors";

/** The message lines of the `ConfigurationError` that `load` throws. */
export function problemsOf(load: () => unknown): string[] {
  try {
    load();
  } catch (error) {
    if (isConfigurationError(error)) {
      return error.problems.map((problem) => problem.message);
    }
    throw error;
  }
  throw new Error("expected a ConfigurationError");
}
