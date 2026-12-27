import { describe, expect, expectTypeOf, test } from "vitest";
import { argumentsLayer, type ConfigurationKey, type ConfigurationLayer, environmentLayer, loadConfiguration } from "./index";
import { problemsOf } from "./problems.test-support";

const layerOf = (entries: Record<string, string | readonly string[]>, source = "test"): ConfigurationLayer => ({
  read: () => ({ values: Object.entries(entries).map(([key, text]) => ({ key, text, source })), problems: [] }),
});

const keysOf = (defaults: object): readonly ConfigurationKey[] => {
  let seen: readonly ConfigurationKey[] = [];
  loadConfiguration(defaults, {
    read: (keys) => {
      seen = keys;
      return { values: [], problems: [] };
    },
  });
  return seen;
};

describe("keys", () => {
  test("are declared in dotted snake_case with their types", () => {
    const defaults = { server: { maxRetries: 3, "read-timeout": "1s", HTTPPort: 80 }, oauth2Client: true, hosts: [] };

    expect(keysOf(defaults)).toEqual([
      { key: "server.max_retries", type: "number" },
      { key: "server.read_timeout", type: "string" },
      { key: "server.http_port", type: "number" },
      { key: "oauth2_client", type: "boolean" },
      { key: "hosts", type: "list" },
    ]);
  });

  test.each(["server.max_retries", "SERVER.MaxRetries", "Server.max-retries", "server.maxretries"])(
    "%s matches and the result keeps the defaults' property names",
    (name) => {
      const { value, sources } = loadConfiguration({ server: { maxRetries: 3 } }, layerOf({ [name]: "5" }));

      expect(value).toEqual({ server: { maxRetries: 5 } });
      expect([...sources]).toEqual([["server.max_retries", "test"]]);
    },
  );

  test("a dot always separates levels", () => {
    expect(problemsOf(() => loadConfiguration({ serverPort: 1 }, layerOf({ "server.port": "2" })))).toEqual(["test: unknown key"]);
  });

  test.each([
    [{ maxRetries: 1, max_retries: 2 }, "max_retries: same key as max_retries in defaults"],
    [{ maxretries: 1, maxRetries: 2 }, "max_retries: same key as maxretries in defaults"],
    [{ server: { a: 1 }, Server: { b: 2 } }, "server: same key as server in defaults"],
    [{ a: { b_c: 1 }, a_b: { c: 2 } }, "a_b.c: same environment name as a.b_c in defaults"],
    [{ "a.b": 1 }, "a.b: unsupported property name in defaults"],
    [{ _: 1 }, "_: unsupported property name in defaults"],
  ])("defaults %j fail the load", (defaults, problem) => {
    expect(problemsOf(() => loadConfiguration(defaults))).toEqual([problem]);
  });
});

describe("values", () => {
  test.each([
    null,
    undefined,
    () => 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    1n,
    new Date(0),
    [{}],
    [null],
    [1, "a"],
    [["a"]],
    new Array(1),
  ])("a default of %s is refused", (fallback) => {
    expect(problemsOf(() => loadConfiguration({ key: fallback }))).toEqual(["key: unsupported value in defaults"]);
  });

  test.each([[[]], "text", null])("defaults that are %j are refused", (defaults) => {
    expect(problemsOf(() => loadConfiguration(defaults as unknown as object))).toEqual(["defaults: not a plain object"]);
  });

  test("an object without a prototype is a plain object", () => {
    const defaults = Object.assign(Object.create(null) as object, { a: 1 });

    expect(loadConfiguration(defaults).value).toEqual({ a: 1 });
  });

  test.each([
    ["12", 12],
    ["-1.5", -1.5],
    ["+.5", 0.5],
    ["2.", 2],
    ["1E3", 1000],
    ["010", 10],
  ])("number text %j is %d", (text, expected) => {
    expect(loadConfiguration({ n: 0 }, layerOf({ n: text })).value.n).toBe(expected);
  });

  test.each(["", "abc", "0x10", "0b1", "Infinity", "-Infinity", "NaN", "1e999", " 1", "1 ", "1_000", "."])(
    "number text %j is refused",
    (text) => {
      expect(problemsOf(() => loadConfiguration({ n: 0 }, layerOf({ n: text })))).toEqual([
        `n: invalid number ${JSON.stringify(text)} from test`,
      ]);
    },
  );

  test.each([
    ["true", true],
    ["TRUE", true],
    ["1", true],
    ["False", false],
    ["0", false],
  ])("boolean text %j is %s", (text, expected) => {
    expect(loadConfiguration({ b: !expected }, layerOf({ b: text })).value.b).toBe(expected);
  });

  test.each(["", "yes", "no", "2", " true"])("boolean text %j is refused", (text) => {
    expect(problemsOf(() => loadConfiguration({ b: false }, layerOf({ b: text })))).toEqual([
      `b: invalid boolean ${JSON.stringify(text)} from test`,
    ]);
  });

  test("a string is taken as written", () => {
    expect(loadConfiguration({ version: "" }, layerOf({ version: " 1.10 " })).value.version).toBe(" 1.10 ");
  });

  test("a list is text split on commas with items trimmed, or the items themselves", () => {
    const defaults = { a: ["x"], b: [1], c: [true], d: ["x"] };
    const { value } = loadConfiguration(defaults, layerOf({ a: " p , q ,", b: "1, 2", c: ["0", "1"], d: "" }));

    expect(value).toEqual({ a: ["p", "q", ""], b: [1, 2], c: [false, true], d: [] });
  });

  test("an empty default list holds strings", () => {
    expect(loadConfiguration({ a: [] as string[] }, layerOf({ a: "1,true" })).value.a).toEqual(["1", "true"]);
  });

  test("every bad item of a list is a problem", () => {
    expect(problemsOf(() => loadConfiguration({ n: [1] }, layerOf({ n: "a,2,b" })))).toEqual([
      'n: invalid number "a" from test',
      'n: invalid number "b" from test',
    ]);
  });

  test("a later layer wins key by key and replaces a list whole", () => {
    const { value, sources } = loadConfiguration(
      { a: 1, b: 2, c: 3, list: [1, 2, 3] },
      layerOf({ a: "10", b: "20", list: "4,5" }, "one"),
      layerOf({ b: "200", list: "6" }, "two"),
    );

    expect(value).toEqual({ a: 10, b: 200, c: 3, list: [6] });
    expect(Object.fromEntries(sources)).toEqual({ a: "one", b: "two", c: "defaults", list: "two" });
  });

  test("items for a key holding one value are a type error that leaves them out", () => {
    expect(problemsOf(() => loadConfiguration({ s: "" }, layerOf({ s: ["a", "b"] })))).toEqual(["s: invalid string (a list) from test"]);
  });

  test("text for a section and nested keys under a value are type errors", () => {
    const load = () => loadConfiguration({ server: { tls: { port: 1 } } }, layerOf({ Server: "a", "server.TLS.port.x.y": "b" }));

    expect(problemsOf(load)).toEqual(["server: invalid section from test", "server.tls.port: invalid nested key from test"]);
  });

  test("a quoted value is JSON-escaped and cut to 100 characters", () => {
    const text = `"\n${"x".repeat(200)}`;

    expect(problemsOf(() => loadConfiguration({ n: 0 }, layerOf({ n: text })))).toEqual([
      `n: invalid number "\\"\\n${"x".repeat(98)}" from test`,
    ]);
  });

  test("a password in a quoted URL is redacted before the cut drops its @", () => {
    const password = "hunter2-".repeat(12);
    const text = `postgres://orders:${password}@db.internal/orders`;
    const problems = problemsOf(() => loadConfiguration({ server: { port: 80 } }, layerOf({ "server.port": text })));

    expect(text.indexOf("@")).toBeGreaterThan(100);
    expect(JSON.stringify(problems)).not.toContain("hunter2");
    expect(problems[0]).toContain("@db.internal/orders");
  });

  test("a password holding a comma is not shown in pieces by a list key", () => {
    const text = `postgres://${"orders:hunter,two22"}@db.internal/orders`;
    const problems = problemsOf(() => loadConfiguration({ ports: [80] }, layerOf({ ports: text })));

    expect(problems).toEqual([`ports: invalid number "postgres://${"[REDACTED]:[REDACTED]"}@db.internal/orders" from test`]);
  });

  test("each bad item of a list with nothing to redact has its own problem", () => {
    const problems = problemsOf(() => loadConfiguration({ ports: [80] }, layerOf({ ports: "80,abc,x" })));

    expect(problems).toEqual(['ports: invalid number "abc" from test', 'ports: invalid number "x" from test']);
  });

  test("each item of a list given as an array is redacted by itself", () => {
    const url = `postgres://${"orders:hunter2"}@db.internal/orders`;
    const problems = problemsOf(() => loadConfiguration({ ports: [80] }, layerOf({ ports: [url, "abc"] })));

    expect(problems).toEqual([
      `ports: invalid number "postgres://${"[REDACTED]:[REDACTED]"}@db.internal/orders" from test`,
      'ports: invalid number "abc" from test',
    ]);
  });

  test("a list longer than the redaction's cut is converted whole", () => {
    const ports = Array.from({ length: 5000 }, (_, index) => index);
    const { value } = loadConfiguration({ ports: [80] }, layerOf({ ports: ports.join(",") }));

    expect(value.ports).toEqual(ports);
  });

  test("a bad item past the redaction's cut fails a long list", () => {
    const text = `${"8080,".repeat(5000)}abc`;
    const problems = problemsOf(() => loadConfiguration({ ports: [80] }, layerOf({ ports: text })));

    expect(problems).toEqual([`ports: invalid number "${text.slice(0, 100)}" from test`]);
  });

  test.each([
    [
      "a URL with its userinfo masked",
      `postgres://${"orders:hunter2"}@db.internal/orders`,
      `postgres://${"[REDACTED]:[REDACTED]"}@db.internal/orders`,
    ],
    ["plain text unchanged", "abc", "abc"],
  ])("quotes %s", (_, text, quoted) => {
    const problems = problemsOf(() => loadConfiguration({ port: 80 }, layerOf({ port: text })));

    expect(problems).toEqual([`port: invalid number "${quoted}" from test`]);
  });
});

test("the problems of the defaults and of every layer come in one error", () => {
  const load = () =>
    loadConfiguration({ port: 1, bad: null }, environmentLayer("APP", { APP_PORT: "abc" }), argumentsLayer(["--server.prot=1"]), {
      read: () => ({ values: [], problems: [{ source: "config.yaml:12", message: "config.yaml:12: broken" }] }),
    });

  expect(problemsOf(load)).toEqual([
    "bad: unsupported value in defaults",
    'port: invalid number "abc" from env APP_PORT',
    "argument 1: unknown key",
    "config.yaml:12: broken",
  ]);
});

describe("result", () => {
  test("is deeply frozen and leaves the defaults unmodified", () => {
    const defaults = { server: { hosts: ["a"], port: 1 }, list: [1] };
    const configuration = loadConfiguration(defaults, layerOf({ "server.port": "2" }));

    expect(Object.isFrozen(configuration)).toBe(true);
    expect(Object.isFrozen(configuration.value)).toBe(true);
    expect(Object.isFrozen(configuration.value.server)).toBe(true);
    expect(Object.isFrozen(configuration.value.server.hosts)).toBe(true);
    expect(Object.isFrozen(configuration.value.list)).toBe(true);
    expect(configuration.value.list).not.toBe(defaults.list);
    expect(Object.isFrozen(defaults.server.hosts)).toBe(false);
    expect(defaults).toEqual({ server: { hosts: ["a"], port: 1 }, list: [1] });
  });

  test("has the type of the defaults", () => {
    const defaults = { server: { port: 1, hosts: ["a"] }, debug: false };
    const { value, sources } = loadConfiguration(defaults);

    expectTypeOf(value).toEqualTypeOf<typeof defaults>();
    expectTypeOf(sources).toEqualTypeOf<ReadonlyMap<string, string>>();
  });

  test("widens literal types to what the loader keeps", () => {
    const defaults = { level: "info" as "info" | "debug", retries: 3 as const, debug: false as const, modes: ["a"] as ("a" | "b")[] };
    const { value } = loadConfiguration(defaults, layerOf({ level: "bogus", retries: "4", debug: "true", modes: "c" }));

    expect(value).toEqual({ level: "bogus", retries: 4, debug: true, modes: ["c"] });
    expectTypeOf(value).toEqualTypeOf<{ level: string; retries: number; debug: boolean; modes: string[] }>();
  });

  test("promises no literal or length for an as const default", () => {
    const defaults = { server: { host: "a", ports: [1, 2], flags: [true], none: [] } } as const;
    const { value } = loadConfiguration(defaults, layerOf({ "server.ports": "3" }));

    expect(value.server.ports).toEqual([3]);
    expectTypeOf(value).toEqualTypeOf<{
      readonly server: {
        readonly host: string;
        readonly ports: readonly number[];
        readonly flags: readonly boolean[];
        readonly none: readonly string[];
      };
    }>();
  });

  test("types an empty default list as strings", () => {
    const { value } = loadConfiguration({ hosts: [] });

    expectTypeOf(value).toEqualTypeOf<{ hosts: string[] }>();
  });

  test("keeps the optional and readonly modifiers of an interface", () => {
    interface Settings {
      readonly level: "info" | "debug";
      port?: number;
      server: { hosts: string[] };
    }
    const defaults: Settings = { level: "info", server: { hosts: ["a"] } };
    const { value } = loadConfiguration(defaults);

    expectTypeOf(value).toEqualTypeOf<{ readonly level: string; port?: number; server: { hosts: string[] } }>();
  });
});

describe("names of Object.prototype members", () => {
  const prototypeMembers = Object.getOwnPropertyNames(Object.prototype).sort();
  const unchanged = () => expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(prototypeMembers);

  test("__proto__ in the defaults and every layer is ordinary data", () => {
    const defaults = JSON.parse('{"__proto__": {"polluted": "no"}, "a": {"__proto__": 1}}') as Record<string, object>;
    const layers = [
      layerOf({ "__proto__.polluted": "layer" }),
      environmentLayer("", { __PROTO___POLLUTED: "env", A___PROTO__: "2" }),
      argumentsLayer(["--__proto__.polluted=argument"]),
    ];
    const { value } = loadConfiguration(defaults, ...layers);
    const section = Object.getOwnPropertyDescriptor(value, "__proto__")?.value as object;

    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(value.a)).toBe(Object.prototype);
    expect(section).toEqual({ polluted: "argument" });
    expect(Object.getOwnPropertyDescriptor(value.a, "__proto__")?.value).toBe(2);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    unchanged();
  });

  test("undeclared names are unknown in every layer", () => {
    const load = () =>
      loadConfiguration(
        { a: 1 },
        layerOf(JSON.parse('{"__proto__": "1", "constructor": "2", "toString.x": "3"}') as Record<string, string>),
        argumentsLayer(["--__proto__=1", "--toString=1", "--constructor"], { aliases: {} }),
      );

    expect(problemsOf(load)).toEqual([
      "test: unknown key",
      "test: unknown key",
      "test: unknown key",
      "argument 1: unknown key",
      "argument 2: unknown key",
      "argument 3: unknown key",
    ]);
    unchanged();
  });

  test("declared constructor and toString keys are read only when set", () => {
    const defaults = { constructor: "a", toString: "b" };
    const { value } = loadConfiguration(defaults, environmentLayer("", {}), argumentsLayer([], { aliases: {} }));

    expect(value).toEqual(defaults);
  });
});
