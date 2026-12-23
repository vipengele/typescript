import { VipengeleError } from "../errors/vipengele-error";

// Each guard below matches on `code`, not on `instanceof` the class: two resolved copies of this
// package give the same source two distinct class identities, so an identity check fails against an
// error the other copy raised.

/** The `code` every {@link RootContextStartedError} carries. */
const ROOT_CONTEXT_STARTED_CODE = "common.execution-context.root-started";

/** Raised by a second `ExecutionContext.start`, and by a `set` on the root once it has started. */
export class RootContextStartedError extends VipengeleError {
  readonly code = ROOT_CONTEXT_STARTED_CODE;
}

/** Narrows `value` to a {@link RootContextStartedError}, whichever copy of the package raised it. */
export function isRootContextStartedError(value: unknown): value is RootContextStartedError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === ROOT_CONTEXT_STARTED_CODE;
}

/** The `code` every {@link InvalidContextKeyError} carries. */
const INVALID_CONTEXT_KEY_CODE = "common.execution-context.invalid-key";

/** Raised by `contextKey` for an empty name and for one the framework reserves. */
export class InvalidContextKeyError extends VipengeleError {
  readonly code = INVALID_CONTEXT_KEY_CODE;
}

/** Narrows `value` to a {@link InvalidContextKeyError}, whichever copy of the package raised it. */
export function isInvalidContextKeyError(value: unknown): value is InvalidContextKeyError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === INVALID_CONTEXT_KEY_CODE;
}

/** The `code` every {@link InvalidEntryPointError} carries. */
const INVALID_ENTRY_POINT_CODE = "common.execution-context.invalid-entry-point";

/** Raised when a context is derived with an entry point that is not a non-empty string. */
export class InvalidEntryPointError extends VipengeleError {
  readonly code = INVALID_ENTRY_POINT_CODE;
}

/** Narrows `value` to a {@link InvalidEntryPointError}, whichever copy of the package raised it. */
export function isInvalidEntryPointError(value: unknown): value is InvalidEntryPointError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === INVALID_ENTRY_POINT_CODE;
}

/** The `code` every {@link InvalidPrincipalError} carries. */
const INVALID_PRINCIPAL_CODE = "common.execution-context.invalid-principal";

/** Raised by `authenticate` for a principal that names no valid user or system. */
export class InvalidPrincipalError extends VipengeleError {
  readonly code = INVALID_PRINCIPAL_CODE;
}

/** Narrows `value` to a {@link InvalidPrincipalError}, whichever copy of the package raised it. */
export function isInvalidPrincipalError(value: unknown): value is InvalidPrincipalError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === INVALID_PRINCIPAL_CODE;
}

/** The `code` every {@link SecurityContextError} carries. */
const SECURITY_CONTEXT_CODE = "common.execution-context.security-context";

/** Raised by `authenticate` on a context that may not establish a Security Context. */
export class SecurityContextError extends VipengeleError {
  readonly code = SECURITY_CONTEXT_CODE;
}

/** Narrows `value` to a {@link SecurityContextError}, whichever copy of the package raised it. */
export function isSecurityContextError(value: unknown): value is SecurityContextError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === SECURITY_CONTEXT_CODE;
}
