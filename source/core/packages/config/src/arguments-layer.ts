import { keyMatcher, matchedKey, problemAt, unknownKeyAt } from "./keys";
import type { ConfigurationLayer, ConfigurationProblem, ConfigurationValue } from "./types";

/**
 * Reads `--key=value`, `--key value`, and `--key` alone for a boolean, which never takes the next
 * argument as its value. A repeated key takes the last. `aliases` maps an argument name, without its
 * dashes, to a key. An alias that matches a declared key or section other than its own, or another
 * alias with a different key, is a problem.
 *
 * An argument is named by its alias or declared key, and by its position when it has neither.
 */
export function argumentsLayer(args: readonly string[], options: { aliases?: Readonly<Record<string, string>> } = {}): ConfigurationLayer {
  const aliasEntries = Object.entries(options.aliases ?? {});
  return {
    read(keys) {
      const match = keyMatcher(keys);
      const values = new Map<string, ConfigurationValue>();
      const problems: ConfigurationProblem[] = [];
      const aliases = new Map<string, { alias: string; key: string }>();
      for (const [alias, key] of aliasEntries) {
        const matched = matchedKey(alias);
        const other = aliases.get(matched);
        if (other !== undefined && matchedKey(other.key) !== matchedKey(key)) {
          problems.push(problemAt(`alias ${alias}`, `same name as alias ${other.alias}`));
        }
        const { kind, name } = match(alias);
        if (name !== undefined && matchedKey(name) !== matchedKey(key)) {
          problems.push(problemAt(`alias ${alias}`, `same name as ${kind === "section" ? "section" : "key"} ${name}`));
        }
        aliases.set(matched, { alias, key });
      }
      for (let index = 0; index < args.length; index++) {
        const argument = args[index] as string;
        const position = `argument ${index + 1}`;
        if (!argument.startsWith("--")) {
          const reason = argument.startsWith("-") ? "single-dash arguments are not accepted" : "unexpected positional argument";
          problems.push(problemAt(position, reason));
          continue;
        }
        const equals = argument.indexOf("=");
        const given = argument.slice(2, equals < 0 ? undefined : equals);
        const { alias, key } = aliases.get(matchedKey(given)) ?? { alias: undefined, key: given };
        const found = match(key);
        const { kind, name, type } = found;
        const source = name === undefined ? position : `argument --${alias ?? name}`;
        const next = args[index + 1];

        let text: string | undefined;
        if (equals >= 0) {
          text = argument.slice(equals + 1);
        } else if (type === "boolean") {
          text = "true";
        } else if (next !== undefined && !next.startsWith("--")) {
          text = next;
          index++;
        }
        if (kind === "unknown") {
          problems.push(unknownKeyAt(source, found));
        } else if (text === undefined) {
          problems.push(problemAt(source, "missing value", name));
        } else {
          values.set(matchedKey(key), { key, text, source });
        }
      }
      return { values: [...values.values()], problems };
    },
  };
}
