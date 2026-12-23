import { InvalidPrincipalError } from "./errors";
import { isValidServiceName } from "./validation";

/** Who work runs as: a user, or a service acting on its own behalf. `authenticate` checks the `id`. */
export interface Principal {
  readonly kind: "user" | "system";
  readonly id: string;
}

/** The principal an execution runs as, and the context that established it. Frozen. */
export interface SecurityContext {
  /** 32 lowercase hexadecimal characters. */
  readonly id: string;
  readonly principal_kind: Principal["kind"];
  readonly principal_id: string;
  /** The Execution ID of the context `authenticate` was called on. */
  readonly executionContextId: string;
}

/** The longest user ID, in bytes of UTF-8. */
const MAX_USER_ID_BYTES = 256;

/** A control character, or half of a surrogate pair, which has no UTF-8 form. */
const UNWRITABLE = /[\p{Cc}\p{Cs}]/u;

/** The principal of the user `id`: 1 to 256 bytes of UTF-8 holding no control character. */
export function userPrincipal(id: string): Principal {
  return Object.freeze({ kind: "user", id });
}

/** The principal of the service `service`, acting on its own behalf; the name is one `isValidServiceName` accepts. */
export function systemPrincipal(service: string): Principal {
  return Object.freeze({ kind: "system", id: service });
}

function isValidUserId(id: unknown): boolean {
  return typeof id === "string" && id !== "" && !UNWRITABLE.test(id) && new TextEncoder().encode(id).length <= MAX_USER_ID_BYTES;
}

/**
 * Throws unless `principal` names a user or a system it can run as. The message leaves the ID out:
 * a user ID is personal data, and an error message reaches logs.
 *
 * @throws {InvalidPrincipalError}
 */
export function assertValidPrincipal({ kind, id }: Principal): void {
  if (kind === "user") {
    if (!isValidUserId(id)) {
      throw new InvalidPrincipalError("A user principal needs an ID of 1 to 256 bytes of UTF-8 with no control character.");
    }
    return;
  }
  if (kind !== "system") {
    throw new InvalidPrincipalError("A principal is either a user or a system.");
  }
  if (!isValidServiceName(id)) {
    throw new InvalidPrincipalError("A system principal needs a valid service name as its ID.");
  }
}
