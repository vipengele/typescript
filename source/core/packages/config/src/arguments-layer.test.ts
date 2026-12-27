import { describe, expect, test } from "vitest";
import { argumentsLayer, loadConfiguration } from "./index";
import { problemsOf } from "./problems.test-support";

const defaults = { server: { port: 80, maxRetries: 3 }, name: "x", debug: false, tags: ["a"] };

const load = (args: string[], aliases?: Record<string, string>) =>
  loadConfiguration(defaults, argumentsLayer(args, aliases === undefined ? {} : { aliases }));

describe("accepted forms", () => {
  test("--key=value and --key value", () => {
    const { value, sources } = load(["--server.port=8080", "--Server.Max-Retries", "-5", "--name=a=b", "--tags", "p,q"]);

    expect(value).toEqual({ server: { port: 8080, maxRetries: -5 }, name: "a=b", debug: false, tags: ["p", "q"] });
    expect(sources.get("server.max_retries")).toBe("argument --Server.Max-Retries");
  });

  test("--key alone sets a boolean, which takes a value only after =", () => {
    expect(load(["--debug", "--name", "n"]).value).toMatchObject({ debug: true, name: "n" });
    expect(load(["--debug=false"]).value.debug).toBe(false);
  });

  test("an empty value after = is a value", () => {
    expect(load(["--name="]).value.name).toBe("");
  });

  test("a repeated key takes the last, however it is spelled", () => {
    expect(load(["--server.port=abc", "--SERVER.PORT", "2", "--p=3"], { p: "server.port" }).value.server.port).toBe(3);
  });

  test("an alias maps an argument name to a key", () => {
    const { value, sources } = load(["--v", "--PORT", "1"], { v: "debug", port: "server.port" });

    expect(value).toMatchObject({ debug: true, server: { port: 1 } });
    expect(sources.get("server.port")).toBe("argument --PORT");
  });
});

describe("errors", () => {
  test.each([
    [["--server.prot"], "argument --server.prot: unknown key"],
    [["--server.prot=secret"], "argument --server.prot: unknown key"],
    [["--server.prot", "secret"], "argument --server.prot: unknown key"],
    [["--"], "argument --: unknown key"],
    [["--name"], "argument --name: missing value"],
    [["--name", "--debug"], "argument --name: missing value"],
    [["--server"], "argument --server: missing value"],
    [["-psecret"], "argument 1: single-dash arguments are not accepted"],
    [["--debug", "secret"], "argument 2: unexpected positional argument"],
    [["--server=secret"], "server: invalid section from argument --server"],
    [["--name.first", "b"], "name: invalid nested key from argument --name.first"],
  ])("%j", (args, problem) => {
    expect(problemsOf(() => load(args))).toEqual([problem]);
  });

  describe.each([
    ["a PEM key", "-----BEGIN PRIVATE KEY-----\nMIIEsecret"],
    ["a PEM key with padding", "-----BEGIN PRIVATE KEY-----\nMIIEsecret="],
    ["a token", "--abcDEF123"],
    ["a token under a declared key's name", "--name.abcDEF123"],
    ["a token under a section's name", "--server.abcDEF123"],
  ])("%s given as the value of an argument", (_, secret) => {
    test.each(["--name", "--nmae", "--nmae=", "--server", "--name.first", "-password", "-password=", "password", "password="])(
      "after %s is named by its position",
      (argument) => {
        const reading = argumentsLayer([argument, secret]).read([
          { key: "name", type: "string" },
          { key: "server.port", type: "number" },
        ]);

        expect(reading.problems[1]).toEqual({ source: "argument 2", message: "argument 2: unknown key" });
        expect(JSON.stringify(reading)).not.toMatch(/PRIVATE KEY|MIIE|abcDEF/);
      },
    );
  });

  test.each([
    ["--name=", { name: "" }],
    ["--debug=", { debug: "" }],
  ])("a token after %s, which sets an empty value, is named by its position", (argument, set) => {
    const reading = argumentsLayer([argument, "--abcDEF123"]).read([
      { key: "name", type: "string" },
      { key: "debug", type: "boolean" },
    ]);

    expect(Object.fromEntries(reading.values.map(({ key, text }) => [key, text]))).toEqual(set);
    expect(reading.problems).toEqual([{ source: "argument 2", message: "argument 2: unknown key" }]);
  });

  test.each(["-p=x", "p=x", "--name=x", "--debug"])(
    "after %s, which holds its own value, an unknown argument is named by its text",
    (argument) => {
      expect(problemsOf(() => load([argument, "--typo"])).at(-1)).toBe("argument --typo: unknown key");
    },
  );

  test("each of a chain of possible values is named by its position", () => {
    expect(problemsOf(() => load(["--name", "--abc", "--server", "--def", "value", "--ghi"]))).toEqual([
      "argument --name: missing value",
      "argument 2: unknown key",
      "argument 3: unknown key",
      "argument 4: unknown key",
      "argument --ghi: unknown key",
    ]);
  });

  test("a declared key or alias where a value is expected is read as an argument", () => {
    expect(problemsOf(() => load(["--nmae", "--port=abc", "--nmae", "--debug"], { port: "server.port" }))).toEqual([
      "argument --nmae: unknown key",
      "argument --nmae: unknown key",
      'server.port: invalid number "abc" from argument --port',
    ]);
  });

  test("an alias of an undeclared key is unknown", () => {
    expect(problemsOf(() => load(["--p=1"], { p: "nope" }))).toEqual(["argument --p: unknown key"]);
  });
});
