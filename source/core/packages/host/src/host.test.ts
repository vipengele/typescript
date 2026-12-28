import { contextKey, ExecutionContext, isRootContextStartedError } from "@vipengele/ts-core-common/execution-context";
import { resetRootContext } from "@vipengele/ts-core-common/testing";
import { type ConfigurationLayer, isConfigurationError } from "@vipengele/ts-core-config";
import { isLoggingConfigError, Logging, setWarnTarget, type Sink } from "@vipengele/ts-core-observability/logger";
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { Host, type HostOptions, type NodeHost } from "./index";
import { captureInfo, type RecordingSink, recordingSink, resetRealm, thrownBy } from "./realm.test-support";

const region = contextKey<string>("region");
const defaults = { server: { port: 8080 }, name: "orders" };
/** Keeps a test off the environment and arguments of the process running it. */
const isolated = { envPrefix: "APP", env: {}, args: [] };

function fileLayer(values: Record<string, string>): ConfigurationLayer {
  return { read: () => ({ values: Object.entries(values).map(([key, text]) => ({ key, text, source: "app.yaml" })), problems: [] }) };
}

beforeEach(resetRealm);
afterEach(resetRealm);

describe("configuration", () => {
  test("is the defaults and the logging keys the Host declares", () => {
    const host = Host.create({ ...isolated, defaults });

    expect(host.configuration()).toEqual({ ...defaults, logging: { level: "info", format: "auto" } });
    expect(Object.isFrozen(host.configuration())).toBe(true);
  });

  test("takes the file over the defaults, the environment over the file and an argument over both", () => {
    const file = fileLayer({ a: "file", b: "file", c: "file" });
    const env = { APP_B: "env", APP_C: "env" };

    const host = Host.create({ defaults: { a: "", b: "", c: "", d: "default" }, envPrefix: "APP", file, env, args: ["--c=arg"] });

    expect(host.configuration()).toMatchObject({ a: "file", b: "env", c: "arg", d: "default" });
  });

  test("reads unprefixed variables with an empty prefix", () => {
    const host = Host.create({ ...isolated, defaults, envPrefix: "", env: { SERVER_PORT: "9090" } });

    expect(host.configuration().server.port).toBe(9090);
  });

  test("keeps the logging keys the defaults declare, key by key, and the ones beside them", () => {
    const host = Host.create({ ...isolated, defaults: { logging: { level: "debug", endpoint: "none" } } });

    expect(host.configuration()).toEqual({ logging: { level: "debug", format: "auto", endpoint: "none" } });
    expect(host.logger("app").enabled("debug")).toBe(true);
  });

  test("reads the logging keys from every layer, --log-level and --log-format among them", () => {
    const file = fileLayer({ "logging.level": "error", "logging.format": "text" });
    const env = { APP_LOGGING_LEVEL: "warn" };
    const loggingFor = (options: Partial<HostOptions<typeof defaults>>) =>
      Host.create({ ...isolated, defaults, ...options, default: false, initialise: undefined }).configuration().logging;

    expect(loggingFor({ file })).toEqual({ level: "error", format: "text" });
    expect(loggingFor({ file, env })).toEqual({ level: "warn", format: "text" });
    expect(loggingFor({ file, env, args: ["--log-level", "debug", "--log-format=json"] })).toEqual({ level: "debug", format: "json" });
  });

  test("refuses a level and a format the logger does not have, naming each key and source", () => {
    const create = () => Host.create({ ...isolated, defaults, env: { APP_LOGGING_LEVEL: "loud" }, args: ["--log-format=xml"] });

    const error = thrownBy(create);

    expect(isConfigurationError(error) && error.problems).toEqual([
      {
        key: "logging.level",
        source: "env APP_LOGGING_LEVEL",
        message: "logging.level: expected trace, debug, info, warn, error, fatal or off from env APP_LOGGING_LEVEL",
      },
      {
        key: "logging.format",
        source: "argument --log-format",
        message: "logging.format: expected text, json or auto from argument --log-format",
      },
    ]);
  });

  test("refuses a level alone and a format alone, from the defaults too", () => {
    const keysOf = (logging: { level?: string; format?: string }) => {
      const error = thrownBy(() => Host.create({ ...isolated, defaults: { logging } }));
      return isConfigurationError(error) && error.problems.map(({ key, source }) => [key, source]);
    };

    expect(keysOf({ level: "INFO" })).toEqual([["logging.level", "defaults"]]);
    expect(keysOf({ format: "" })).toEqual([["logging.format", "defaults"]]);
  });
});

describe("logging", () => {
  test("writes to the console at info without a callback", () => {
    const calls = captureInfo();
    const host = Host.create({ ...isolated, defaults, args: ["--log-format=json"] });

    host.logger("app").debug(host.executionContext(), "hidden");
    host.logger("app").info(host.executionContext(), "shown");

    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.at(-1) as string)).toMatchObject({ message: "shown", category: "app" });
  });

  test("applies --log-format json to a logger obtained before the Host", () => {
    const calls = captureInfo();
    const earlier = Logging.logger("early");

    const host = Host.create({ ...isolated, defaults, args: ["--log-format=json"] });
    earlier.info(host.executionContext(), "shown");

    expect(JSON.parse(calls[0]?.at(-1) as string)).toMatchObject({ message: "shown", category: "early" });
  });

  test("turns logging off with the level off", () => {
    const host = Host.create({ ...isolated, defaults, args: ["--log-level=off"] });

    expect(host.logger("app").enabled("fatal")).toBe(false);
  });

  test("leaves every sink to the callback, which gets the configuration and the Host's console sink", () => {
    const calls = captureInfo();
    const sink = recordingSink();
    const silent = Host.create({ ...isolated, defaults, logging: (builder) => builder.addSink(sink) });
    silent.logger("app").info(silent.executionContext(), "to the sink");
    expect(sink.messages).toEqual(["to the sink"]);
    expect(calls).toEqual([]);

    resetRootContext();
    const printing = Host.create({
      ...isolated,
      defaults,
      args: ["--log-format=json"],
      logging: (builder, { configuration, consoleSink }) => {
        builder.addLevels({ [configuration.name]: "debug" }).addSink(consoleSink);
      },
    });
    printing.logger("orders").debug(printing.executionContext(), "hidden from info");
    printing.logger("orders").info(printing.executionContext(), "printed");

    expect(printing.logger("orders").enabled("debug")).toBe(true);
    expect(printing.logger("other").enabled("debug")).toBe(false);
    expect(JSON.parse(calls[0]?.at(-1) as string)).toMatchObject({ message: "printed" });
  });

  test("applies VPG_LOG over --log-level and over the callback, per category", () => {
    const host = Host.create({
      ...isolated,
      defaults,
      env: { VPG_LOG: "*:warn,db:trace" },
      args: ["--log-level=debug"],
      logging: (builder) => builder.addLevels({ db: "error", web: "debug" }),
    });

    expect(host.logger("app").enabled("info")).toBe(false);
    expect(host.logger("db").enabled("trace")).toBe(true);
    expect(host.logger("web").enabled("debug")).toBe(true);
  });

  test("reports a bad entry of VPG_LOG as the logger does and applies the rest", () => {
    const issues: string[] = [];
    setWarnTarget((issue) => issues.push(issue));

    const host = Host.create({ ...isolated, defaults, env: { VPG_LOG: "db:loud,web:trace" } });

    expect(issues).toEqual([expect.stringContaining('"db:loud"')]);
    expect(host.logger("web").enabled("trace")).toBe(true);
  });

  test("lets a level set live win over VPG_LOG", () => {
    const host = Host.create({ ...isolated, defaults, env: { VPG_LOG: "app:trace" } });

    Logging.override("app", "error");

    expect(host.logger("app").enabled("warn")).toBe(false);
  });
});

describe("the Root Context", () => {
  test("is initialised and started by a default Host", () => {
    const host = Host.create({ ...isolated, defaults, initialise: (root) => root.set(region, "eu") });

    expect(host.executionContext()).toBe(ExecutionContext.root());
    expect(host.executionContext().get(region)).toBe("eu");
    expect(isRootContextStartedError(thrownBy(() => ExecutionContext.start()))).toBe(true);
  });

  test("is neither started by a Host that is not the default nor needed started", () => {
    const host = Host.create({ ...isolated, defaults, default: false });

    expect(host.executionContext()).toBe(ExecutionContext.root());
    ExecutionContext.start((root) => root.set(region, "eu"));
    expect(host.executionContext().get(region)).toBe("eu");
  });
});

describe("a failed set-up", () => {
  interface Failure {
    readonly name: string;
    readonly options: Partial<HostOptions<typeof defaults>>;
    readonly expected: (error: unknown) => boolean;
  }
  const broken = new Error("broken");
  const fail = () => {
    throw broken;
  };
  const isBroken = (error: unknown) => error === broken;

  test.each<Failure>([
    { name: "the configuration", options: { env: { APP_SERVER_PORT: "many" } }, expected: isConfigurationError },
    { name: "the level", options: { args: ["--log-level=loud"] }, expected: isConfigurationError },
    { name: "the logging callback", options: { logging: fail }, expected: isBroken },
    {
      name: "a sink of the logging callback",
      options: { logging: (builder) => builder.addSink(null as unknown as Sink) },
      expected: isLoggingConfigError,
    },
    { name: "initialise", options: { default: true, initialise: fail }, expected: isBroken },
  ])("in $name leaves the logger as it was and can be repeated", ({ options, expected }) => {
    const before = recordingSink();
    const after = recordingSink();
    Logging.configure((builder) => builder.addLevels({ app: "debug" }).addSink(before));
    const logger = Logging.logger("app");
    const working: HostOptions<typeof defaults> = {
      ...isolated,
      defaults,
      logging: (builder) => builder.addSink(after),
      initialise: (root) => root.set(region, "eu"),
    };

    expect(expected(thrownBy(() => Host.create({ ...working, ...options } as HostOptions<typeof defaults>)))).toBe(true);

    logger.debug(ExecutionContext.root(), "kept");
    expect(before.messages).toEqual(["kept"]);
    expect(after.messages).toEqual([]);

    const host = Host.create(working);
    logger.debug(host.executionContext(), "below info");
    logger.info(host.executionContext(), "followed");
    expect(before.messages).toEqual(["kept"]);
    expect(after.messages).toEqual(["followed"]);
    expect(host.executionContext().get(region)).toBe("eu");
  });

  test("overwrites on the next attempt what initialise had set", () => {
    const attempt = (value: string, logging: () => void) =>
      Host.create({ ...isolated, defaults, logging, initialise: (root) => root.set(region, value) });

    expect(thrownBy(() => attempt("eu", fail))).toBe(broken);

    expect(
      attempt("us", () => {})
        .executionContext()
        .get(region),
    ).toBe("us");
  });

  test("of a root the application started leaves the logger as it was", () => {
    const before = recordingSink();
    Logging.configure((builder) => builder.addLevels({ "*": "debug" }).addSink(before));
    const root = ExecutionContext.start();
    const initialise = vi.fn();
    const create = () => Host.create({ ...isolated, defaults, initialise });

    expect(isRootContextStartedError(thrownBy(create))).toBe(true);

    Logging.logger("app").debug(root, "kept");
    expect(before.messages).toEqual(["kept"]);
    expect(initialise).not.toHaveBeenCalled();

    resetRootContext();
    expect(create().logger("app").enabled("debug")).toBe(false);
  });
});

describe("a second Host with default: false", () => {
  const withSink = (sink: RecordingSink) => ({ ...isolated, defaults, logging: hostLogging(sink) });
  const hostLogging = (sink: RecordingSink): HostOptions<typeof defaults>["logging"] => {
    return (builder) => builder.addSink(sink);
  };

  test.each([{ order: "before" }, { order: "after" }])(
    "created $order the default one has its own logger and the same root",
    ({ order }) => {
      const own = recordingSink();
      const shared = recordingSink();
      let second: NodeHost<typeof defaults> | undefined;
      const createSecond = () => {
        second = Host.create({ ...withSink(own), default: false, args: ["--log-level=debug"] });
      };

      if (order === "before") {
        createSecond();
      }
      const first = Host.create(withSink(shared));
      if (order === "after") {
        createSecond();
      }

      const root = first.executionContext();
      expect(second?.executionContext()).toBe(root);
      first.logger("app").debug(root, "dropped");
      first.logger("app").info(root, "first");
      second?.logger("app").debug(root, "second");
      expect(shared.messages).toEqual(["first"]);
      expect(own.messages).toEqual(["second"]);
    },
  );
});

describe("types", () => {
  test("give the configuration of the defaults and the logging keys", () => {
    const host = Host.create({ ...isolated, defaults: { mode: "fast" as const, logging: { level: "info" as const } } });

    expectTypeOf(host.configuration().mode).toEqualTypeOf<string>();
    expectTypeOf(host.configuration().logging.level).toEqualTypeOf<string>();
    expectTypeOf(host.configuration().logging.format).toEqualTypeOf<string>();
    expectTypeOf<NodeHost<{ mode: string; port: number }>>().toExtend<Host<{ port: number }>>();
  });

  test("refuse logging keys that are not strings, and initialise with default: false", () => {
    const calls = [
      // @ts-expect-error -- the level is a string.
      () => Host.create({ ...isolated, defaults: { logging: { level: 3 } } }),
      // @ts-expect-error -- the format is a string.
      () => Host.create({ ...isolated, defaults: { logging: { format: ["json"] } } }),
      // @ts-expect-error -- `logging` holds keys.
      () => Host.create({ ...isolated, defaults: { logging: "info" } }),
      // @ts-expect-error -- the level is a string on a Worker too.
      () => Host.forWorker({ envPrefix: "", defaults: { logging: { level: { root: "info" } } } }),
      // @ts-expect-error -- only a default Host starts the root.
      () => Host.create({ ...isolated, defaults, default: false, initialise: () => {} }),
      // @ts-expect-error -- only a default Host starts the root, on a Worker too.
      () => Host.forWorker({ envPrefix: "", defaults, default: false, initialise: () => {} }),
      // @ts-expect-error -- the prefix is required, even when it is empty.
      () => Host.create({ defaults }),
    ];

    expect(calls).toHaveLength(7);
  });

  test("accept defaults that declare no logging key, those of an interface included", () => {
    interface Settings {
      logging: { endpoint: string };
      port: number;
    }
    const settings: Settings = { logging: { endpoint: "none" }, port: 80 };

    const host = Host.create({ ...isolated, defaults: settings });

    expectTypeOf(host).toExtend<Host<Settings>>();
    expect(host.configuration().logging).toEqual({ endpoint: "none", level: "info", format: "auto" });
  });
});
