import { VipengeleError } from "@vipengele/ts-core-common";

/** The `code` every {@link AuthConfigError} carries. */
export const AUTH_CONFIG_ERROR_CODE = "auth.config";

/** Raised when a verifier's configuration is invalid. The message names the option at fault, never its value. */
export class AuthConfigError extends VipengeleError {
  readonly code = AUTH_CONFIG_ERROR_CODE;
}

/** Narrows `value` to an {@link AuthConfigError}; matches on `code`, not class identity. */
export function isAuthConfigError(value: unknown): value is AuthConfigError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === AUTH_CONFIG_ERROR_CODE;
}
