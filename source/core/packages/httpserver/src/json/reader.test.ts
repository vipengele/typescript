import { describe, expect, it } from "vitest";
import { type JsonNode, plainValue, readJson } from "./reader";

const read = (text: string, maxDepth = Number.POSITIVE_INFINITY) => readJson(text, maxDepth);

function rootOf(text: string): JsonNode {
  const result = read(text);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.root;
}

/** Holds the reader to `JSON.parse`; a repeated name is the one thing it refuses that `JSON.parse` accepts. */
function agreesWithJsonParse(text: string): void {
  let expected: { value: unknown } | undefined;
  try {
    expected = { value: JSON.parse(text) };
  } catch {
    expected = undefined;
  }
  const result = read(text);
  if (expected === undefined) {
    expect(result, JSON.stringify(text)).toEqual({ ok: false, reason: "malformed" });
  } else if (result.ok) {
    expect(plainValue(result.root), JSON.stringify(text)).toStrictEqual(expected.value);
  } else {
    expect(result.reason, JSON.stringify(text)).toBe("repeated-name");
  }
}

const TEXTS = [
  ...["null", "true", "false", "0", "-0", "12", "-12.5", "1e5", "1E+5", "1e-5", "0.0e0", "1e400", "9".repeat(20)],
  ...["01", "-01", "1.", ".1", "+1", "-", "1e", "1e+", "1.e1", "0x1", "Infinity", "NaN", "--1", "2 3"],
  ...["tru", "truex", "True", "nul", "undefined", "'a'", "/**/1", "1//"],
  ...['""', '"a"', '"\\n\\t\\r\\b\\f\\/\\\\\\""', '"\\u0041\\u00e9"', '"\\ud83d\\ude00"', '"\\ud800"', '"\\udc00x"', '"é😀"'],
  ...['"', '"a', '"\\', '"\\"', '"\\x"', '"\\u12"', '"\\u12g4"', '"a\nb"', '"a\tb"', '"\u0000"', '"\u001f"', '"\u007f\u2028\u2029"'],
  ...["[]", "{}", "[1,2]", '{"a":1,"b":[{}]}', ' \t\r\n[ 1 , { "a" : null } ] \t\r\n', '{"":1}', "[[],[[]]]"],
  ...["[", "]", "{", "}", "[1,]", "[,1]", "[,]", "[1 2]", "[1}", '{"a":1]', '{"a":1,}', "{,}", '{"a"}', '{"a":}', '{"a" 1}'],
  ...["{a:1}", "{1:1}", '{"a":1 "b":2}', '{"a\n":1}', "[1]]", "{}{}", "[1],", "1,", '"a""b"', "[:]", '{"a"::1}'],
  ...["", " ", "\u00a01", "1\u00a0", "\ufeff1", "\ufeff{}", "\v1", "\f1", "\u20281"],
  ...['{"__proto__":1}', '{"__proto__":{"a":1},"constructor":2,"toString":3}', '[{"__proto__":null}]'],
];

/** A deterministic generator of numbers in [0, 1) (mulberry32). */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [...'[]{},:"\\ \n\t019.eE+-utrfalsn/', "\u0000", "\u00a0", "\ud800", '"a"', "\\u00", "true", "__proto__"];

describe("readJson", () => {
  it("accepts and reads exactly what JSON.parse does", () => {
    for (const text of TEXTS) {
      agreesWithJsonParse(text);
    }
  });

  it("agrees with JSON.parse on mutated texts", () => {
    const random = randomFrom(20261227);
    const pick = (length: number) => Math.floor(random() * length);
    const seeds = TEXTS.filter((text) => text.length > 1);
    for (let round = 0; round < 3000; round++) {
      let text = seeds[pick(seeds.length)] as string;
      for (let edits = 1 + pick(3); edits > 0; edits--) {
        const at = pick(text.length + 1);
        const piece = random() < 0.3 ? "" : (PIECES[pick(PIECES.length)] as string);
        text = text.slice(0, at) + piece + text.slice(at + pick(3));
      }
      agreesWithJsonParse(text);
    }
  });

  it("refuses a name repeated in one object, compared after unescaping", () => {
    for (const text of ['{"a":1,"a":1}', '{"a":1,"\\u0061":2}', '[{"b":{"__proto__":1,"__proto__":2}}]']) {
      expect(read(text)).toEqual({ ok: false, reason: "repeated-name" });
    }
    expect(read('{"a":{"a":1},"b":[{"a":2},{"a":3}]}').ok).toBe(true);
  });

  it("refuses a text with a repeated name as malformed or too deep when it is also that", () => {
    expect(read('{"a":1,"a":2,')).toEqual({ ok: false, reason: "malformed" });
    expect(read('{"a":1,"a":[[]]}', 2)).toEqual({ ok: false, reason: "too-deep" });
  });

  it("counts each array and object as one level", () => {
    expect(read("[]", 1).ok).toBe(true);
    expect(read("1", 0).ok).toBe(true);
    expect(read("[]", 0)).toEqual({ ok: false, reason: "too-deep" });
    expect(read("[{}]", 2).ok).toBe(true);
    expect(read("[{}]", 1)).toEqual({ ok: false, reason: "too-deep" });
    expect(read('[[],{},[{"a":1}]]', 3).ok).toBe(true);
  });

  it("refuses a million open brackets without overflowing the stack", () => {
    const text = "[".repeat(1_000_000);
    expect(read(text, 1000)).toEqual({ ok: false, reason: "too-deep" });
    expect(read(text)).toEqual({ ok: false, reason: "malformed" });
  });

  it("reads 1000 levels and gives their plain value", () => {
    const text = `${'{"a":['.repeat(500)}${"]}".repeat(500)}`;
    const result = read(text, 1000);
    expect(result.ok && JSON.stringify(plainValue(result.root))).toBe(text);
  });

  it("reads long strings, names and numbers", () => {
    const long = "a\\n".repeat(1_000_000);
    const digits = "9".repeat(1_000_000);
    expect(read(`{"${long}":["${long}",${digits}.${digits}e${digits}]}`).ok).toBe(true);
  });

  it("keeps the text of a number", () => {
    expect(rootOf("1.50e+2")).toMatchObject({ kind: "number", text: "1.50e+2" });
  });

  it("gives members by name in their order and links each node to where it is", () => {
    const root = rootOf('{"__proto__":[true],"constructor":null}');
    if (root.kind !== "object") {
      throw new Error(root.kind);
    }
    expect([...root.members.keys()]).toEqual(["__proto__", "constructor"]);
    expect(root.members.get("toString")).toBeUndefined();
    const array = root.members.get("__proto__");
    expect(array).toMatchObject({ kind: "array", token: "__proto__" });
    expect(array?.parent).toBe(root);
    expect(array?.kind === "array" && array.items[0]).toMatchObject({ kind: "boolean", value: true, parent: array, token: 0 });
    expect(root.parent).toBeUndefined();
    expect(root.token).toBeUndefined();
  });
});

describe("plainValue", () => {
  it("makes a member named __proto__ an own property, never the prototype", () => {
    const value = plainValue(rootOf('{"__proto__":{"polluted":true}}')) as object;
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(value, "__proto__")?.value).toEqual({ polluted: true });
  });
});
