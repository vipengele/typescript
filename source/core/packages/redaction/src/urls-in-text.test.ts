// biome-ignore-all lint/security/noSecrets: every fixture is a text quoting URLs, flagged only for its entropy
import { describe, expect, test } from "vitest";
import { secretKeys } from "./secret-keys";
import { redactUrlsInText } from "./urls-in-text";

describe("redactUrlsInText", () => {
  test.each([
    ["no URL", "nothing to see", "nothing to see"],
    ["a URL ending a sentence", "see https://a.test/?token=s3cr3t.", "see https://a.test/?token=[REDACTED]."],
    ["a parenthesised URL", "(https://a.test/a(b)?token=s3cr3t)", "(https://a.test/a(b)?token=[REDACTED])"],
    ["a quoted URL", "'https://a.test/?token=s3cr3t' failed", "'https://a.test/?token=[REDACTED]' failed"],
    ["a separator with no scheme", "1+://z https://a.test/?token=s3cr3t", "1+://z https://a.test/?token=[REDACTED]"],
    [
      "a nested URL with userinfo",
      "https://a.test/x?next=https://u:pw@b.test/",
      "https://a.test/x?next=https://[REDACTED]:[REDACTED]@b.test/",
    ],
    [
      "a parameter after a nested URL",
      "https://a.test/?next=https://b.test/&token=s3cr3t",
      "https://a.test/?next=https://b.test/&token=[REDACTED]",
    ],
    [
      "URLs on several lines",
      "Error: https://a.test/?token=s3cr3t\n    at f (https://b.test/app.js?token=s3cr3t)",
      "Error: https://a.test/?token=[REDACTED]\n    at f (https://b.test/app.js?token=[REDACTED])",
    ],
  ])("redacts a text with %s", (_label, text, expected) => {
    expect(redactUrlsInText(text, secretKeys)).toBe(expected);
  });

  test("matches parameters with the given policy, and always replaces userinfo", () => {
    expect(redactUrlsInText("https://u@a.test/?token=a&sig=b", { keys: ["sig"] })).toBe(
      "https://[REDACTED]@a.test/?token=a&sig=[REDACTED]",
    );
  });

  test("cuts the text after redacting it, so userinfo at the cut is replaced", () => {
    const result = redactUrlsInText(`${"x".repeat(8180)} https://alice:hunter2@a.test/`, secretKeys);

    expect(result).toBe(`${"x".repeat(8180)} https://[RE…[truncated]`);
  });
});
