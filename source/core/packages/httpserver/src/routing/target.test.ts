import { describe, expect, it } from "vitest";
import { queryOfTarget } from "./target";

describe("queryOfTarget", () => {
  it.each([
    ["/a", ""],
    ["/a?", ""],
    ["*", ""],
    ["/a?x=%2C?#z", "x=%2C?#z"],
    ["https://example.com/a?x=1", "x=1"],
  ])("keeps the query of %s as sent", (target, query) => {
    expect(queryOfTarget(target)).toBe(query);
  });
});
