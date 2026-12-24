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
    [
      "an encoded nested URL with userinfo",
      "https://a.test/?next=https%3A%2F%2Fu%3Apw%40b.test%2F&page=2",
      "https://a.test/?next=https%3A%2F%2F%5BREDACTED%5D%3A%5BREDACTED%5D%40b.test%2F&page=2",
    ],
    [
      "a nested URL encoded with lower-case hex",
      "https://a.test/?next=https%3a%2f%2fu%3apw%40b.test%2f",
      "https://a.test/?next=https%3A%2F%2F%5BREDACTED%5D%3A%5BREDACTED%5D%40b.test%2F",
    ],
    [
      "a nested URL with only its slashes encoded",
      "https://a.test/?next=https:%2F%2Fu:pw@b.test",
      "https://a.test/?next=https%3A%2F%2F%5BREDACTED%5D%3A%5BREDACTED%5D%40b.test",
    ],
    [
      "a secret parameter of an encoded nested URL",
      "https://a.test/#next=https%3A%2F%2Fb.test%2F%3Ftoken%3Ds3cr3t%26page%3D2",
      "https://a.test/#next=https%3A%2F%2Fb.test%2F%3Ftoken%3D%5BREDACTED%5D%26page%3D2",
    ],
    [
      "an encoded nested URL that cannot be decoded",
      "https://a.test/?next=https%3A%2F%2Fu%3Apw%40b.test%2F%E0&page=2",
      "https://a.test/?next=[REDACTED]&page=2",
    ],
    [
      "an encoded nested URL beside a lone surrogate",
      "https://a.test/?next=https%3A%2F%2Fu%3Apw%40b.test%2F\ud800&page=2",
      "https://a.test/?next=[REDACTED]&page=2",
    ],
    [
      "a nested URL with only its userinfo encoded",
      "https://a.test/?next=https://u%3Apw%40b.test",
      "https://a.test/?next=https%3A%2F%2F%5BREDACTED%5D%3A%5BREDACTED%5D%40b.test",
    ],
    [
      "a nested URL with only its query encoded",
      "https://a.test/?next=https://b.test/%3Ftoken%3Ds3cr3t",
      "https://a.test/?next=https%3A%2F%2Fb.test%2F%3Ftoken%3D%5BREDACTED%5D",
    ],
    [
      "an encoded nested URL with backslashes",
      "https://a.test/?next=https%3A%5C%5Cu%3Apw%40b.test",
      "https://a.test/?next=https%3A%5C%5C%5BREDACTED%5D%3A%5BREDACTED%5D%40b.test",
    ],
    [
      "a secret parameter after a space in an encoded nested URL",
      "https://a.test/?next=https%3A%2F%2Fb.test%2F%3Fq%3Da+b%26token%3Ds3cr3t",
      "https://a.test/?next=https%3A%2F%2Fb.test%2F%3Fq%3Da%20b%26token%3D%5BREDACTED%5D",
    ],
    [
      "a password holding a + beside encoded slashes",
      "https://a.test/?next=https:%2F%2Fu:p+w@b.test",
      "https://a.test/?next=https%3A%2F%2F%5BREDACTED%5D%3A%5BREDACTED%5D%40b.test",
    ],
    [
      "a secret parameter after quotes in an encoded nested URL",
      "https://a.test/?next=https%3A%2F%2Fb.test%2F%3Fq%3D%22x%22%26token%3Ds3cr3t",
      "https://a.test/?next=https%3A%2F%2Fb.test%2F%3Fq%3D%22x%22%26token%3D%5BREDACTED%5D",
    ],
    ["a password holding a = and an encoded separator", "https://u:p=x%3A%2F%2Fy@host/", "https://[REDACTED]:[REDACTED]@host/"],
    ["a balanced ) ending a parameter", "https://a.test/?token=a(s3cr3t)", "https://a.test/?token=[REDACTED]"],
    ["one ) more than the URL opens", "(see https://a.test/?token=a(s3cr3t))", "(see https://a.test/?token=[REDACTED])"],
    ["a quoted URL holding a pair of quotes", "'https://a.test/?token='s3cr3t''", "'https://a.test/?token=[REDACTED]'"],
    ["a one-letter scheme after a space", "to h://a.test/?token=s3cr3t", "to h://a.test/?token=[REDACTED]"],
  ])("redacts a text with %s", (_label, text, expected) => {
    expect(redactUrlsInText(text, secretKeys)).toBe(expected);
  });

  test.each([
    ["before userinfo", "://u@a.test"],
    ["between quotes", 'no "://" here'],
  ])("keeps a separator with no scheme %s as written", (_label, text) => {
    expect(redactUrlsInText(text, secretKeys)).toBe(text);
  });

  test("keeps an encoded nested URL with nothing to redact as written", () => {
    const text = "https://a.test/?next=https%3a%2F%2Fb.test%2F~x+y%3Fpage%3D2&bad=%E0";

    expect(redactUrlsInText(text, secretKeys)).toBe(text);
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
