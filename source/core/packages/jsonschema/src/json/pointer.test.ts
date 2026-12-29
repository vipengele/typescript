import { describe, expect, it } from "vitest";
import { pointerOf } from "./pointer";
import { type JsonNode, readJson } from "./reader";

/** The pointer of the value reached from the root of `value` by taking the first member or item throughout. */
function innermostPointer(value: unknown): string {
  const result = readJson(JSON.stringify(value), Number.POSITIVE_INFINITY);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  let node: JsonNode = result.root;
  for (;;) {
    const next: JsonNode | undefined =
      node.kind === "array" ? node.items[0] : node.kind === "object" ? node.members.values().next().value : undefined;
    if (next === undefined) {
      return pointerOf(node);
    }
    node = next;
  }
}

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe("pointerOf", () => {
  it("is empty for the root", () => {
    expect(innermostPointer(1)).toBe("");
  });

  it("names members and indexes and escapes ~ and /", () => {
    expect(innermostPointer({ "a/b": [{ "c~d": { "~1": { "": 1 } } }] })).toBe("/a~1b/0/c~0d/~01/");
  });

  it("keeps a pointer of 1024 bytes and shortens one of 1025", () => {
    for (const unit of ["a", "é", "€", "😀"]) {
      const count = Math.floor(1021 / bytes(unit));
      const name = unit.repeat(count) + "a".repeat(1021 - count * bytes(unit));
      expect(bytes(innermostPointer({ p: { [name]: 1 } }))).toBe(1024);
      expect(innermostPointer({ p: { [`${name}a`]: 1 } })).toBe("/p");
    }
  });

  it("counts the escapes of a name", () => {
    expect(innermostPointer({ ["/".repeat(511)]: 1 })).toHaveLength(1023);
    expect(innermostPointer({ ["/".repeat(512)]: 1 })).toBe("");
  });

  it("counts a lone surrogate as three bytes", () => {
    expect(innermostPointer({ ["\ud800".repeat(341)]: 1 })).toHaveLength(342);
    expect(innermostPointer({ ["\ud800".repeat(342)]: 1 })).toBe("");
  });

  it("stops at the first value that does not fit, whatever is inside it", () => {
    expect(innermostPointer({ a: { ["b".repeat(2000)]: { c: 1 } } })).toBe("/a");
    let deep: unknown = 1;
    for (let level = 0; level < 1000; level++) {
      deep = [deep];
    }
    expect(innermostPointer(deep)).toBe("/0".repeat(512));
  });
});
