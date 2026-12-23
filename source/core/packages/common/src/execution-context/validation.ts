const CORRELATION_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SERVICE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Whether `value` is a string of 1 to 128 characters, each an ASCII letter or digit, `.`, `_` or
 * `-`. It is the check every correlation ID and upstream ID received from another service passes
 * before it is used.
 */
export function isValidCorrelationId(value: unknown): value is string {
  return typeof value === "string" && CORRELATION_ID.test(value);
}

/** Whether `value` is a string of 1 to 64 characters, each an ASCII letter or digit, `.`, `_` or `-`. */
export function isValidServiceName(value: unknown): value is string {
  return typeof value === "string" && SERVICE_NAME.test(value);
}
