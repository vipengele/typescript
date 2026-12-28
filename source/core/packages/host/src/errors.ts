import { VipengeleError } from "@vipengele/ts-core-common";

const HOST_ERROR_CODES = ["host.not-ready"] as const;

/** Every `code` a {@link HostError} carries: `host.not-ready` when a Host is read before it has set up. */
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
