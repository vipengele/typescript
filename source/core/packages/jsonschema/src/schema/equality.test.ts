import { describe, expect, it } from "vitest";
import type { JsonNode } from "../json/reader";
import { childrenOf, Identities, ValueSet } from "./equality";
import { nestedArrays, read, values } from "./schema.test-support";

/** Whether two values are equal by their numbers, and by membership in a set of the other. */
function equal(a: string, b: string): boolean {
  const identities = new Identities();
  const same = identities.of(read(a)) === identities.of(read(b));
  expect(values(a).has(read(b))).toBe(same);
  expect(values(b).has(read(a))).toBe(same);
  return same;
}

describe("equality of JSON values", () => {
  it.each([
    ["1", "10e-1"],
    ["0", "-0.0"],
    ["100000000000000000001", "1.00000000000000000001e20"],
    ['"a"', '"\\u0061"'],
    ["[1,[2]]", "[1.0,[2]]"],
    ['{"a":0,"b":[1]}', '{"b":[1.0],"a":-0}'],
    ['{"__proto__":1}', '{"__proto__":1}'],
    ["null", "null"],
    ["{}", "{ }"],
  ])("%s equals %s", (a, b) => {
    expect(equal(a, b)).toBe(true);
  });

  it.each([
    ["1", '"1"'],
    ["1", "true"],
    ["true", '"true"'],
    ["true", "false"],
    ["null", '"null"'],
    ["false", "0"],
    ["100000000000000000001", "100000000000000000000"],
    ["[1,1]", "[1,-1]"],
    ['["ab"]', '["a","b"]'],
    ["[1,2]", "[2,1]"],
    ["[[1],2]", "[[1,2]]"],
    ["[]", "{}"],
    ["[]", "[1]"],
    ["[]", '""'],
    ['{"a":1}', '{"b":1}'],
    ['{"a":1}', '["a",1]'],
    ['{"a":1,"b":2}', '{"a":2,"b":1}'],
    ['{"a":1}', '{"a":1,"b":1}'],
  ])("%s differs from %s", (a, b) => {
    expect(equal(a, b)).toBe(false);
  });

  it("reads a value once, however many of the values around it are compared", () => {
    let reads = 0;
    const count = (node: JsonNode): JsonNode => {
      if (node.kind !== "array") {
        return node;
      }
      const items = node.items.map(count);
      return Object.defineProperty({ ...node }, "items", {
        get: () => {
          reads++;
          return items;
        },
      }) as JsonNode;
    };
    const root = count(read(nestedArrays("1", 100)));
    const identities = new Identities();

    for (let node: JsonNode | undefined = root; node !== undefined; [node] = childrenOf(node)) {
      identities.of(node);
    }

    // Twice by `of`, once for the items to number and once for the key, and once by this loop.
    expect(reads).toBe(300);
  });
});

describe("a set of values", () => {
  it("has exactly the values it is made of", () => {
    const set = values("1", '"a"', '{"a":[1,2]}');

    expect(["1.0", '"a"', '{"a":[1,2]}'].map((text) => set.has(read(text)))).toEqual([true, true, true]);
    // The parts of a value are no members, though they have been numbered.
    expect(["2", "[1,2]", '{"a":[2,1]}', "[[1,2,3,4,5,6]]"].map((text) => set.has(read(text)))).toEqual([false, false, false, false]);
  });

  it("is empty when made of nothing", () => {
    expect(new ValueSet([]).has(read("1"))).toBe(false);
  });

  it("looks up each of many values without going through the set", () => {
    let reads = 0;
    const texts = Array.from({ length: 1_000 }, (_, index) => `"value ${index}"`);
    const members = texts.map((text) => {
      const node = read(text) as Extract<JsonNode, { kind: "string" }>;
      return Object.defineProperty({ ...node }, "value", {
        get: () => {
          reads++;
          return node.value;
        },
      }) as JsonNode;
    });
    const set = new ValueSet(members);
    reads = 0;

    // A lookup that compares a value with the members one by one reads them.
    expect(texts.every((text) => set.has(read(text)))).toBe(true);
    expect(reads).toBe(0);
  });

  it("reads no more of a value than its largest one holds", () => {
    const items = read("[1,2,3,4,5]") as Extract<JsonNode, { kind: "array" }>;
    let reads = 0;
    const lazy = {
      ...items,
      items: {
        *[Symbol.iterator]() {
          for (const item of items.items) {
            reads++;
            yield item;
          }
        },
      } as JsonNode[],
    };

    expect(values("[1,2]").has(lazy)).toBe(false);
    expect(reads).toBe(3);
  });
});
