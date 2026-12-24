import { RESOURCE_KEYS } from "../scope/resource";
import { InvalidContextKeyError } from "./errors";

declare const VALUE: unique symbol;

/**
 * Names a property of type `T` an Execution Context holds. The name is the whole identity: two keys
 * with one name, from two copies of the package even, read and write the same property.
 */
export interface ContextKey<T> {
  readonly name: string;
  /** Carries `T` for the type checker alone; no key holds it at run time. */
  readonly [VALUE]?: (value: T) => T;
}

/** Builds a key without the reserved-name check, which the framework's own keys would fail. */
function frameworkKey<T>(name: string): ContextKey<T> {
  return Object.freeze({ name });
}

/** The ID of the inbound HTTP request at this server. */
export const requestIdKey: ContextKey<string> = frameworkKey("request_id");
/** The Execution ID of the context that sent the call this execution serves. */
export const upstreamIdKey: ContextKey<string> = frameworkKey("upstream_id");
/** The service name of the context that sent the call this execution serves. */
export const upstreamServiceKey: ContextKey<string> = frameworkKey("upstream_service");

/** The names a record writes for itself, so a property under one would collide with it. */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
  ...RESOURCE_KEYS,
  requestIdKey.name,
  upstreamIdKey.name,
  upstreamServiceKey.name,
  "correlation_id",
  "downstream_request_id",
]);

/** The groups a record writes the context itself in; every name beneath them is reserved too. */
const RESERVED_GROUPS: ReadonlySet<string> = new Set(["execution_context", "security_context"]);

/**
 * The key of the property `name`. The name is the attribute a record writes the property under, so
 * it should name no secret.
 *
 * @throws {InvalidContextKeyError} when `name` is empty, a Resource key, a name the framework writes
 * itself (`request_id`, `upstream_id`, `upstream_service`, `correlation_id`,
 * `downstream_request_id`), or has `execution_context` or `security_context` as its first dot segment.
 */
export function contextKey<T>(name: string): ContextKey<T> {
  if (name === "") {
    throw new InvalidContextKeyError("A context key needs a non-empty name.");
  }
  if (RESERVED_NAMES.has(name) || RESERVED_GROUPS.has(name.split(".", 1)[0] as string)) {
    throw new InvalidContextKeyError(`Cannot create the context key "${name}": the framework reserves that name.`);
  }
  return frameworkKey(name);
}
