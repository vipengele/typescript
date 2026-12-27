import type { ConfigurationKey } from "./types";

/** The form two names are compared in: case, `-` and `_` within a segment do not count, and `.` separates levels. */
export function matchedKey(name: string): string {
  return name
    .split(".")
    .map((segment) => segment.replaceAll(/[-_]/g, "").toLowerCase())
    .join(".");
}

/**
 * What a name stands for among the declared keys: a key holding a value, a section declaring nested
 * keys, or a name nested under a key holding a value (`key` is then that key).
 */
export type KeyMatch =
  | { readonly kind: "value" | "nested"; readonly key: ConfigurationKey }
  | { readonly kind: "section"; readonly key: string };

export function keyMatcher(keys: readonly ConfigurationKey[]): (name: string) => KeyMatch | undefined {
  const values = new Map(keys.map((key) => [matchedKey(key.key), key]));
  const sections = new Map<string, string>();
  for (const { key } of keys) {
    const segments = key.split(".");
    for (let length = 1; length < segments.length; length++) {
      const section = segments.slice(0, length).join(".");
      sections.set(matchedKey(section), section);
    }
  }
  return (name) => {
    const matched = matchedKey(name);
    const value = values.get(matched);
    if (value !== undefined) {
      return { kind: "value", key: value };
    }
    const section = sections.get(matched);
    if (section !== undefined) {
      return { kind: "section", key: section };
    }
    const segments = matched.split(".");
    for (let length = segments.length - 1; length > 0; length--) {
      const parent = values.get(segments.slice(0, length).join("."));
      if (parent !== undefined) {
        return { kind: "nested", key: parent };
      }
    }
    return undefined;
  };
}
