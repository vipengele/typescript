import { keyOf, parseNumber } from "../json/number";
import type { JsonNode } from "../json/reader";

/**
 * Equality of JSON values without comparing pairs. Every distinct value has a number, found by a key made of
 * its kind and the numbers of what it holds, so equal values have one number and a key is never longer than
 * the value's own names and items. The call stack does not grow with the nesting of a value.
 */

/** The items of an array, the member values of an object, and nothing for any other value. */
export function childrenOf(node: JsonNode): Iterable<JsonNode> {
  if (node.kind === "array") {
    return node.items;
  }
  return node.kind === "object" ? node.members.values() : [];
}

/** The number of a key, or `undefined` when no value has it. */
type Lookup = (key: string) => number | undefined;

/** `known` holds the numbers of the children of `node`. The first character of a key tells the kinds apart. */
function keyOfValue(node: JsonNode, known: ReadonlyMap<JsonNode, number>, lookup: Lookup): string {
  switch (node.kind) {
    case "null":
      return "null";
    case "boolean":
      return String(node.value);
    case "number":
      return `#${keyOf(parseNumber(node.text))}`;
    case "string":
      return `"${node.value}`;
    case "array":
      return `[${node.items.map((item) => known.get(item)).join()}`;
    case "object": {
      // A name has the number of the string it is, and -1, which no key contains, when no value has it.
      const members = Array.from(node.members, ([name, member]) => [lookup(`"${name}`) ?? -1, known.get(member)] as [number, number]);
      return `{${members.sort(([a], [b]) => a - b).join()}`;
    }
  }
}

/** `root` and all it holds, each value before its children. Those of a value in `known` are left out. */
function valuesIn(root: JsonNode, known: ReadonlyMap<JsonNode, number>, limit: number): JsonNode[] | undefined {
  const values = [root];
  for (const value of values) {
    if (!known.has(value)) {
      for (const child of childrenOf(value)) {
        if (values.push(child) > limit) {
          return undefined;
        }
      }
    }
  }
  return values;
}

/** Numbers values so that two have the same number exactly when they are equal. Each value is read once. */
export class Identities {
  readonly #numbers = new Map<string, number>();
  readonly #known = new Map<JsonNode, number>();

  of(root: JsonNode): number {
    const lookup = (key: string): number => {
      const number = this.#numbers.get(key) ?? this.#numbers.size;
      this.#numbers.set(key, number);
      return number;
    };
    // Without a limit there always is a list.
    const values = valuesIn(root, this.#known, Number.POSITIVE_INFINITY) as JsonNode[];
    for (const value of values.reverse()) {
      if (!this.#known.has(value)) {
        this.#known.set(value, lookup(keyOfValue(value, this.#known, lookup)));
      }
    }
    return this.#known.get(root) as number;
  }

  /** The number of the value equal to `root` that was given one, reading at most `limit` values of `root`. */
  find(root: JsonNode, limit: number): number | undefined {
    const lookup: Lookup = (key) => this.#numbers.get(key);
    const found = new Map<JsonNode, number>();
    for (const value of valuesIn(root, found, limit)?.reverse() ?? []) {
      const number = lookup(keyOfValue(value, found, lookup));
      if (number === undefined) {
        return undefined;
      }
      found.set(value, number);
    }
    return found.get(root);
  }
}

/** The values of an `enum` or a `const`. Looking one up reads no more of it than the largest of them holds. */
export class ValueSet {
  readonly #identities = new Identities();
  readonly #members: ReadonlySet<number>;
  readonly #largest: number;

  constructor(values: readonly JsonNode[]) {
    this.#members = new Set(values.map((value) => this.#identities.of(value)));
    this.#largest = values.reduce((largest, value) => Math.max(largest, sizeOf(value)), 0);
  }

  has(node: JsonNode): boolean {
    const number = this.#identities.find(node, this.#largest);
    return number !== undefined && this.#members.has(number);
  }
}

function sizeOf(node: JsonNode): number {
  return (valuesIn(node, new Map(), Number.POSITIVE_INFINITY) as JsonNode[]).length;
}
