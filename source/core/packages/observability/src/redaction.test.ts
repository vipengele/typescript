import { expect, test } from "vitest";
import { redactThrown } from "./redaction";

test("redactThrown redacts the secret properties of an error and its cause, keeping messages and stacks", () => {
  const cause = Object.assign(new Error("upstream refused"), { headers: { authorization: "Bearer inner" } });
  const message = `set-up failed\n${"x".repeat(10_000)}`;
  const thrown = Object.assign(new Error(message, { cause }), { headers: { authorization: "Bearer outer" } });

  const redacted = redactThrown(thrown);

  expect(JSON.stringify(redacted)).not.toContain("Bearer");
  expect(redacted).toMatchObject({ type: "Error", message, cause: { message: "upstream refused" } });
  expect(redacted.stack).toBe(thrown.stack);
});
