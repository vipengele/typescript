/** Why a verifier did not accept a token. */
export type RefusalReason =
  /** Not a token this package can read: its shape, its encoding, a `crit` header or a missing `kid`. */
  | "malformed"
  /** Signed with an algorithm other than `RS256`. */
  | "unsupported-algorithm"
  /** The provider's keys could not be fetched; says nothing about the token. */
  | "keys-unavailable"
  /** Names a key the provider does not publish. */
  | "unknown-key"
  | "signature"
  | "issuer"
  /** Past its expiry, or without a usable one. */
  | "expired"
  | "not-yet-valid"
  | "audience"
  | "email-unverified"
  | "email-not-allowed";

/**
 * A verifier's answer that it does not accept a token. The reason is for the application to act on
 * and log, never to show the caller.
 */
export type Refusal = { readonly ok: false; readonly reason: RefusalReason };
