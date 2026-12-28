import { redactThrown } from "@vipengele/ts-core-observability/logger";

/**
 * A thrown value and the chain behind it as console text, the secrets in its properties redacted.
 * It is one string because a console cuts a nested object off a few levels down, and its line
 * breaks are written as breaks so that a stack and a many-line message read line by line.
 */
export function printable(thrown: unknown): string {
  return JSON.stringify(redactThrown(thrown), null, 2).replaceAll("\\n", "\n");
}
