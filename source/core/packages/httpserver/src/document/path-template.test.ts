import { describe, expect, it } from "vitest";
import { parsePathTemplate } from "./path-template";

describe("parsePathTemplate", () => {
  it.each([
    ["/", "/", []],
    ["/pets/{id}", "/pets/{}", ["id"]],
    ["/{a}/b.{ext}/%C3%A9;x=[1]@", "/{}/b.{}/%C3%A9;x=[1]@", ["a", "ext"]],
    ["/{constructor}/__proto__", "/{}/__proto__", ["constructor"]],
  ])("reads %s", (path, shape, names) => {
    expect(parsePathTemplate(path)).toEqual({ path, shape, names });
  });

  it.each([
    ["", "does not start with a slash"],
    ["a", "does not start with a slash"],
    ["/{a", "unbalanced braces"],
    ["/a}", "unbalanced braces"],
    ["/{a{b}}", "unbalanced braces"],
    ["/é", "percent-encoded"],
    ["/a b", "percent-encoded"],
    ["/a?b", "percent-encoded"],
    ["/a%2", "percent-encoded"],
    ["/caf%c3%a9", "upper-case hex digits"],
    ["/{}", "unsupported parameter {}"],
    ["/{x:.*}", "unsupported parameter {x:.*}"],
    ["/{x*}", "unsupported parameter {x*}"],
    ["/{a/b}", "unsupported parameter {a/b}"],
    ["/{a}/{a}", "one parameter twice"],
  ])("refuses %s", (path, reason) => {
    expect(parsePathTemplate(path)).toContain(reason);
  });
});
