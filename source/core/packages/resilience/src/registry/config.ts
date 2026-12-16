import { ResilienceConfigError } from "../errors";
import { type BackoffStrategy, exponentialBackoff, fixedBackoff, withJitter } from "../retry";
import { describe, parseDuration } from "./duration";
import type { PolicyKind, RegistryBuilderLayer } from "./types";

/** A retry backoff as configuration text; `max` and `multiplier` apply to `"exponential"` only. */
export interface RegistryBackoffConfig {
  readonly type: "fixed" | "exponential";
  /** A duration string such as `"200ms"`. */
  readonly initial: string;
  /** A duration string; the ceiling of an exponential backoff. */
  readonly max?: string;
  /** The factor each further attempt multiplies the delay by. */
  readonly multiplier?: number;
  readonly jitter?: "full" | "equal";
}

/** A circuit breaker's sliding window; `size` is a call count for `"count"` and a duration string for `"time"`. */
export type RegistrySlidingWindowConfig =
  | { readonly type: "count"; readonly size: number }
  | { readonly type: "time"; readonly size: string };

/** Every field of every kind is optional: a section sets only what it overrides. Durations are strings such as `"30s"`. */
export interface RegistryRetryConfig {
  readonly maxAttempts?: number;
  readonly backoff?: RegistryBackoffConfig;
}

export interface RegistryCircuitBreakerConfig {
  readonly failureRateThreshold?: number;
  readonly slidingWindow?: RegistrySlidingWindowConfig;
  readonly minimumCalls?: number;
  readonly waitDurationInOpen?: string;
  readonly permittedCallsInHalfOpen?: number;
  readonly maxWaitInHalfOpen?: string;
}

export interface RegistryRateLimiterConfig {
  readonly limitForPeriod?: number;
  readonly refreshPeriod?: string;
  readonly maxWait?: string;
  readonly burst?: number;
}

export interface RegistryTimeoutConfig {
  readonly duration?: string;
}

export interface RegistryBulkheadConfig {
  readonly maxConcurrent?: number;
  readonly maxQueue?: number;
  readonly maxWait?: string;
}

interface RegistryConfigByKind {
  readonly retry: RegistryRetryConfig;
  readonly circuitBreaker: RegistryCircuitBreakerConfig;
  readonly rateLimiter: RegistryRateLimiterConfig;
  readonly timeout: RegistryTimeoutConfig;
  readonly bulkhead: RegistryBulkheadConfig;
}

/**
 * The shape {@link parseRegistryConfig} reads, as a YAML or JSON file holds it: per-kind
 * `defaults`, then each kind keyed by policy name.
 */
export type RegistryConfig = { readonly defaults?: { readonly [K in PolicyKind]?: RegistryConfigByKind[K] } } & {
  readonly [K in PolicyKind]?: Readonly<Record<string, RegistryConfigByKind[K]>>;
};

type Parse = (value: unknown, path: readonly string[]) => unknown;

/** Config key to the config field it sets and the parser of its value. */
type Fields = Readonly<Record<string, readonly [field: string, parse: Parse]>>;

function fail(path: readonly string[], detail: string, cause?: unknown): ResilienceConfigError {
  return new ResilienceConfigError(`Invalid ${path.join(".") || "config"}: ${detail}`, { path, cause });
}

const integer: Parse = (value, path) => {
  if (!Number.isInteger(value)) {
    throw fail(path, `expected an integer, got ${describe(value)}`);
  }
  return value;
};

const finiteNumber: Parse = (value, path) => {
  if (!Number.isFinite(value)) {
    throw fail(path, `expected a finite number, got ${describe(value)}`);
  }
  return value;
};

function oneOf(...allowed: readonly string[]): Parse {
  return (value, path) => {
    if (!allowed.includes(value as string)) {
      throw fail(path, `expected one of ${allowed.map((option) => `"${option}"`).join(", ")}, got ${describe(value)}`);
    }
    return value;
  };
}

const passthrough: Parse = (value) => value;

/** Narrows `value` to a plain object: a `null`, an array, a class instance or a primitive is rejected. */
function plainObject(value: unknown, path: readonly string[]): Record<string, unknown> {
  const prototype = typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : undefined;
  if (prototype !== Object.prototype && prototype !== null) {
    throw fail(path, `expected an object, got ${describe(value)}`);
  }
  return value as Record<string, unknown>;
}

/** Reads `value`'s own keys: each must be in `fields`, and the result is keyed by the field names. */
function parseObject(value: unknown, path: readonly string[], fields: Fields): Record<string, unknown> {
  const object = plainObject(value, path);
  return Object.fromEntries(
    Object.keys(object).map((key) => {
      const spec = Object.hasOwn(fields, key) ? fields[key] : undefined;
      if (spec === undefined) {
        throw fail([...path, key], "unknown key");
      }
      return [spec[0], spec[1](object[key], [...path, key])];
    }),
  );
}

function requireKeys(parsed: Record<string, unknown>, path: readonly string[], keys: readonly string[]): void {
  for (const key of keys) {
    if (parsed[key] === undefined) {
      throw fail([...path, key], "required");
    }
  }
}

const BACKOFF_FIELDS: Fields = {
  type: ["type", oneOf("fixed", "exponential")],
  initial: ["initial", parseDuration],
  max: ["max", parseDuration],
  multiplier: ["multiplier", finiteNumber],
  jitter: ["jitter", oneOf("full", "equal")],
};

/** A `fixed` backoff has no ceiling or factor; a builder's own validation (a multiplier below 1) is reported at the backoff's path. */
const parseBackoff: Parse = (value, path) => {
  const parsed = parseObject(value, path, BACKOFF_FIELDS);
  requireKeys(parsed, path, ["type", "initial"]);
  const { type, initial, max, multiplier, jitter } = parsed as {
    type: "fixed" | "exponential";
    initial: number;
    max?: number;
    multiplier?: number;
    jitter?: "full" | "equal";
  };
  if (type === "fixed") {
    const stray = max === undefined ? "multiplier" : "max";
    if (max !== undefined || multiplier !== undefined) {
      throw fail([...path, stray], "unknown key");
    }
  }
  try {
    const base: BackoffStrategy =
      type === "fixed" ? fixedBackoff(initial) : exponentialBackoff({ initialMs: initial, maxMs: max, multiplier });
    return jitter === undefined ? base : withJitter(base, jitter);
  } catch (error) {
    throw fail(path, (error as Error).message, error);
  }
};

const SLIDING_WINDOW_FIELDS: Fields = {
  type: ["type", oneOf("count", "time")],
  size: ["size", passthrough],
};

const parseSlidingWindow: Parse = (value, path) => {
  const parsed = parseObject(value, path, SLIDING_WINDOW_FIELDS);
  requireKeys(parsed, path, ["type", "size"]);
  const sizePath = [...path, "size"];
  return { type: parsed.type, size: parsed.type === "count" ? integer(parsed.size, sizePath) : parseDuration(parsed.size, sizePath) };
};

const FIELDS: Readonly<Record<PolicyKind, Fields>> = {
  retry: { maxAttempts: ["maxAttempts", integer], backoff: ["backoff", parseBackoff] },
  circuitBreaker: {
    failureRateThreshold: ["failureRateThreshold", finiteNumber],
    slidingWindow: ["slidingWindow", parseSlidingWindow],
    minimumCalls: ["minimumCalls", integer],
    // biome-ignore lint/security/noSecrets: a config key, flagged only for its entropy
    waitDurationInOpen: ["waitDurationInOpenMs", parseDuration],
    permittedCallsInHalfOpen: ["permittedCallsInHalfOpen", integer],
    // biome-ignore lint/security/noSecrets: a config key, flagged only for its entropy
    maxWaitInHalfOpen: ["maxWaitInHalfOpenMs", parseDuration],
  },
  rateLimiter: {
    limitForPeriod: ["limitForPeriod", integer],
    refreshPeriod: ["refreshPeriodMs", parseDuration],
    maxWait: ["maxWaitMs", parseDuration],
    burst: ["burst", integer],
  },
  timeout: { duration: ["durationMs", parseDuration] },
  bulkhead: {
    maxConcurrent: ["maxConcurrent", integer],
    maxQueue: ["maxQueue", integer],
    maxWait: ["maxWaitMs", parseDuration],
  },
};

const KINDS = Object.keys(FIELDS) as PolicyKind[];

/** One field spec per kind, so `parseObject` reads a `defaults` section as `{ kind: entry }`. */
const DEFAULTS_FIELDS: Fields = Object.fromEntries(
  KINDS.map((kind) => [kind, [kind, (value, path) => parseObject(value, path, FIELDS[kind])]] as const),
);

/** Reads a kind's section: each name must be non-empty and its entry parses against the kind's fields. */
function parseSection(kind: PolicyKind): Parse {
  return (value, path) => {
    const section = plainObject(value, path);
    return Object.fromEntries(
      Object.keys(section).map((name) => {
        if (name === "") {
          throw fail([...path, name], "expected a non-empty name");
        }
        return [name, parseObject(section[name], [...path, name], FIELDS[kind])];
      }),
    );
  };
}

const ROOT_FIELDS: Fields = {
  defaults: ["defaults", (value, path) => parseObject(value, path, DEFAULTS_FIELDS)],
  ...Object.fromEntries(KINDS.map((kind) => [kind, [kind, parseSection(kind)] as const])),
};

/**
 * Parses configuration read from a YAML or JSON file into a {@link RegistryBuilderLayer} for
 * `RegistryBuilder.fromConfig`: the top-level `defaults` section becomes the layer's `defaults`
 * and each kind's section its `configure`.
 *
 * Every field is optional. Durations are strings (`"500ms"`, `"1.5s"`, `"2m"`, `"1h"`), a key
 * the kind does not define is rejected, and so is a predicate such as `shouldRetry`; set one
 * through `configure` in code, layered after this one. Ranges and cross-field rules are left to
 * the policy factories, which check them when a policy is created.
 *
 * @throws ResilienceConfigError carrying the `path` of the first invalid key.
 */
export function parseRegistryConfig(input: unknown): RegistryBuilderLayer {
  const { defaults, ...configure } = parseObject(input, [], ROOT_FIELDS);
  return { defaults, configure } as RegistryBuilderLayer;
}
