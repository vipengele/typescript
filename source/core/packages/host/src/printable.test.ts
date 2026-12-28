import { expect, test } from "vitest";
import { printable } from "./printable";

const WITHHELD = "A value that is not an Error was thrown. Its content is withheld.";

/** `error` with a stack that is the same in every runtime. */
function withStack<E extends Error>(error: E, stack: string): E {
  error.stack = stack;
  return error;
}

test("prints a stack that starts with the type and message as it is", () => {
  const error = withStack(new TypeError("first\nsecond"), "TypeError: first\nsecond\n    at run (app.js:1:2)");

  expect(printable(error)).toBe("TypeError: first\nsecond\n    at run (app.js:1:2)");
});

test("puts the type and message before a stack that does not start with them", () => {
  const error = withStack(new TypeError("first\nsecond"), "run@app.js:1:2");

  expect(printable(error)).toBe("TypeError: first\nsecond\nrun@app.js:1:2");
});

test("shows the class of an error whose stack names another type", () => {
  class SinkError extends Error {}
  const error = withStack(new SinkError("offline"), "Error: offline\n    at run (app.js:1:2)");

  expect(printable(error)).toBe("SinkError: offline\nError: offline\n    at run (app.js:1:2)");
});

test("takes a stack whose message only begins with the error's for one without its header", () => {
  const error = withStack(new Error("off"), "Error: offline\n    at run (app.js:1:2)");

  expect(printable(error)).toBe("Error: off\nError: offline\n    at run (app.js:1:2)");
});

test.each([
  ["Error\n    at run (app.js:1:2)", "Error\n    at run (app.js:1:2)"],
  ["run@app.js:1:2", "Error\nrun@app.js:1:2"],
  ["", "Error"],
])("prints an error without a message, its stack being %j", (stack, text) => {
  expect(printable(withStack(new Error(), stack))).toBe(text);
});

test("keeps a backslash before an n in a message and a stack", () => {
  const message = String.raw`cannot open C:\new\node_modules`;
  const stack = `Error: ${message}\n${String.raw`    at run (C:\new\node_modules\sink\index.js:1:2)`}`;

  expect(printable(withStack(new Error(message), stack))).toBe(stack);
});

test("prints a long message whole", () => {
  const message = "x".repeat(10_000);

  expect(printable(withStack(new Error(message), ""))).toBe(`Error: ${message}`);
});

test("prints the causes and the errors of an AggregateError", () => {
  const root = withStack(new RangeError("root"), "RangeError: root\n    at a (app.js:1:2)");
  const middle = withStack(new Error("middle", { cause: root }), "b@app.js:3:4");
  const one = withStack(new Error("one", { cause: "secret" }), "");
  const all = withStack(new AggregateError([one, "secret"], "all", { cause: middle }), "AggregateError: all\n    at c (app.js:5:6)");

  expect(printable(all)).toBe(
    [
      "AggregateError: all",
      "    at c (app.js:5:6)",
      "Caused by: Error: middle",
      "b@app.js:3:4",
      "Caused by: RangeError: root",
      "    at a (app.js:1:2)",
      "errors[0]: Error: one",
      `Caused by: ${WITHHELD}`,
      `errors[1]: ${WITHHELD}`,
    ].join("\n"),
  );
});

test("leaves out the code and every other property of an error and its cause", () => {
  const properties = { code: "E_SECRET", apikey: "K123", config: { headers: { authorization: "Bearer inner" } } };
  const cause = Object.assign(withStack(new Error("refused"), ""), properties);
  const error = Object.assign(withStack(new Error("offline", { cause }), ""), properties);

  expect(printable(error)).toBe("Error: offline\nCaused by: Error: refused");
});

test.each([
  ["a string", "token K123"],
  ["an object", { apikey: "K123" }],
  ["undefined", undefined],
  ["a deeply nested JSON string", "[".repeat(100_000) + "]".repeat(100_000)],
])("withholds %s that was thrown", (_kind, thrown) => {
  expect(printable(thrown)).toBe(WITHHELD);
});
