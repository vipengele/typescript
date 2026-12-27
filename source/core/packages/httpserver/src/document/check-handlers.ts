import type { StartupProblem } from "../errors";
import { operationKey, type ReadDocuments } from "./read-documents";

/** The operation a handler is registered for: the method in upper case, and the path as its document writes it. */
export type RegisteredOperation = { readonly method: string; readonly path: string };

/** Lists every handler without an operation or registered twice, and every operation without a handler unless there is a `catchAll`. */
export function checkHandlers(
  { operations, declared }: Pick<ReadDocuments, "operations" | "declared">,
  handlers: readonly RegisteredOperation[],
  hasCatchAll: boolean,
): StartupProblem[] {
  const problems: StartupProblem[] = [];
  const registered = new Set<string>();
  for (const { method, path } of handlers) {
    const key = operationKey(method, path);
    if (registered.has(key)) {
      problems.push({ kind: "duplicate_handler", document: undefined, pointer: "", message: `${key} has more than one handler` });
      continue;
    }
    registered.add(key);
    if (declared !== undefined && !declared.has(key)) {
      const message = `${key} has a handler and no document declares it`;
      problems.push({ kind: "unknown_operation", document: undefined, pointer: "", message });
    }
  }
  if (hasCatchAll) {
    return problems;
  }
  for (const { document, pointer, method, template } of operations) {
    const key = operationKey(method, template.path);
    if (!registered.has(key)) {
      problems.push({ kind: "missing_handler", document, pointer, message: `${key} has no handler` });
    }
  }
  return problems;
}
