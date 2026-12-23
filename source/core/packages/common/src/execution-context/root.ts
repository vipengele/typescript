import { RootContextStartedError } from "./errors";
import { createRootContext, type ExecutionContext as Context, freezeProperties, hasFrozenProperties } from "./node";

/**
 * The `globalThis` slot holding the realm's root. `Symbol.for` gives every copy of the package the
 * same key, so contexts created through any of them descend from one root.
 */
const ROOT = Symbol.for("vipengele:execution-context:v1");

const registry = globalThis as unknown as Record<symbol, Context | undefined>;

/**
 * The realm's Root Context, the same value on every call from every copy of the package. It is
 * created on the first call, never at import: a Worker forbids random values at module scope.
 */
function root(): Context {
  registry[ROOT] ??= createRootContext();
  return registry[ROOT];
}

/**
 * Runs `initialise` with the realm's root, then freezes the root's properties for every copy of the
 * package, and returns the root. It is where an application writes what is process-wide.
 * `initialise` is synchronous: a `set` it makes after an `await` finds the root already frozen.
 *
 * If `initialise` throws, the error reaches the caller and the root stays writable. Contexts derived
 * from the root and its breadcrumb trail are unaffected by the freeze.
 *
 * @throws {RootContextStartedError} when the root has already started.
 */
function start(initialise?: (root: Context) => void): Context {
  const context = root();
  if (hasFrozenProperties(context)) {
    throw new RootContextStartedError("The root context has already started; `ExecutionContext.start` runs once per realm.");
  }
  initialise?.(context);
  freezeProperties(context);
  return context;
}

/**
 * Replaces the realm's root with a fresh one that has not started, so a test can call
 * `ExecutionContext.start` again. Contexts derived earlier keep the root they descend from.
 */
export function resetRootContext(): void {
  registry[ROOT] = createRootContext();
}

/** One execution, passed explicitly to whatever logs, reports or calls out. */
export type ExecutionContext = Context;

/** The realm's Root Context, from which every other context is derived. */
export const ExecutionContext = { root, start } as const;
