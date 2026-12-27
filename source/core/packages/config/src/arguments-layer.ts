import { keyMatcher, matchedKey } from "./keys";
import type { ConfigurationLayer, ConfigurationProblem, ConfigurationValue } from "./types";

/**
 * Reads `--key=value`, `--key value`, and `--key` alone for a boolean, which never takes the next
 * argument as its value. A repeated key takes the last. `aliases` maps an argument name, without its
 * dashes, to a key.
 *
 * A problem names an argument up to its `=`, or by its position when it does not start with `--`: any
 * other text of the command line may be a secret.
 */
export function argumentsLayer(args: readonly string[], options: { aliases?: Readonly<Record<string, string>> } = {}): ConfigurationLayer {
  const aliases = new Map(Object.entries(options.aliases ?? {}).map(([name, key]) => [matchedKey(name), key]));
  return {
    read(keys) {
      const match = keyMatcher(keys);
      const values = new Map<string, ConfigurationValue>();
      const problems: ConfigurationProblem[] = [];
      for (let index = 0; index < args.length; index++) {
        const argument = args[index] as string;
        if (!argument.startsWith("--")) {
          const source = `argument ${index + 1}`;
          const reason = argument.startsWith("-") ? "single-dash arguments are not accepted" : "unexpected positional argument";
          problems.push({ source, message: `${source}: ${reason}` });
          continue;
        }
        const equals = argument.indexOf("=");
        const name = argument.slice(2, equals < 0 ? undefined : equals);
        const key = aliases.get(matchedKey(name)) ?? name;
        const source = `argument --${name}`;
        const found = match(key);
        const next = args[index + 1];
        const following = next === undefined || next.startsWith("--") ? undefined : next;

        let text: string;
        if (equals >= 0) {
          text = argument.slice(equals + 1);
        } else if (found?.kind === "value" && found.key.type === "boolean") {
          text = "true";
        } else if (following !== undefined) {
          text = following;
          index++;
        } else if (found !== undefined) {
          problems.push({ key, source, message: `${source}: missing value` });
          continue;
        } else {
          text = "";
        }
        if (found === undefined) {
          problems.push({ source, message: `${source}: unknown key` });
        } else {
          values.set(matchedKey(key), { key, text, source });
        }
      }
      return { values: [...values.values()], problems };
    },
  };
}
