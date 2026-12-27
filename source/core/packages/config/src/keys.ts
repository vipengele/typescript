import type { ConfigurationKey, ConfigurationProblem } from "./types";

/** The form two names are compared in: case, `-` and `_` within a segment do not count, and `.` separates levels. */
export function matchedKey(name: string): string {
  return name
    .split(".")
    .map((segment) => segment.replaceAll(/[-_]/g, "").toLowerCase())
    .join(".");
}

/** What a name stands for among the declared keys. Every name in it is a canonical one, never the name given. */
export interface KeyMatch {
  /** A key holding a value, a section declaring nested keys, a name nested under a key holding a value, or none of these. */
  readonly kind: "value" | "section" | "nested" | "unknown";
  /**
   * The declared key or section itself: the only name a problem may give what was matched. An undeclared
   * name may be a secret written in the wrong place, and nothing tells the two apart.
   */
  readonly name: string | undefined;
  readonly type: ConfigurationKey["type"] | undefined;
  /** The key holding a value that the name is nested under. */
  readonly holder: string | undefined;
  /** The nearest section around the name. */
  readonly section: string | undefined;
}

export function keyMatcher(keys: readonly ConfigurationKey[]): (name: string) => KeyMatch {
  const declared = new Map<string, { key: string; type?: ConfigurationKey["type"] }>();
  for (const key of keys) {
    const segments = key.key.split(".");
    for (let length = 1; length < segments.length; length++) {
      const section = segments.slice(0, length).join(".");
      declared.set(matchedKey(section), { key: section });
    }
    declared.set(matchedKey(key.key), key);
  }
  return (name) => {
    const segments = matchedKey(name).split(".");
    const own = declared.get(segments.join("."));
    let holder: string | undefined;
    let section: string | undefined;
    while (section === undefined && segments.pop() !== undefined) {
      const around = declared.get(segments.join("."));
      if (around?.type === undefined) {
        section = around?.key;
      } else {
        holder = around.key;
      }
    }
    const undeclared = holder === undefined ? "unknown" : "nested";
    const kind = own === undefined ? undeclared : own.type === undefined ? "section" : "value";
    return { kind, name: own?.key, type: own?.type, holder, section };
  };
}

/** `name` is the {@link KeyMatch.name} of the key the problem is about. */
export function problemAt(source: string, reason: string, name?: string): ConfigurationProblem {
  return { ...(name === undefined ? {} : { key: name }), source, message: `${source}: ${reason}` };
}

/** The problem of a name that is not declared: the nearest declared section around it, never the name itself. */
export function unknownKeyAt(source: string, { section }: KeyMatch): ConfigurationProblem {
  return problemAt(source, section === undefined ? "unknown key" : `unknown key in ${JSON.stringify(section)}`);
}
