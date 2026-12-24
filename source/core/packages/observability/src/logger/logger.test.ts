import type { Level, Threshold } from "@vipengele/ts-core-common";
import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { type Resource, Scope } from "@vipengele/ts-core-common/scope";
import { secretKeys } from "@vipengele/ts-core-redaction";
import { afterEach, describe, expect, test, vi } from "vitest";
import { isLoggingConfigError } from "./config-error";
import { type BindingLayer, emitRecord } from "./emit";
import { entryFor } from "./levels";
import { createLogger } from "./logger";
import { Logging, setWarnTarget } from "./logging";
import type { EmitSettings, LogRecord, Sink } from "./record";

const CTX = ExecutionContext.root();

vi.mock("./emit", { spy: true });

/** The binding layers the most recent `emitRecord` call received. */
function lastBindings(): readonly BindingLayer[] {
  return vi.mocked(emitRecord).mock.lastCall?.[7] ?? [];
}

/** Emit settings for a Logger whose `enabled` is under test; `enabled` never reads them. */
function emit(): EmitSettings {
  throw new Error("enabled never reads the emit settings");
}

describe("createLogger", () => {
  test("exposes its category, enabled, with and the six emit methods, and nothing else", () => {
    const logger = createLogger("services.editing", () => entryFor("warn"), emit);

    expect(logger.category).toBe("services.editing");
    expect(Object.keys(logger).sort()).toEqual(["category", "debug", "enabled", "error", "fatal", "info", "trace", "warn", "with"]);
    expect(Object.isFrozen(logger)).toBe(true);
  });

  test("enables a level at or above the resolved threshold", () => {
    const logger = createLogger("a", () => entryFor("info"), emit);

    expect(logger.enabled("debug")).toBe(false);
    expect(logger.enabled("info")).toBe(true);
    expect(logger.enabled("fatal")).toBe(true);
  });

  test("an off threshold enables nothing", () => {
    const logger = createLogger("a", () => entryFor("off"), emit);

    expect(logger.enabled("fatal")).toBe(false);
  });

  test("asks the resolver for its own category on every call", () => {
    let threshold: Threshold = "error";
    const asked: string[] = [];
    const logger = createLogger(
      "a.b",
      (category) => {
        asked.push(category);
        return entryFor(threshold);
      },
      emit,
    );

    expect(logger.enabled("warn")).toBe(false);
    threshold = "trace";
    expect(logger.enabled("warn")).toBe(true);
    expect(asked).toEqual(["a.b", "a.b"]);
  });

  test("throws a LoggingConfigError on an invalid category, the root included", () => {
    for (const category of ["", "*", "a..b", "a:b", "a,b", "a.*"]) {
      expect(() => createLogger(category, () => entryFor("warn"), emit)).toThrow(expect.toSatisfy(isLoggingConfigError));
    }
  });
});

const RESOURCE: Resource = Object.freeze({
  "service.name": "checkout",
  "service.version": "1.2.3",
  "service.dist": undefined,
  "deployment.environment.name": undefined,
  "process.runtime.name": undefined,
  "process.runtime.version": undefined,
  "os.type": undefined,
  "os.version": undefined,
  "browser.name": undefined,
  "browser.version": undefined,
  "device.type": undefined,
});

/** A sink that keeps every record it is handed, and the emit settings that deliver to it. */
function collecting(overrides: Partial<EmitSettings> = {}): { readonly records: LogRecord[]; readonly settings: EmitSettings } {
  const records: LogRecord[] = [];
  const sink: Sink = {
    write(record) {
      records.push(record);
    },
  };
  return {
    records,
    settings: {
      sinks: [{ sink, processors: [] }],
      processors: [],
      clock: () => 42.5,
      redaction: null,
      resource: () => RESOURCE,
      onSinkError: () => {},
      ...overrides,
    },
  };
}

describe("Logger emit methods", () => {
  test("each of the six methods writes a record at its own level", () => {
    const { records, settings } = collecting();
    const logger = createLogger(
      "app",
      () => entryFor("trace"),
      () => settings,
    );
    const failure = new Error("boom");

    logger.trace(CTX, "t", { n: 1 });
    logger.debug(CTX, "d", { n: 2 });
    logger.info(CTX, "i", { n: 3 });
    logger.warn(CTX, "w", failure, { n: 4 });
    logger.error(CTX, "e", failure, { n: 5 });
    logger.fatal(CTX, "f", failure, { n: 6 });

    expect(records.map(({ level, message, attributes }) => [level, message, attributes])).toEqual([
      ["trace", "t", { n: 1 }],
      ["debug", "d", { n: 2 }],
      ["info", "i", { n: 3 }],
      ["warn", "w", { n: 4 }],
      ["error", "e", { n: 5 }],
      ["fatal", "f", { n: 6 }],
    ]);
    for (const record of records) {
      expect(record.category).toBe("app");
      expect(record.time).toBe(42.5);
    }
    for (const record of records.slice(0, 3)) {
      expect(Object.hasOwn(record, "error")).toBe(false);
    }
    for (const record of records.slice(3)) {
      expect(record.error).toMatchObject({ type: "Error", message: "boom" });
    }
  });

  test("warn, error and fatal without an error argument, or with undefined, carry no error", () => {
    const { records, settings } = collecting();
    const logger = createLogger(
      "app",
      () => entryFor("trace"),
      () => settings,
    );

    logger.warn(CTX, "w");
    logger.error(CTX, "e", undefined, { n: 1 });
    logger.fatal(CTX, "f", null);

    expect(Object.hasOwn(records[0] as LogRecord, "error")).toBe(false);
    expect(Object.hasOwn(records[1] as LogRecord, "error")).toBe(false);
    expect(records[1]?.attributes).toEqual({ n: 1 });
    expect(records[2]?.error).toEqual({ type: "Error", message: "null", synthetic: true });
  });

  test("a disabled level reads neither the emit settings, the clock, the redaction policy, nor a sink", () => {
    const clock = vi.fn(() => 1);
    const resource = vi.fn(() => RESOURCE);
    const write = vi.fn();
    const keys = vi.fn(() => []);
    const redaction = {
      get keys() {
        return keys();
      },
    };
    const settings: EmitSettings = {
      sinks: [{ sink: { write }, processors: [] }],
      processors: [],
      clock,
      redaction,
      resource,
      onSinkError: () => {},
    };
    const read = vi.fn(() => settings);
    const logger = createLogger("app", () => entryFor("error"), read);

    logger.trace(CTX, "t", { password: "p" });
    logger.debug(CTX, "d");
    logger.info(CTX, "i");
    logger.warn(CTX, "w", new Error("e"));

    expect(read).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    logger.error(CTX, "e");
    expect(write).toHaveBeenCalledOnce();
  });

  test("reads the emit settings on every enabled call", () => {
    const first = collecting();
    const second = collecting();
    let current = first.settings;
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => current,
    );

    logger.info(CTX, "one");
    current = second.settings;
    logger.info(CTX, "two");

    expect(first.records.map((record) => record.message)).toEqual(["one"]);
    expect(second.records.map((record) => record.message)).toEqual(["two"]);
  });

  test("the emit methods work as detached references", () => {
    const { records, settings } = collecting();
    const { info, error } = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    );

    info(CTX, "detached");
    error(CTX, "detached error", new Error("x"));

    expect(records.map((record) => [record.category, record.message])).toEqual([
      ["app", "detached"],
      ["app", "detached error"],
    ]);
  });

  test("a throwing sink, clock or redaction policy never reaches the caller", () => {
    const failing: Sink = {
      write() {
        throw new Error("sink");
      },
    };
    const clock = (): number => {
      throw new Error("clock");
    };
    const redaction = {
      get keys(): never {
        throw new Error("policy");
      },
    };
    const levels: Level[] = ["trace", "debug", "info", "warn", "error", "fatal"];

    for (const overrides of [{ sinks: [{ sink: failing, processors: [] }] }, { clock }, { redaction }]) {
      const { settings } = collecting(overrides);
      const logger = createLogger(
        "app",
        () => entryFor("trace"),
        () => settings,
      );
      for (const level of levels) {
        expect(() => logger[level](CTX, "m", { user: "ada" })).not.toThrow();
      }
    }
  });
});

describe("Logger#with", () => {
  test("returns a new frozen Logger for the same category whose records carry the bound attributes", () => {
    const { records, settings } = collecting();
    const parent = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    );

    const child = parent.with({ requestId: "r-1" });
    child.info(CTX, "handled", { status: 200 });
    parent.info(CTX, "plain");

    expect(child).not.toBe(parent);
    expect(Object.isFrozen(child)).toBe(true);
    expect(child.category).toBe("app");
    expect(records.map(({ category, attributes }) => [category, attributes])).toEqual([
      ["app", { requestId: "r-1", status: 200 }],
      ["app", {}],
    ]);
  });

  test("a call's attribute wins over a bound attribute of the same key", () => {
    const { records, settings } = collecting();
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with({ requestId: "bound", user: "ada" });

    logger.info(CTX, "m", { requestId: "call" });
    logger.error(CTX, "e", new Error("x"), { user: "grace" });

    expect(records.map((record) => record.attributes)).toEqual([
      { requestId: "call", user: "ada" },
      { requestId: "bound", user: "grace" },
    ]);
  });

  test("a nested with overrides its parent's bindings and leaves the parent unchanged", () => {
    const { records, settings } = collecting();
    const parent = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with({ requestId: "r-1", step: "outer" });

    const child = parent.with({ step: "inner", attempt: 2 });
    child.info(CTX, "child");
    parent.info(CTX, "parent");

    expect(records.map((record) => record.attributes)).toEqual([
      { requestId: "r-1", step: "inner", attempt: 2 },
      { requestId: "r-1", step: "outer" },
    ]);
  });

  test("a child follows a level changed after it was created", () => {
    const { records, settings } = collecting();
    let threshold: Threshold = "error";
    const child = createLogger(
      "app",
      () => entryFor(threshold),
      () => settings,
    ).with({ requestId: "r-1" });

    child.info(CTX, "hidden");
    expect(child.enabled("info")).toBe(false);
    threshold = "info";
    child.info(CTX, "shown");

    expect(child.enabled("info")).toBe(true);
    expect(records.map((record) => record.message)).toEqual(["shown"]);
  });

  test("a child reads the emit settings in force on every call", () => {
    const first = collecting();
    const second = collecting();
    let current = first.settings;
    const child = createLogger(
      "app",
      () => entryFor("info"),
      () => current,
    ).with({ requestId: "r-1" });

    child.info(CTX, "one");
    current = second.settings;
    child.info(CTX, "two");

    expect(first.records.map((record) => record.message)).toEqual(["one"]);
    expect(second.records.map((record) => record.message)).toEqual(["two"]);
  });

  test("mutating the object passed to with afterwards changes no record", () => {
    const { records, settings } = collecting();
    const bound = { user: { id: "u-1", roles: ["reader"] } };
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with(bound);

    bound.user.id = "u-2";
    bound.user.roles.push("admin");
    logger.info(CTX, "m");

    expect(records[0]?.attributes).toEqual({ user: { id: "u-1", roles: ["reader"] } });
    expect(Object.isFrozen(records[0]?.attributes.user)).toBe(true);
  });

  test("a bound secret key is redacted when the record is emitted, under the policy then in force", () => {
    const redacting = collecting({ redaction: secretKeys });
    const plain = collecting();
    let current = plain.settings;
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => current,
    ).with({ password: "hunter2", user: "ada" });

    logger.info(CTX, "plain");
    current = redacting.settings;
    logger.info(CTX, "redacted");

    expect(plain.records[0]?.attributes).toEqual({ password: "hunter2", user: "ada" });
    expect(redacting.records[0]?.attributes).toEqual({ password: "[REDACTED]", user: "ada" });
  });

  test("with works as a detached reference, and so do the child's methods", () => {
    const { records, settings } = collecting();
    const { with: bind } = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    );

    const { info, with: bindAgain } = bind({ requestId: "r-1" });
    info(CTX, "detached");
    bindAgain({ step: "s" }).info(CTX, "nested");

    expect(records.map((record) => record.attributes)).toEqual([{ requestId: "r-1" }, { requestId: "r-1", step: "s" }]);
  });

  test("with no attributes returns the Logger itself", () => {
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => collecting().settings,
    );
    const child = logger.with({ requestId: "r-1" });

    expect(logger.with({})).toBe(logger);
    expect(child.with({})).toBe(child);
  });

  test("at a disabled level a child reads neither its bindings, the emit settings, nor a sink", () => {
    const toJSON = vi.fn(() => "u-1");
    const write = vi.fn();
    const read = vi.fn(
      (): EmitSettings => ({
        sinks: [{ sink: { write }, processors: [] }],
        processors: [],
        clock: () => 1,
        redaction: null,
        resource: () => RESOURCE,
        onSinkError: () => {},
      }),
    );
    let threshold: Threshold = "off";
    const child = createLogger("app", () => entryFor(threshold), read).with({ user: { toJSON } });

    expect(toJSON).toHaveBeenCalledOnce();
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const) {
      child[level](CTX, "m");
    }

    expect(toJSON).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();

    threshold = "info";
    child.info(CTX, "m");
    expect(toJSON).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(write.mock.calls[0]?.[0]).toMatchObject({ attributes: { user: "u-1" } });
  });
});

describe("Logger attributes thunk", () => {
  test("each of the six methods runs a thunk in its attributes position and writes what it returns", () => {
    const { records, settings } = collecting();
    const logger = createLogger(
      "app",
      () => entryFor("trace"),
      () => settings,
    );
    const failure = new Error("boom");

    logger.trace(CTX, "t", () => ({ n: 1 }));
    logger.debug(CTX, "d", () => ({ n: 2 }));
    logger.info(CTX, "i", () => ({ n: 3 }));
    logger.warn(CTX, "w", failure, () => ({ n: 4 }));
    logger.error(CTX, "e", undefined, () => ({ n: 5 }));
    logger.fatal(CTX, "f", failure, () => ({ n: 6 }));

    expect(records.map(({ level, attributes }) => [level, attributes])).toEqual([
      ["trace", { n: 1 }],
      ["debug", { n: 2 }],
      ["info", { n: 3 }],
      ["warn", { n: 4 }],
      ["error", { n: 5 }],
      ["fatal", { n: 6 }],
    ]);
  });

  test("a disabled level runs no thunk and reads no emit settings", () => {
    const read = vi.fn(() => collecting().settings);
    const thunk = vi.fn(() => ({ n: 1 }));
    const logger = createLogger("app", () => entryFor("off"), read);

    logger.trace(CTX, "t", thunk);
    logger.debug(CTX, "d", thunk);
    logger.info(CTX, "i", thunk);
    logger.warn(CTX, "w", undefined, thunk);
    logger.error(CTX, "e", new Error("x"), thunk);
    logger.fatal(CTX, "f", undefined, thunk);

    expect(thunk).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  test("a function passed as the error of warn, error or fatal is an error value, never run", () => {
    const { records, settings } = collecting();
    const logger = createLogger(
      "app",
      () => entryFor("warn"),
      () => settings,
    );
    const failure = vi.fn(() => ({ n: 1 }));

    logger.warn(CTX, "w", failure);
    logger.error(CTX, "e", failure);
    logger.fatal(CTX, "f", failure, { n: 2 });

    expect(failure).not.toHaveBeenCalled();
    expect(records.map((record) => record.attributes)).toEqual([{}, {}, { n: 2 }]);
    for (const record of records) {
      expect(record.error).toMatchObject({ synthetic: true });
    }
  });
});

describe("Logger#with a thunk", () => {
  test("runs nothing at with, at a disabled level or with no sink, and runs once at the first record written", () => {
    const { records, settings } = collecting();
    let threshold: Threshold = "off";
    let current: EmitSettings = { ...settings, sinks: [] };
    const thunk = vi.fn(() => ({ host: "h-1" }));
    const logger = createLogger(
      "app",
      () => entryFor(threshold),
      () => current,
    ).with(thunk);

    logger.info(CTX, "disabled");
    threshold = "info";
    logger.info(CTX, "no sink");
    expect(thunk).not.toHaveBeenCalled();

    current = settings;
    logger.info(CTX, "one", { n: 1 });
    logger.warn(CTX, "two");

    expect(thunk).toHaveBeenCalledOnce();
    expect(records.map((record) => record.attributes)).toEqual([{ host: "h-1", n: 1 }, { host: "h-1" }]);
    expect(Object.isFrozen(records[0]?.attributes)).toBe(true);
  });

  test("a throw gives an empty binding for that record and is not kept, so the next record runs the thunk again", () => {
    const { records, settings } = collecting();
    let attempts = 0;
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with(() => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("not ready");
      }
      return { attempt: attempts };
    });

    logger.info(CTX, "first", { n: 1 });
    logger.info(CTX, "second");
    logger.info(CTX, "third");

    expect(attempts).toBe(2);
    expect(records.map((record) => record.attributes)).toEqual([{ n: 1 }, { attempt: 2 }, { attempt: 2 }]);
  });

  test("a result that is not a record binds an empty record, kept like any other result", () => {
    const { records, settings } = collecting();
    const thunk = vi.fn(() => ["not", "a", "record"] as never);
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with(thunk);

    logger.info(CTX, "one");
    logger.info(CTX, "two");

    expect(thunk).toHaveBeenCalledOnce();
    expect(records.map((record) => record.attributes)).toEqual([{}, {}]);
  });

  test("a child made before the parent's first record runs the thunk itself, so the two may disagree", () => {
    const { records, settings } = collecting();
    let calls = 0;
    const parent = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with(() => {
      calls += 1;
      return { call: calls };
    });

    const child = parent.with({ step: "s" });
    expect(calls).toBe(0);
    child.info(CTX, "child");
    parent.info(CTX, "parent");
    child.info(CTX, "child again");

    expect(calls).toBe(2);
    expect(records.map((record) => record.attributes)).toEqual([{ call: 1, step: "s" }, { call: 2 }, { call: 1, step: "s" }]);
  });

  test("a child made after the parent's first record carries the parent's value", () => {
    const { records, settings } = collecting();
    const thunk = vi.fn(() => ({ host: "h-1" }));
    const parent = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with(thunk);

    parent.info(CTX, "parent");
    parent.with({ step: "s" }).info(CTX, "child");
    parent.with(() => ({ more: true })).info(CTX, "lazy child");

    expect(thunk).toHaveBeenCalledOnce();
    expect(records.map((record) => record.attributes)).toEqual([{ host: "h-1" }, { host: "h-1", step: "s" }, { host: "h-1", more: true }]);
  });

  test("a later with wins a shared key over an earlier one, lazy or not, and the call wins over both", () => {
    const { records, settings } = collecting();
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    );

    logger
      .with(() => ({ key: "lazy", lazy: 1 }))
      .with({ key: "static" })
      .info(CTX, "static wins");
    logger
      .with({ key: "static", fixed: 1 })
      .with(() => ({ key: "lazy" }))
      .info(CTX, "lazy wins");
    logger.with(() => ({ key: "lazy" })).info(CTX, "call wins", () => ({ key: "call" }));

    expect(records.map((record) => record.attributes)).toEqual([{ key: "static", lazy: 1 }, { key: "lazy", fixed: 1 }, { key: "call" }]);
  });

  test("a thunk's secret key is redacted under the policy in force", () => {
    const { records, settings } = collecting({ redaction: secretKeys });
    createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    )
      .with(() => ({ apiKey: "k", user: "ada" }))
      .info(CTX, "m");

    expect(records[0]?.attributes).toEqual({ apiKey: "[REDACTED]", user: "ada" });
  });

  test("a thunk that logs through its own Logger sees an empty binding there, and its result is kept", () => {
    const { records, settings } = collecting();
    const base = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    );
    const thunk = vi.fn(() => {
      logger.info(CTX, "inside");
      return { host: "h-1" };
    });
    const logger = base.with(thunk);

    logger.info(CTX, "outside");
    logger.info(CTX, "again");

    expect(thunk).toHaveBeenCalledOnce();
    expect(records.map((record) => [record.message, record.attributes])).toEqual([
      ["inside", {}],
      ["outside", { host: "h-1" }],
      ["again", { host: "h-1" }],
    ]);
  });

  test("with an empty record returns the Logger itself, while any thunk returns a new Logger", () => {
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => collecting().settings,
    );

    expect(logger.with({})).toBe(logger);
    expect(logger.with(() => ({}))).not.toBe(logger);
    expect(Object.isFrozen(logger.with(() => ({})))).toBe(true);
  });
});

describe("Logger#with layers", () => {
  test("chained static calls write the record a single merged with writes, the later key winning", () => {
    const { records, settings } = collecting();
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    );

    logger
      .with({ a: 1, shared: "first" })
      .with({ b: 2, shared: "second" })
      .with({ c: { nested: true }, shared: "third" })
      .info(CTX, "chained");
    logger.with({ a: 1, b: 2, c: { nested: true }, shared: "third" }).info(CTX, "merged");

    expect(records[0]?.attributes).toEqual({ a: 1, b: 2, c: { nested: true }, shared: "third" });
    expect(records[0]?.attributes).toEqual(records[1]?.attributes);
    expect(Object.isFrozen(records[0]?.attributes.c)).toBe(true);
  });

  test("a chain of static calls reads one layer per record however long it is", () => {
    const { settings } = collecting();
    let logger = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    );

    for (let index = 0; index < 20; index++) {
      logger = logger.with({ [`k${index}`]: index });
      logger.info(CTX, "m");
      expect(lastBindings()).toHaveLength(1);
    }
    expect(lastBindings()[0]?.read()).toEqual(Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`k${index}`, index])));
  });

  test("a static call merging into its parent's layer leaves the parent's bindings unchanged", () => {
    const { records, settings } = collecting();
    const parent = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with({ step: "outer" });

    parent.with({ step: "inner" }).info(CTX, "child");
    parent.info(CTX, "parent");

    expect(records.map((record) => record.attributes)).toEqual([{ step: "inner" }, { step: "outer" }]);
  });

  test("a thunk keeps its own layer between static ones, merging as the context, then layers in order, then the call", () => {
    const { records, settings } = collecting();
    const thunk = vi.fn(() => ({ fromThunk: "thunk", before: "thunk", after: "thunk", call: "thunk" }));
    const logger = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    )
      .with({ before: "static", shared: "binding", first: 1 })
      .with({ second: 2 })
      .with(thunk)
      .with({ after: "static" })
      .with({ last: 3 });

    const context = CTX.child("request");
    context.set(contextKey("shared"), "context");
    context.set(contextKey("onlyContext"), true);
    logger.info(context, "m", { call: "call" });

    expect(lastBindings()).toHaveLength(3);
    expect(records[0]?.attributes).toEqual({
      onlyContext: true,
      shared: "binding",
      before: "thunk",
      first: 1,
      second: 2,
      fromThunk: "thunk",
      after: "static",
      last: 3,
      call: "call",
    });
  });

  test("a static call after an evaluated thunk merges into the value the thunk kept", () => {
    const { records, settings } = collecting();
    const thunk = vi.fn(() => ({ host: "h-1", key: "lazy" }));
    const parent = createLogger(
      "app",
      () => entryFor("info"),
      () => settings,
    ).with(thunk);

    parent.info(CTX, "parent");
    const child = parent.with({ key: "static" });
    child.info(CTX, "child");

    expect(thunk).toHaveBeenCalledOnce();
    expect(lastBindings()).toHaveLength(1);
    expect(records.map((record) => record.attributes)).toEqual([
      { host: "h-1", key: "lazy" },
      { host: "h-1", key: "static" },
    ]);
  });
});

describe("Logger through a provider", () => {
  afterEach(() => {
    setWarnTarget(undefined);
  });

  test("delivers records with the Scope resource, and reports a failing sink through the warn target", () => {
    const written: { record: LogRecord; resource: Resource }[] = [];
    const warnings: string[] = [];
    setWarnTarget((issue) => warnings.push(issue));
    const provider = Logging.createProvider((builder) =>
      builder
        .addLevels({ "*": "info" })
        .clock(() => 7.5)
        .addSink({
          write(record, resource) {
            written.push({ record, resource });
          },
        })
        .addSink({
          write() {
            throw new TypeError("sink offline");
          },
        }),
    );

    provider.logger("x").info(CTX, "hello", { password: "hunter2", user: "ada" });
    provider.logger("x").debug(CTX, "hidden");

    expect(written).toHaveLength(1);
    expect(written[0]?.record).toEqual({
      time: 7.5,
      level: "info",
      category: "x",
      message: "hello",
      attributes: { password: "[REDACTED]", user: "ada" },
      execution_context: { id: CTX.id, chain: CTX.id, entry_point: "root" },
    });
    expect(written[0]?.resource).toEqual(Scope.resource());
    expect(warnings).toEqual(["A log sink threw while writing a record: TypeError: sink offline"]);
  });

  test("delivers a Resource set through Scope.setResource after the Logger exists", () => {
    // The realm's root is the default scope's parent; its attribute bag is put back afterwards so
    // the Resource set here never reaches another test.
    const defaultScope = Scope.current() as unknown as Record<symbol, unknown>;
    const root = defaultScope[Symbol.for("vipengele:scope:parent")] as Record<symbol, unknown>;
    const attributes = Symbol.for("vipengele:scope:attributes");
    const original = root[attributes];
    const resources: Resource[] = [];
    const provider = Logging.createProvider((builder) =>
      builder.addLevels({ "*": "info" }).addSink({
        write(_record, resource) {
          resources.push(resource);
        },
      }),
    );
    const logger = provider.logger("x");

    try {
      Scope.setResource({ "service.name": "checkout", "service.version": "1.2.3" });
      logger.info(CTX, "after");
    } finally {
      root[attributes] = original;
    }

    expect(resources).toHaveLength(1);
    expect(resources[0]?.["service.name"]).toBe("checkout");
    expect(resources[0]?.["service.version"]).toBe("1.2.3");
  });
});
