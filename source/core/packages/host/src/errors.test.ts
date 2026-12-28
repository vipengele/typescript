import { VipengeleError } from "@vipengele/ts-core-common";
import { describe, expect, test } from "vitest";
import { HostError, isHostError } from "./errors";

describe("isHostError", () => {
  test("accepts a HostError, and one another copy of the package raised", () => {
    const error = new HostError("host.not-ready", "not yet");

    expect(error).toBeInstanceOf(VipengeleError);
    expect(error.message).toBe("not yet");
    expect(isHostError(error)).toBe(true);
    expect(isHostError(Object.assign(new Error("copy"), { code: "host.not-ready" }))).toBe(true);
  });

  test("refuses any other value", () => {
    expect(isHostError(new Error("plain"))).toBe(false);
    expect(isHostError(Object.assign(new Error("other"), { code: "config.invalid" }))).toBe(false);
    expect(isHostError({ code: "host.not-ready" })).toBe(false);
  });
});
