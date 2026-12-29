import { describe, expect, it } from "vitest";
import { child, resolveReference } from "./json";

describe("child", () => {
  it("escapes a name", () => {
    expect([child("", "a/b~c"), child("/a", 0)]).toEqual(["/a~1b~0c", "/a/0"]);
  });
});

describe("resolveReference", () => {
  const root = { "a/b": [{ c: 1 }], n: null };

  it("finds the value a fragment points at", () => {
    expect(resolveReference(root, "#/a~1b/0/c")).toEqual({ value: 1, pointer: "/a~1b/0/c" });
    expect(resolveReference(root, "#/%61~1b/0")).toEqual({ value: { c: 1 }, pointer: "/a~1b/0" });
  });

  it.each(["#", "#a", "other#/n", "#/n", "#/none", "#/toString", "#/a~1b/length", "#/a~1b/01", "#/%zz"])("finds none by %s", (ref) => {
    expect(resolveReference(root, ref)).toBeUndefined();
  });
});
