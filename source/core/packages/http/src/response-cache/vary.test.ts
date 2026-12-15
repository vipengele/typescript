import { describe, expect, it } from "vitest";
import { snapshotVary, varyMatches, varyNames } from "./vary";

describe("varyNames", () => {
  it("lists the names lower-cased, trimmed and once each", () => {
    expect(varyNames(new Headers({ vary: " Accept , accept-language,ACCEPT,," }))).toEqual(["accept", "accept-language"]);
  });

  it("is empty without a Vary header", () => {
    expect(varyNames(new Headers())).toEqual([]);
  });

  it("leaves out Authorization and Cookie", () => {
    expect(varyNames(new Headers({ vary: "Authorization, Accept, Cookie" }))).toEqual(["accept"]);
  });

  it('gives "*" when any listed name is *', () => {
    expect(varyNames(new Headers({ vary: "Accept, *" }))).toBe("*");
  });
});

describe("snapshotVary and varyMatches", () => {
  const snapshot = snapshotVary(["accept", "accept-language"], new Headers({ accept: "application/json" }));

  it("records each value, null for a header the request did not send", () => {
    expect(snapshot).toEqual([
      ["accept", "application/json"],
      ["accept-language", null],
    ]);
  });

  it("matches a request with the same values and the same absences", () => {
    expect(varyMatches(snapshot, new Headers({ accept: "application/json", "x-other": "1" }))).toBe(true);
  });

  it("does not match a different value or a header the snapshot recorded as absent", () => {
    expect(varyMatches(snapshot, new Headers({ accept: "text/html" }))).toBe(false);
    expect(varyMatches(snapshot, new Headers({ accept: "application/json", "accept-language": "en" }))).toBe(false);
  });

  it("matches anything when nothing varies", () => {
    expect(varyMatches([], new Headers({ accept: "x" }))).toBe(true);
  });
});
