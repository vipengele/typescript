import { environmentName, type Scalar } from "./defaults";
import type { ConfigurationLayer, ConfigurationValue } from "./types";

function isScalar(value: unknown): value is Scalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/** A variable as the text of a `ConfigurationValue`, or `undefined` for a binding that sets nothing. */
function textOf(value: unknown): string | readonly string[] | undefined {
  if (isScalar(value)) {
    return String(value);
  }
  return Array.isArray(value) && value.every(isScalar) ? value.map(String) : undefined;
}

/**
 * Reads `server.max_retries` from `<prefix>_SERVER_MAX_RETRIES`, or from `SERVER_MAX_RETRIES` with an
 * empty prefix. Only the names of declared keys are looked up, and only an own property holding a
 * string, a number, a boolean or an array of these counts, numbers and booleans as their text, which
 * the loader converts and checks like any other. An array is a list. A binding of another kind sets
 * nothing.
 */
export function environmentLayer(prefix: string, variables: Readonly<Record<string, unknown>>): ConfigurationLayer {
  return {
    read(keys) {
      const values: ConfigurationValue[] = [];
      for (const { key } of keys) {
        const name = (prefix === "" ? "" : `${prefix}_`) + environmentName(key);
        const text = Object.hasOwn(variables, name) ? textOf(variables[name]) : undefined;
        if (text !== undefined) {
          values.push({ key, text, source: `env ${name}` });
        }
      }
      return { values, problems: [] };
    },
  };
}
