import { declare, type Leaf, type Scalar, type ScalarType, type Section } from "./defaults";
import { ConfigurationError } from "./errors";
import { type KeyMatch, keyMatcher } from "./keys";
import type { Configuration, ConfigurationKey, ConfigurationLayer, ConfigurationProblem, ConfigurationValue } from "./types";

const DECIMAL = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i;
const BOOLEAN = /^(true|false|1|0)$/i;
const QUOTED_LENGTH = 100;

function convertScalar(type: ScalarType, text: string): Scalar | undefined {
  if (type === "string") {
    return text;
  }
  if (type === "boolean") {
    return BOOLEAN.test(text) ? text === "1" || text.toLowerCase() === "true" : undefined;
  }
  const number = Number(text);
  return DECIMAL.test(text) && Number.isFinite(number) ? number : undefined;
}

function itemsOf(text: string | readonly string[]): readonly string[] {
  if (typeof text !== "string") {
    return text;
  }
  return text === "" ? [] : text.split(",").map((item) => item.trim());
}

/**
 * `text` is quoted only when it does not convert to the key's number or boolean type. A value of the
 * wrong shape is left out, since it may be a secret.
 */
function typeProblem(key: string, type: string, source: string, text?: string): ConfigurationProblem {
  const quoted = text === undefined ? "" : ` ${JSON.stringify(text.slice(0, QUOTED_LENGTH))}`;
  return { key, source, message: `${key}: invalid ${type}${quoted} from ${source}` };
}

/** The converted value of `given`, or `undefined` with its problems added to `problems`. */
function convert(leaf: Leaf, given: ConfigurationValue, problems: ConfigurationProblem[]): Scalar | readonly Scalar[] | undefined {
  const { text, source } = given;
  if (!leaf.list) {
    if (typeof text !== "string") {
      problems.push(typeProblem(leaf.key, `${leaf.type} (a list)`, source));
      return undefined;
    }
    const value = convertScalar(leaf.type, text);
    if (value === undefined) {
      problems.push(typeProblem(leaf.key, leaf.type, source, text));
    }
    return value;
  }
  const values: Scalar[] = [];
  for (const item of itemsOf(text)) {
    const value = convertScalar(leaf.type, item);
    if (value === undefined) {
      problems.push(typeProblem(leaf.key, leaf.type, source, item));
    } else {
      values.push(value);
    }
  }
  return values;
}

function mismatch(match: Exclude<KeyMatch, { kind: "value" }> | undefined, given: ConfigurationValue): ConfigurationProblem {
  if (match === undefined) {
    const { key, source } = given;
    return { key, source, message: `${source}: unknown key ${JSON.stringify(key)}` };
  }
  return match.kind === "section"
    ? typeProblem(match.key, "section", given.source)
    : typeProblem(match.key.key, "nested key", given.source);
}

function build(section: Section, values: ReadonlyMap<string, Scalar | readonly Scalar[]>): object {
  return Object.freeze(
    Object.fromEntries(
      section.entries.map(([name, node]) => {
        if ("entries" in node) {
          return [name, build(node, values)];
        }
        const value = values.get(node.key);
        return [name, Array.isArray(value) ? Object.freeze([...value]) : value];
      }),
    ),
  );
}

/**
 * Builds a configuration from the defaults and the layers, a later layer winning over an earlier one
 * key by key. The defaults declare every key and its type, and are not modified.
 *
 * @throws ConfigurationError holding every problem of the defaults and of all layers.
 */
export function loadConfiguration<T extends object>(defaults: T, ...layers: ConfigurationLayer[]): Configuration<T> {
  const { root, leaves, problems } = declare(defaults);
  const keys: ConfigurationKey[] = leaves.map((leaf) => ({ key: leaf.key, type: leaf.list ? "list" : leaf.type }));
  const match = keyMatcher(keys);
  const byKey = new Map(leaves.map((leaf) => [leaf.key, leaf]));
  const values = new Map(leaves.map((leaf) => [leaf.key, leaf.fallback]));
  const sources = new Map(leaves.map((leaf) => [leaf.key, "defaults"]));

  for (const layer of layers) {
    const reading = layer.read(keys);
    problems.push(...reading.problems);
    for (const given of reading.values) {
      const found = match(given.key);
      if (found?.kind !== "value") {
        problems.push(mismatch(found, given));
        continue;
      }
      const leaf = byKey.get(found.key.key) as Leaf;
      const value = convert(leaf, given, problems);
      if (value !== undefined) {
        values.set(leaf.key, value);
        sources.set(leaf.key, given.source);
      }
    }
  }

  if (problems.length > 0) {
    throw new ConfigurationError(problems);
  }
  return Object.freeze({ value: build(root, values) as Configuration<T>["value"], sources });
}
