import { describe, expect, it } from "vitest";
import { isJsonType, matchMedia, planContent, readJsonBytes } from "./content";

describe("matchMedia", () => {
  const content = new Map([
    ["text/plain", 1],
    ["text/*", 2],
    ["*/*", 3],
  ]);

  it.each([
    ["text/plain", 1],
    ["text/html", 2],
    ["image/png", 3],
    ["", undefined],
    ["text", undefined],
  ])("takes %j by the most specific key", (type, expected) => {
    expect(matchMedia(content, type)).toBe(expected);
  });
});

describe("isJsonType", () => {
  it("is true of application/json and a +json type alone", () => {
    expect(["application/json", "application/problem+json", "text/json", "application/jsonl"].map(isJsonType)).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("planContent", () => {
  it("keys the entries by media type, without parameters and in lower case", () => {
    const content = [{ mediaType: "Text/Plain; charset=utf-8", schema: { value: false, pointer: "" }, pointer: "" }];

    expect([...planContent([], 0, content)]).toEqual([["text/plain", { schema: false }]]);
  });
});

describe("readJsonBytes", () => {
  it("refuses bytes that are no UTF-8, and reads a byte order mark as no JSON", () => {
    expect(readJsonBytes(new Uint8Array([0xff]), 1)).toEqual({ ok: false, reason: "not-utf8" });
    expect(readJsonBytes(new Uint8Array([0xef, 0xbb, 0xbf, 0x31]), 1)).toEqual({ ok: false, reason: "malformed" });
  });
});
