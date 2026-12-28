import { VipengeleError } from "@vipengele/ts-core-common";

const HOST_ERROR_CODES = ["host.not-ready", "host.no-service", "host.already-running", "host.grace-expired", "host.interrupted"] as const;

/**
 * Every `code` a {@link HostError} carries:
 * - `host.not-ready`: a Host was read before it had set up.
 * - `host.no-service`: `run` was called with no service added.
 * - `host.already-running`: `run` or `add` was called after `run`.
 * - `host.grace-expired`: the services did not all stop within the grace period.
 * - `host.interrupted`: a second signal arrived before the services had all stopped.
 */
export type HostErrorCode = (typeof HOST_ERROR_CODES)[number];

/** Raised by a Host for a failure of its own, told apart by `code`. */
export class HostError extends VipengeleError {
  readonly code: HostErrorCode;

  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Narrows `value` to a {@link HostError}; matches on `code`, not class identity. */
export function isHostError(value: unknown): value is HostError {
  return value instanceof Error && (HOST_ERROR_CODES as readonly unknown[]).includes((value as Partial<VipengeleError>).code);
}
