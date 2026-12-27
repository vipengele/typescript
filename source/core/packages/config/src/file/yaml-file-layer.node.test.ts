import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { type ConfigurationError, environmentLayer, isConfigurationError, loadConfiguration } from "../index";
import { problemsOf } from "../problems.test-support";
import { yamlFileLayer } from "./index";

// The package compiles without Node's types, so the parts of the built-ins used here are typed by hand.
type Builtins = {
  (
    id: "node:fs",
  ): {
    mkdtempSync(prefix: string): string;
    rmSync(path: string, options: { recursive: true; force: true }): void;
    writeFileSync(path: string, data: string): void;
  };
  (id: "node:os"): { tmpdir(): string };
};
const builtin = (globalThis as unknown as { process: { getBuiltinModule: Builtins } }).process.getBuiltinModule;
const { mkdtempSync, rmSync, writeFileSync } = builtin("node:fs");

const defaults = {
  name: "default",
  version: "0",
  debug: false,
  server: { port: 1, host: "localhost", maxRetries: 0 },
  tags: ["a"],
};

let directory: string;

beforeAll(() => {
  directory = mkdtempSync(`${builtin("node:os").tmpdir()}/config-`);
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let files = 0;

function write(yaml: string): string {
  const path = `${directory}/${files++}.yaml`;
  writeFileSync(path, yaml);
  return path;
}

const load = (yaml: string) => loadConfiguration(defaults, yamlFileLayer(write(yaml)));

/** The problem lines of loading `yaml`, with the file named `config.yaml`. */
function problems(yaml: string): string[] {
  const path = write(yaml);
  return problemsOf(() => loadConfiguration(defaults, yamlFileLayer(path))).map((line) => line.replaceAll(path, "config.yaml"));
}

describe("values", () => {
  test("nested and dotted keys mix, and each value has its file and line as source", () => {
    const path = write("server:\n  host: example.org\nserver.port: 80\nServer:\n  max-retries: 3\n");

    const { value, sources } = loadConfiguration(defaults, yamlFileLayer(path));

    expect(value.server).toEqual({ port: 80, host: "example.org", maxRetries: 3 });
    expect(sources.get("server.port")).toBe(`${path}:3`);
    expect(sources.get("server.max_retries")).toBe(`${path}:5`);
  });

  test.each(["1.10", "yes", "no", "0x10", "Null-ish", '""', '"null"', "'~'"])("%s is handed on as its text", (scalar) => {
    expect(load(`version: ${scalar}`).value.version).toBe(scalar.replaceAll(/["']/g, ""));
  });

  test("a quoted number is a number, and yes is not a boolean", () => {
    expect(load('server.port: "8080"').value.server.port).toBe(8080);
    expect(problems("debug: yes")).toEqual(['debug: invalid boolean "yes" from config.yaml:1']);
  });

  test("a list is a YAML list or comma-separated text, and empty text is empty", () => {
    expect(load("tags: [x, 1.10]").value.tags).toEqual(["x", "1.10"]);
    expect(load("tags:\n  - x,y\n").value.tags).toEqual(["x,y"]);
    expect(load("tags: x, y").value.tags).toEqual(["x", "y"]);
    expect(load('tags: ""').value.tags).toEqual([]);
    expect(load("tags: []").value.tags).toEqual([]);
  });

  test("a later layer wins over the file", () => {
    const layers = [yamlFileLayer(write("name: file")), environmentLayer("APP", { APP_NAME: "env" })];

    expect(loadConfiguration(defaults, ...layers).value.name).toBe("env");
  });

  test.each(["", "\n\n", "# only a comment\n", "---\n", "{}", "server: {}\n"])("%j sets nothing", (yaml) => {
    expect(load(yaml).value).toEqual(defaults);
  });

  test("a missing file sets nothing", () => {
    expect(loadConfiguration(defaults, yamlFileLayer(`${directory}/absent.yaml`)).value).toEqual(defaults);
  });

  test("an alias is followed", () => {
    expect(load("name: &n shared\nversion: *n\n").value.version).toBe("shared");
    expect(load("tags: [&t x, *t]").value.tags).toEqual(["x", "x"]);
    expect(load("name: &k version\n*k : 2\n").value.version).toBe("2");
  });

  test("__proto__ is ordinary data", () => {
    expect(problems("__proto__:\n  polluted: yes\n")).toEqual(['config.yaml:2: unknown key "__proto__.polluted"']);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    const own = loadConfiguration(JSON.parse('{"__proto__": "x"}') as object, yamlFileLayer(write("__proto__: y")));
    expect(Object.getOwnPropertyDescriptor(own.value, "__proto__")?.value).toBe("y");
  });
});

describe("problems", () => {
  test.each([
    ["server:\n  prot: 1", ['config.yaml:2: unknown key "server.prot"']],
    ["name: a\nprot: {}", ['config.yaml:2: unknown key "prot"']],
    ["server:\n  port: {}", ['config.yaml:2: key "server.port" without a value']],
    ["server: 5", ["server: invalid section from config.yaml:1"]],
    ["server.port:\n  deep: 1", ["server.port: invalid nested key from config.yaml:2"]],
    ["\nserver.port: abc", ['server.port: invalid number "abc" from config.yaml:2']],
  ])("%j is refused by key", (yaml, expected) => {
    expect(problems(yaml)).toEqual(expected);
  });

  test.each([
    ["db:\n  password: { value: hunter2 }", "db.password: invalid nested key from config.yaml:2"],
    ["db:\n  password: [hunter2]", "db.password: invalid string (a list) from config.yaml:2"],
    ["db: hunter2", "db: invalid section from config.yaml:1"],
  ])("%j is refused without its value", (yaml, message) => {
    const path = write(yaml);
    let thrown: unknown;
    try {
      loadConfiguration({ db: { password: "" } }, yamlFileLayer(path));
    } catch (error) {
      thrown = error;
    }

    expect(isConfigurationError(thrown)).toBe(true);
    const { problems } = thrown as ConfigurationError;
    expect(problems.map((problem) => problem.message.replaceAll(path, "config.yaml"))).toEqual([message]);
    expect(JSON.stringify(problems)).not.toContain("hunter2");
  });

  test.each([
    ["name: a\nname: b", 2, "name"],
    ["server.maxRetries: 1\nserver.max_retries: 2", 2, "server.max_retries"],
    ["server:\n  port: 1\nserver.port: 2", 3, "server.port"],
    ["server:\n  maxRetries: 1\nServer:\n  max_retries: 2", 4, "Server.max_retries"],
    ["server:\n  port: 1\nserver:\n  host: h", 3, "server"],
  ])("%j sets a key twice", (yaml, line, key) => {
    expect(problems(yaml)).toEqual([`config.yaml:${line}: duplicate key "${key}"`]);
  });

  test.each(["name:", "name: null", "name: ~", "name: NULL", "? name", "name: &n\n"])("%j has no value", (yaml) => {
    expect(problems(yaml)).toEqual(['config.yaml:1: key "name" without a value']);
  });

  const noValue = "config.yaml:1: a key without a value";
  const twice = "config.yaml:1: a duplicate key";
  const unknown = "config.yaml:1: an unknown key";
  const noItem = "config.yaml:1: a key has a list item without a value";
  const nestedList = "config.yaml:1: a key has a list or mapping inside its list";
  const nested = "database.password: invalid nested key from config.yaml:1";

  test.each([
    ["database: {password:hunter2, port: 5432}", [noValue]],
    ['database: {password:"hunter2"}', [noValue]],
    ["database: {password: {hunter2}}", [noValue]],
    ["database: {password: {hunter2: {}}}", [noValue]],
    ["database: {password:hunter2, password:hunter2}", [noValue, twice]],
    ["database: {password: {hunter2, hunter2}}", [noValue, twice]],
    ["database: {password: {hunter2: 1, hunter2: 2}}", [twice, nested]],
    ["database: {password: {hunter2: 1}, password.hunter2: 2}", [twice, nested]],
    ["database: {password:hunter2 port: 5432}", [unknown]],
    ["database: {password:hunter2: {}}", [unknown]],
    ["database: {password:hunter2: {a: 1}}", [unknown]],
    ["database: {password:hunter2: {<<: 1}}", [unknown]],
    ["database: {password: {hunter2: {<<: 1}}}", [unknown]],
    ["database: {password:hunter2: [~]}", [noItem, unknown]],
    ["database: {password: {hunter2: [~]}}", [noItem, nested]],
    ["database: {password: {hunter2: [[x]]}}", [nestedList, nested]],
    ["database: {password:hunter2: &r {again: *r}}", ["config.yaml:1: recursive alias"]],
    ["database: {password: {hunter2: &r {again: *r}}}", ["config.yaml:1: recursive alias"]],
  ])("%j does not quote a name that may hold a value", (yaml, expected) => {
    const path = write(yaml);
    let thrown: unknown;
    try {
      loadConfiguration({ database: { password: "", port: 0 } }, yamlFileLayer(path));
    } catch (error) {
      thrown = error;
    }

    expect(isConfigurationError(thrown)).toBe(true);
    const { problems } = thrown as ConfigurationError;
    expect(problems.map((problem) => problem.message.replaceAll(path, "config.yaml"))).toEqual(expected);
    expect(JSON.stringify(problems)).not.toContain("hunter2");
  });

  test.each([
    ["server: {prot: 1}", "server.prot", 'unknown key "server.prot"'],
    ["server: {max-retry: {}}", "server.max-retry", 'unknown key "server.max-retry"'],
    ["server: {<<: 1}", "server.<<", 'unknown key "server.<<"'],
    ["server: {prot: [~]}", "server.prot", 'key "server.prot" has a list item without a value'],
    ["server: &s {again: *s}", "server.again", "recursive alias"],
  ])("%j names the undeclared key", (yaml, key, reason) => {
    const path = write(yaml);
    const { problems } = yamlFileLayer(path).read([{ key: "server.port", type: "number" }]);

    expect(problems[0]).toEqual({ key, source: `${path}:1`, message: `${path}:1: ${reason}` });
  });

  test("a list item must be a scalar with a value", () => {
    expect(problems("tags:\n  - ~\n  -\n  - [x]\n  - {a: 1}\n")).toEqual([
      'config.yaml:2: key "tags" has a list item without a value',
      'config.yaml:3: key "tags" has a list item without a value',
      'config.yaml:4: key "tags" has a list or mapping inside its list',
      'config.yaml:5: key "tags" has a list or mapping inside its list',
    ]);
  });

  test.each(["- a", "just text", "~", "null", '""'])("%j at the top level is not a mapping", (yaml) => {
    expect(problems(yaml)).toEqual(["config.yaml:1: the top level must be a mapping"]);
  });

  test("a key must be a scalar", () => {
    expect(problems("name: a\n? [b]\n: c\n")).toEqual(["config.yaml:2: a key must be a scalar"]);
  });

  test.each([
    "name: !!str a",
    "name: !custom a",
    "name: !!int abc",
    "tags: !!set {a}",
    "server: !!map {}",
    "tags: ! [a]",
    "name: ! a",
    "name: !undeclared!x a",
  ])("the explicit tag in %j is refused", (yaml) => {
    expect(problems(`debug: true\n${yaml}`)).toEqual(["config.yaml:2: an explicit tag is not accepted"]);
  });

  test("<< is an unknown key, never a merge", () => {
    const yaml = "server: &s {port: 2}\n<<: *s\n";

    expect(problems(yaml)).toEqual(['config.yaml:2: unknown key "<<"']);
    expect(problems(`%YAML 1.1\n---\n${yaml}`)).toEqual(['config.yaml:4: unknown key "<<"']);
    expect(problems("<<: 1")).toEqual(['config.yaml:1: unknown key "<<"']);
  });

  test("a second document is refused", () => {
    expect(problems("name: a\n---\nname: b\n")).toEqual(["config.yaml:2: a second document is not accepted"]);
  });

  test("invalid YAML is named by its code and line, without the text of the file", () => {
    expect(problems('name: a\nversion: "secret')).toEqual(["config.yaml:2: invalid YAML (MISSING_CHAR)"]);
  });

  test("an unresolved alias is refused", () => {
    expect(problems("name: a\nversion: *secret")).toEqual(["config.yaml:2: unresolved alias"]);
  });

  test("aliases beyond the parser's limit are refused", () => {
    const bomb = ["a: &a [x, x, x, x, x, x, x, x, x]"];
    for (const [name, previous] of ["ba", "cb", "dc", "ed", "fe", "gf", "hg"]) {
      bomb.push(`${name}: &${name} [${Array(9).fill(`*${previous}`).join(", ")}]`);
    }

    expect(problems(bomb.join("\n"))).toEqual([expect.stringMatching(/^config\.yaml:\d+: too many aliases$/)]);
    expect(problems(`name: &n x\ntags: [${Array(200).fill("*n").join(", ")}]`)).toEqual(["config.yaml:2: too many aliases"]);
  });

  test("a recursive alias is refused", () => {
    expect(problems("server: &s\n  host: h\n  again: *s\n")).toEqual(["config.yaml:3: recursive alias"]);
    expect(problems("&top\nname: a\nagain: *top\n")).toEqual(["config.yaml:3: recursive alias"]);
    expect(problems("tags: &t [*t]")).toEqual(['config.yaml:1: key "tags" has a list or mapping inside its list']);
  });

  test("deeply nested collections are refused", () => {
    expect(problems(`name: ${"[".repeat(20000)}${"]".repeat(20000)}`).length).toBeGreaterThan(0);
  });

  test("nothing is printed", () => {
    const printed = [
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "log"),
      vi.spyOn((globalThis as unknown as { process: { emitWarning(warning: string): void } }).process, "emitWarning"),
    ];

    problems("name: !custom a");
    problems("%FOO bar\n---\n? {a: 1}\n: b\n");

    for (const spy of printed) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  test("a file that cannot be read is an error", () => {
    expect(problemsOf(() => loadConfiguration(defaults, yamlFileLayer(directory)))).toEqual([`${directory}: cannot be read (EISDIR)`]);
  });

  test("a runtime without getBuiltinModule cannot read files", () => {
    for (const process of [undefined, {}]) {
      vi.stubGlobal("process", process);

      const reading = yamlFileLayer("config.yaml").read([]);
      vi.unstubAllGlobals();

      expect(reading.problems.map((problem) => problem.message)).toEqual(["config.yaml: files cannot be read in this runtime"]);
    }
  });
});
