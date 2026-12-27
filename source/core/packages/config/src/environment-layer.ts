import { environmentName } from "./defaults";
import type { ConfigurationLayer, ConfigurationValue } from "./types";

/**
 * Reads `server.max_retries` from `<prefix>_SERVER_MAX_RETRIES`, or from `SERVER_MAX_RETRIES` with an
 * empty prefix. Only the names of declared keys are looked up, and only an own property holding a
 * string, a number or a boolean counts, the latter two as their text, which the loader converts and
 * checks like any other. A binding of another kind sets nothing.
 */
export function environmentLayer(prefix: string, variables: Readonly<Record<string, unknown>>): ConfigurationLayer {
  return {
    read(keys) {
      const values: ConfigurationValue[] = [];
      for (const { key } of keys) {
        const name = (prefix === "" ? "" : `${prefix}_`) + environmentName(key);
        const value = Object.hasOwn(variables, name) ? variables[name] : undefined;
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          values.push({ key, text: String(value), source: `env ${name}` });
        }
      }
      return { values, problems: [] };
    },
  };
}
