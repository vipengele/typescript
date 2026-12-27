import { matchedKey } from "./keys";
import type { ConfigurationProblem } from "./types";

export type Scalar = string | number | boolean;
export type ScalarType = "string" | "number" | "boolean";

/** A declared key: for a list, `type` is the type of its items. */
export interface Leaf {
  readonly key: string;
  readonly type: ScalarType;
  readonly list: boolean;
  readonly fallback: Scalar | readonly Scalar[];
}

/** A nested object of the defaults, under the defaults' own property names. */
export interface Section {
  readonly entries: readonly (readonly [string, Leaf | Section])[];
}

export function environmentName(key: string): string {
  return key.toUpperCase().replaceAll(".", "_");
}

function snakeCase(name: string): string {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replaceAll(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .replaceAll("-", "_")
    .toLowerCase();
}

function isPlainObject(value: unknown): value is object {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function scalarType(value: unknown): ScalarType | undefined {
  if (typeof value === "string" || typeof value === "boolean") {
    return typeof value as ScalarType;
  }
  return Number.isFinite(value) ? "number" : undefined;
}

function leafOf(key: string, value: unknown): Leaf | undefined {
  if (Array.isArray(value)) {
    // `Array.from` turns a hole into `undefined`, which `every` would otherwise skip.
    const items: unknown[] = Array.from(value);
    const type = items.length === 0 ? "string" : scalarType(items[0]);
    if (type === undefined || !items.every((item) => scalarType(item) === type)) {
      return undefined;
    }
    return { key, type, list: true, fallback: items as Scalar[] };
  }
  const type = scalarType(value);
  return type === undefined ? undefined : { key, type, list: false, fallback: value as Scalar };
}

/** Reads the keys the defaults declare. A default that cannot be declared is a problem and is left out. */
export function declare(defaults: unknown): { root: Section; leaves: readonly Leaf[]; problems: ConfigurationProblem[] } {
  const leaves: Leaf[] = [];
  const problems: ConfigurationProblem[] = [];
  const keys = new Map<string, string>();
  const environmentNames = new Map<string, string>();

  const refuse = (key: string, reason: string): void => {
    problems.push({ key, source: "defaults", message: `${key}: ${reason} in defaults` });
  };

  const section = (object: object, prefix: string): Section => {
    const entries: [string, Leaf | Section][] = [];
    for (const [name, value] of Object.entries(object)) {
      const key = prefix + snakeCase(name);
      const matched = matchedKey(key);
      const sameKey = keys.get(matched);
      if (name.includes(".") || matchedKey(name) === "") {
        refuse(key, "unsupported property name");
      } else if (sameKey !== undefined) {
        refuse(key, `same key as ${sameKey}`);
      } else {
        keys.set(matched, key);
        if (isPlainObject(value)) {
          entries.push([name, section(value, `${key}.`)]);
          continue;
        }
        const leaf = leafOf(key, value);
        const variable = environmentName(key);
        const sameVariable = environmentNames.get(variable);
        if (leaf === undefined) {
          refuse(key, "unsupported value");
        } else if (sameVariable !== undefined) {
          refuse(key, `same environment name as ${sameVariable}`);
        } else {
          environmentNames.set(variable, key);
          leaves.push(leaf);
          entries.push([name, leaf]);
        }
      }
    }
    return { entries };
  };

  if (!isPlainObject(defaults)) {
    problems.push({ source: "defaults", message: "defaults: not a plain object" });
    return { root: { entries: [] }, leaves, problems };
  }
  return { root: section(defaults, ""), leaves, problems };
}
