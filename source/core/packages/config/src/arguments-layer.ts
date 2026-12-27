import { keyMatcher, matchedKey } from "./keys";
import type { ConfigurationLayer, ConfigurationProblem, ConfigurationValue } from "./types";

/** Whether an argument carries its own value: an `=` with at least one character after it. */
function carriesValue(argument: string): boolean {
  const equals = argument.indexOf("=");
  return equals >= 0 && equals < argument.length - 1;
}

/**
 * Reads `--key=value`, `--key value`, and `--key` alone for a boolean, which never takes the next
 * argument as its value. A repeated key takes the last. `aliases` maps an argument name, without its
 * dashes, to a key.
 *
 * A problem names an argument up to its `=`, or by its position when its text may be a secret: when it
 * does not start with `--`, or when it stands where a value is expected and names no declared key.
 */
export function argumentsLayer(args: readonly string[], options: { aliases?: Readonly<Record<string, string>> } = {}): ConfigurationLayer {
  const aliases = new Map(Object.entries(options.aliases ?? {}).map(([name, key]) => [matchedKey(name), key]));
  return {
    read(keys) {
      const match = keyMatcher(keys);
      const values = new Map<string, ConfigurationValue>();
      const problems: ConfigurationProblem[] = [];
      let valueExpected = false;
      for (let index = 0; index < args.length; index++) {
        const argument = args[index] as string;
        if (!argument.startsWith("--")) {
          const source = `argument ${index + 1}`;
          const reason = argument.startsWith("-") ? "single-dash arguments are not accepted" : "unexpected positional argument";
          problems.push({ source, message: `${source}: ${reason}` });
          // Without a value of its own, it may be a mistyped name whose value comes next.
          valueExpected = !carriesValue(argument);
          continue;
        }
        const equals = argument.indexOf("=");
        const name = argument.slice(2, equals < 0 ? undefined : equals);
        const key = aliases.get(matchedKey(name)) ?? name;
        let found = match(key);
        // Where a value is expected, a name that is not a declared key may be that value.
        const secret = valueExpected && found?.kind !== "value";
        if (secret) {
          found = undefined;
        }
        const source = secret ? `argument ${index + 1}` : `argument --${name}`;
        const next = args[index + 1];
        const following = next === undefined || next.startsWith("--") ? undefined : next;
        const isBoolean = found?.kind === "value" && found.key.type === "boolean";
        // A boolean written alone takes no value.
        valueExpected = !carriesValue(argument) && !(isBoolean && equals < 0) && following === undefined;

        let text: string;
        if (equals >= 0) {
          text = argument.slice(equals + 1);
        } else if (isBoolean) {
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
