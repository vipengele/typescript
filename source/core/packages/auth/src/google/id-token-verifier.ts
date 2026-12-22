import type { Clock } from "@vipengele/ts-core-common";
import { AuthConfigError } from "../errors/auth-errors";
import type { Refusal, RefusalReason } from "../refusal";
import { RS256, createSigningKeys } from "./signing-keys";
import { decodeToken } from "./token";

const ISSUERS: readonly unknown[] = ["https://accounts.google.com", "accounts.google.com"];
const LEEWAY_SECONDS = 60;
// Ignoring case folds U+017F onto `s` and U+212A onto `k`, and a negated class such as `[^@]` matches
// a line break, so an address holding one of these could pass for a listed one.
const NEVER_IN_EMAIL = /[\p{Cc}\u2028\u2029\u017F\u212A]/u;

/** The payload of a Google ID token, under the token's own names. */
export type GoogleIdTokenClaims = {
  readonly iss: string;
  /** Google's identifier of the account; unlike `email`, it never changes. */
  readonly sub: string;
  readonly aud: string;
  /** When the token expires, in epoch seconds. */
  readonly exp: number;
  /** When the token was issued, in epoch seconds. */
  readonly iat: number;
  readonly email: string;
  readonly email_verified: true;
  /** The Google Workspace domain of the account; absent for any other account. */
  readonly hd?: string;
  readonly name?: string;
  readonly picture?: string;
};

/** The claims of an accepted token, or a {@link Refusal}. */
export type GoogleIdTokenVerification = { readonly ok: true; readonly claims: GoogleIdTokenClaims } | Refusal;

/** Options for {@link createGoogleIdTokenVerifier}. */
export type GoogleIdTokenVerifierOptions = {
  /** The client IDs a token may be issued for; never empty. */
  readonly audiences: readonly string[];
  /**
   * The emails accepted; never empty. A string equals the address, a regular expression has to
   * match the whole of it, and both ignore case.
   */
  readonly allowedEmails: readonly (string | RegExp)[];
  /** Fetches Google's keys; the runtime's `fetch` by default. It must honour `signal`. */
  readonly fetch?: typeof globalThis.fetch;
  /** The current time; `Date.now` by default. */
  readonly clock?: Clock;
};

/** Decides whether a Google ID token is one the application accepts. */
export type GoogleIdTokenVerifier = {
  /** Resolves to the token's claims or a {@link Refusal}; a token never makes it reject. */
  verify(token: string): Promise<GoogleIdTokenVerification>;
};

function requireEntries(option: string, entries: unknown, isValid: (entry: unknown) => boolean): void {
  // Spread, because `every` skips the holes of a sparse list.
  if (!Array.isArray(entries) || entries.length === 0 || ![...entries].every(isValid)) {
    throw new AuthConfigError(`createGoogleIdTokenVerifier needs a non-empty ${option} list without empty or invalid entries`);
  }
}

const isNonEmptyString = (entry: unknown): boolean => typeof entry === "string" && entry !== "";

function emailMatcher(allowed: string | RegExp): (email: string) => boolean {
  if (typeof allowed === "string") {
    const expected = allowed.toLowerCase();
    return (email) => email.toLowerCase() === expected;
  }
  // `g` and `y` would carry `lastIndex` from one call to the next, and `m` would let `$` match
  // before a line break inside the address. `allowed` is an expression the application author wrote,
  // never untrusted input.
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  const whole = new RegExp(`^(?:${allowed.source})$`, `${allowed.flags.replace(/[gimy]/g, "")}i`);
  return (email) => whole.test(email);
}

/**
 * Creates a verifier of Google ID tokens: `RS256` signatures by Google's published keys, issuer,
 * expiry, audience, and a verified and allowed email. No option skips a check.
 *
 * @throws AuthConfigError when `audiences` or `allowedEmails` is missing, empty or holds an empty
 *   string or an entry of another type.
 */
export function createGoogleIdTokenVerifier(options: GoogleIdTokenVerifierOptions): GoogleIdTokenVerifier {
  const {
    audiences,
    allowedEmails,
    fetch = (input, init) => globalThis.fetch(input, init),
    // Not `systemClock`: it is monotonic and falls behind after a suspend, which would accept
    // expired tokens and keep expired keys.
    clock = () => Date.now(),
  } = options;
  requireEntries("audiences", audiences, isNonEmptyString);
  requireEntries("allowedEmails", allowedEmails, (entry) => isNonEmptyString(entry) || entry instanceof RegExp);

  const acceptedAudiences: ReadonlySet<unknown> = new Set(audiences);
  const emailMatchers = allowedEmails.map(emailMatcher);
  const signingKeys = createSigningKeys(fetch, clock);

  const refusalOfClaims = (payload: Record<string, unknown>): RefusalReason | undefined => {
    const { iss, exp, nbf, aud, email, email_verified: emailVerified } = payload;
    const now = clock() / 1000;
    if (!ISSUERS.includes(iss)) {
      return "issuer";
    }
    // Both times are compared so that a `NaN` clock refuses.
    if (typeof exp !== "number" || !Number.isFinite(exp) || !(now < exp + LEEWAY_SECONDS)) {
      return "expired";
    }
    if (nbf !== undefined && (typeof nbf !== "number" || !(now >= nbf - LEEWAY_SECONDS))) {
      return "not-yet-valid";
    }
    if (!acceptedAudiences.has(aud)) {
      return "audience";
    }
    if (emailVerified !== true) {
      return "email-unverified";
    }
    if (typeof email !== "string" || NEVER_IN_EMAIL.test(email) || !emailMatchers.some((matches) => matches(email))) {
      return "email-not-allowed";
    }
    return undefined;
  };

  return {
    async verify(token) {
      const refuse = (reason: RefusalReason): Refusal => ({ ok: false, reason });

      const decoded = decodeToken(token);
      if (decoded === undefined) {
        return refuse("malformed");
      }
      const { header, payload, signature, signedContent } = decoded;
      if ("crit" in header || typeof header.kid !== "string") {
        return refuse("malformed");
      }
      if (header.alg !== "RS256") {
        return refuse("unsupported-algorithm");
      }

      const key = await signingKeys.find(header.kid);
      if (typeof key === "string") {
        return refuse(key);
      }
      if (!(await crypto.subtle.verify(RS256, key, signature, signedContent))) {
        return refuse("signature");
      }

      const reason = refusalOfClaims(payload);
      return reason === undefined ? { ok: true, claims: payload as GoogleIdTokenClaims } : refuse(reason);
    },
  };
}
