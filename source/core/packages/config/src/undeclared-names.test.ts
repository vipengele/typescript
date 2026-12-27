import { afterEach, expect, test, vi } from "vitest";
import { yamlFileLayer } from "./file";
import { argumentsLayer, type ConfigurationError, type ConfigurationLayer, isConfigurationError, loadConfiguration } from "./index";

const defaults = { database: { password: "", port: 0 }, apiTokens: { default: "" }, name: "", debug: false };

afterEach(() => {
  vi.unstubAllGlobals();
});

function errorOf(layer: ConfigurationLayer): ConfigurationError {
  try {
    loadConfiguration(defaults, layer);
  } catch (error) {
    if (isConfigurationError(error)) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a ConfigurationError");
}

function errorOfFile(yaml: string): ConfigurationError {
  vi.stubGlobal("process", { getBuiltinModule: () => ({ readFileSync: () => yaml }) });
  return errorOf(yamlFileLayer("config.yaml"));
}

const PEM = "-----BEGIN PRIVATE KEY-----\nMIIEhunter2=";
const unknown = "config.yaml:1: unknown key";
const inDatabase = 'config.yaml:1: unknown key in "database"';
const noValue = "config.yaml:1: a key without a value";
const twice = "config.yaml:1: a duplicate key";
const nested = "database.password: invalid nested key from config.yaml:1";

const inArguments: [string[], string[]][] = [
  [["--database.password:hunter2"], ['argument 1: unknown key in "database"']],
  [["--database.password hunter2"], ['argument 1: unknown key in "database"']],
  [["--pasword", "hunter2"], ["argument 1: unknown key"]],
  [["--hunter2=x"], ["argument 1: unknown key"]],
  [["--debug", "--hunter2"], ["argument 2: unknown key"]],
  ...["--hunter2", PEM].flatMap((secret): [string[], string[]][] => [
    [
      ["--name", secret],
      ["argument --name: missing value", "argument 2: unknown key"],
    ],
    [["--name=", secret], ["argument 2: unknown key"]],
    [
      ["--nmae", secret],
      ["argument 1: unknown key", "argument 2: unknown key"],
    ],
    [
      ["-password", secret],
      ["argument 1: single-dash arguments are not accepted", "argument 2: unknown key"],
    ],
    [
      ["password", secret],
      ["argument 1: unexpected positional argument", "argument 2: unknown key"],
    ],
  ]),
  [
    ["--name", "--database.hunter2"],
    ["argument --name: missing value", 'argument 2: unknown key in "database"'],
  ],
  [
    ["--name", "--name.hunter2"],
    ["argument --name: missing value", "argument 2: missing value"],
  ],
  [["--name.hunter2=x"], ["name: invalid nested key from argument 1"]],
  [["-phunter2"], ["argument 1: single-dash arguments are not accepted"]],
  [["hunter2"], ["argument 1: unexpected positional argument"]],
];

const inFile: [string, string[]][] = [
  ["database: {password:hunter2, port: 5432}", [noValue]],
  ['database: {password:"hunter2"}', [noValue]],
  ["database: {password:hunter2, password:hunter2}", [noValue, twice]],
  ["database: {password:hunter2 port: 5432}", [inDatabase]],
  ["database: {password:hunter2: {<<: 1}}", [inDatabase]],
  ["database: {password:hunter2: [~]}", ["config.yaml:1: a key has a list item without a value", inDatabase]],
  ["database: {password:hunter2: &r {again: *r}}", ["config.yaml:1: recursive alias"]],
  ["database: {password: {hunter2}}", [noValue]],
  ["database: {password: {hunter2: 1, hunter2: 2}}", [twice, nested]],
  ["database: {password: {hunter2: {<<: 1}}}", [inDatabase]],
  ["database: {password: {hunter2: [~]}}", ["config.yaml:1: a key has a list item without a value", nested]],
  ["database: {password: {hunter2: [[x]]}}", ["config.yaml:1: a key has a list or mapping inside its list", nested]],
  ["database: {password: {hunter2: &r {again: *r}}}", ["config.yaml:1: recursive alias"]],
  ["database: {pasword: {hunter2: 1}}", [inDatabase]],
  ["api_tokens: {hunter2: alice}", ['config.yaml:1: unknown key in "api_tokens"']],
  ["tokens: {hunter2: alice}", [unknown]],
  ["hunter2: alice", [unknown]],
  ["database:\n  password: &p hunter2\n  *p : 5432", ['config.yaml:3: unknown key in "database"']],
  ["database: {password: &p hunter2}\n*p : 5432", ["config.yaml:2: unknown key"]],
];

test.each([
  ...inArguments.map(([args, messages]) => ({ given: args, messages, load: () => errorOf(argumentsLayer(args)) })),
  ...inFile.map(([yaml, messages]) => ({ given: yaml, messages, load: () => errorOfFile(yaml) })),
])("a secret where a name belongs is not printed: $given", ({ messages, load }) => {
  const error = load();

  expect(error.problems.map((problem) => problem.message)).toEqual(messages);
  expect(JSON.stringify(error.problems) + error.message).not.toMatch(/hunter2|PRIVATE KEY/);
});

test("an unknown key of any layer is given by its source, without a key", () => {
  const layer = { read: () => ({ values: [{ key: "database.hunter2", text: "x", source: "vault" }], problems: [] }) };

  expect(errorOf(layer).problems).toStrictEqual([{ source: "vault", message: 'vault: unknown key in "database"' }]);
  expect(errorOf(argumentsLayer(["--Database.hunter2=x"])).problems).toStrictEqual([
    { source: "argument 1", message: 'argument 1: unknown key in "database"' },
  ]);
  expect(errorOf(argumentsLayer(["--name=a", "--debug", "--prot=1"])).problems).toStrictEqual([
    { source: "argument 3", message: "argument 3: unknown key" },
  ]);
  expect(errorOfFile("name: a\nprot: 1").problems).toStrictEqual([{ source: "config.yaml:2", message: "config.yaml:2: unknown key" }]);
});

test.each([
  ["Database: {prot: 1}", "database"],
  ["Database.prot: 1", "database"],
  ["API-Tokens:\n  a: {b: {c: 1}}", "api_tokens"],
  ["database: {password: {<<: 1}}", "database"],
])("%j names the nearest declared section by its canonical name", (yaml, section) => {
  expect(errorOfFile(yaml).problems.map((problem) => problem.message)).toEqual([
    expect.stringMatching(new RegExp(`^config\\.yaml:\\d: unknown key in "${section}"$`)),
  ]);
});

test.each([
  ["name: a\nName: b", "name", 'duplicate key "name"'],
  ["\nName: ~", "name", 'key "name" without a value'],
  ["\nAPI-Tokens: {Default: [~]}", "api_tokens.default", 'key "api_tokens.default" has a list item without a value'],
  ["&top\nDatabase: *top", "database", "recursive alias"],
])("%j names the declared key by its canonical name", (yaml, key, reason) => {
  expect(errorOfFile(yaml).problems[0]).toStrictEqual({ key, source: "config.yaml:2", message: `config.yaml:2: ${reason}` });
});

test("the nearest of several declared sections is named", () => {
  vi.stubGlobal("process", { getBuiltinModule: () => ({ readFileSync: () => "server: {TLS: {a: {b: 1}}}" }) });
  const { problems } = yamlFileLayer("config.yaml").read([{ key: "server.tls.port", type: "number" }]);

  expect(problems).toStrictEqual([{ source: "config.yaml:1", message: 'config.yaml:1: unknown key in "server.tls"' }]);
});
