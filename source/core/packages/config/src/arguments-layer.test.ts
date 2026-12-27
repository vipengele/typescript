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
    expect(sources.get("server.max_retries")).toBe("argument --server.max_retries");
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

  test("aliases that match each other or a declared key are accepted when they share its target", () => {
    const aliases = { "d-v": "debug", DV: "De-bug", Name: "name" };

    expect(load(["--dv", "--name", "n"], aliases).value).toMatchObject({ debug: true, name: "n" });
  });

  test("an alias maps an argument name to a key", () => {
    const { value, sources } = load(["--v", "--PORT", "1"], { v: "debug", port: "server.port" });

    expect(value).toMatchObject({ debug: true, server: { port: 1 } });
    expect(sources.get("server.port")).toBe("argument --port");
  });
});

describe("errors", () => {
  test.each([
    [["--server.prot"], 'argument 1: unknown key in "server"'],
    [["--server.prot=secret"], 'argument 1: unknown key in "server"'],
    [["--server.prot", "secret"], 'argument 1: unknown key in "server"'],
    [["--"], "argument 1: unknown key"],
    [["--name"], "argument --name: missing value"],
    [["--name", "--debug"], "argument --name: missing value"],
    [["--server"], "argument --server: missing value"],
    [["-psecret"], "argument 1: single-dash arguments are not accepted"],
    [["--debug", "secret"], "argument 2: unexpected positional argument"],
    [["--server=secret"], "server: invalid section from argument --server"],
    [["--name.first", "b"], "name: invalid nested key from argument 1"],
  ])("%j", (args, problem) => {
    expect(problemsOf(() => load(args))).toEqual([problem]);
  });

  test("a declared key or alias after an argument without a value is read as an argument", () => {
    expect(problemsOf(() => load(["--nmae", "--PORT=abc", "--nmae", "--debug"], { port: "server.port" }))).toEqual([
      "argument 1: unknown key",
      "argument 3: unknown key",
      'server.port: invalid number "abc" from argument --port',
    ]);
  });

  test("a missing value names the declared key as it is declared", () => {
    const { problems } = argumentsLayer(["--Max-Retries"]).read([{ key: "max_retries", type: "number" }]);

    expect(problems).toStrictEqual([
      { key: "max_retries", source: "argument --max_retries", message: "argument --max_retries: missing value" },
    ]);
  });

  test.each([
    [{ v: "debug", V: "name" }, ["alias V: same name as alias v"]],
    [{ "max-r": "server.max_retries", maxR: "server.port" }, ["alias maxR: same name as alias max-r"]],
    [{ Name: "server.port" }, ["alias Name: same name as key name"]],
    [{ SERVER: "name" }, ["alias SERVER: same name as section server"]],
    [{ "server.Max-Retries": "server.port" }, ["alias server.Max-Retries: same name as key server.max_retries"]],
  ])("an alias colliding with another name is a problem, with no argument given: %j", (aliases, problems) => {
    expect(problemsOf(() => load([], aliases))).toEqual(problems);
  });

  test("an alias of an undeclared key is unknown", () => {
    expect(problemsOf(() => load(["--p=1"], { p: "nope" }))).toEqual(["argument 1: unknown key"]);
  });
});
