import { ResilienceConfigError } from "../errors";
import { MAX_TIMEOUT_DURATION_MS } from "../timeout";

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/;

const MS_PER_UNIT: Readonly<Record<string, number>> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/** Float error on a product of a decimal and a unit stays far below this; a real fraction of a millisecond never does. */
const WHOLE_MS_EPSILON = 1e-6;

/**
 * Parses `<non-negative decimal><unit>` (`ms`, `s`, `m` or `h`, case-sensitive, no whitespace) into
 * whole milliseconds, at most `MAX_TIMEOUT_DURATION_MS`.
 *
 * @throws ResilienceConfigError carrying `path` for any other value, a fractional millisecond or a result over the maximum.
 */
export function parseDuration(value: unknown, path: readonly string[]): number {
  const match = typeof value === "string" ? DURATION_PATTERN.exec(value) : null;
  if (match === null) {
    throw fail(path, `a duration such as "500ms", "1.5s", "2m" or "1h", got ${describe(value)}`);
  }
  const ms = Number(match[1]) * (MS_PER_UNIT[match[2] as string] as number);
  const whole = Math.round(ms);
  if (Math.abs(ms - whole) > WHOLE_MS_EPSILON) {
    throw fail(path, `a whole number of milliseconds, got ${describe(value)}`);
  }
  if (whole > MAX_TIMEOUT_DURATION_MS) {
    throw fail(path, `at most ${MAX_TIMEOUT_DURATION_MS} milliseconds, got ${describe(value)}`);
  }
  return whole;
}

/** Words a rejected value for an error message; unlike `String(value)` it never throws, whatever the value's prototype. */
export function describe(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  return typeof value === "object" && value !== null ? Object.prototype.toString.call(value) : String(value);
}

function fail(path: readonly string[], expectation: string): ResilienceConfigError {
  return new ResilienceConfigError(`Invalid ${path.join(".")}: expected ${expectation}`, { path });
}
