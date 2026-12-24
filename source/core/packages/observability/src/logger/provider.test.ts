import { systemClock, type Threshold } from "@vipengele/ts-core-common";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Resource } from "@vipengele/ts-core-common/scope";
import { secretKeys } from "@vipengele/ts-core-redaction";
import { describe, expect, test, vi } from "vitest";
import { breadcrumbsSuppressed } from "../breadcrumb-suppression";
import { isLoggingConfigError } from "./config-error";
import { entryFor, type LevelEntry } from "./levels";
import { createLogger, type Logger } from "./logger";
import type { Admission, LogPolicy } from "./policy";
import { createLoggerProvider, type LoggerProvider } from "./provider";
import type { EmitSettings, LogProcessor, Sink } from "./record";
import type { LoggingSettings } from "./settings";

const CTX = ExecutionContext.root();

vi.mock("./logger", { spy: true });

const LEVELS_SLOT = Symbol.for("vipengele.logger.levels");
const PROVIDER_SLOT = Symbol.for("vipengele.logger.provider.v2");
const registry = globalThis as unknown as Record<symbol, unknown>;

const isConfigError = expect.toSatisfy(isLoggingConfigError);

function layersOf(settings: LoggingSettings): Record<string, Record<string, Threshold>> {
  return {
    defaults: { ...settings.layers.defaults },
    builder: { ...settings.layers.builder },
    overrides: { ...settings.layers.overrides },
    environment: { ...settings.layers.environment },
  };
}

/** The rule keys of each policy layer of `settings`, sampling and rate limit apart. */
function policyLayersOf(settings: LoggingSettings): Record<string, { sample: string[]; rateLimit: string[] }> {
  return Object.fromEntries(
    Object.entries(settings.policyLayers).map(([name, layer]) => [
      name,
      { sample: Object.keys(layer.sample), rateLimit: Object.keys(layer.rateLimit) },
    ]),
  );
}

/** Admits an `info` call in `category` under the policy `emit` holds, at time 0, drawing 0. */
function admit(emit: () => EmitSettings, category: string): Admission | undefined {
  return (emit().policy as LogPolicy).admit(
    category,
    "info",
    () => 0,
    () => 0,
  );
}

function sink(): Sink {
  return { write: () => {} };
}

/** The emit settings getter the provider handed to `createLogger` when it made `logger`. */
function emitOf(logger: Logger): () => EmitSettings {
  const index = vi.mocked(createLogger).mock.results.findIndex((result) => result.value === logger);
  return vi.mocked(createLogger).mock.calls[index]?.[2] as () => EmitSettings;
}

describe("createLoggerProvider", () => {
  test("starts from the defaults: every category at warn", () => {
    const provider = createLoggerProvider();
    const logger = provider.logger("anything.at.all");

    expect(logger.enabled("info")).toBe(false);
    expect(logger.enabled("warn")).toBe(true);
  });

  test("starts from the configure callback when one is given", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ services: "debug" }));

    expect(provider.logger("services.editing").enabled("debug")).toBe(true);
    expect(provider.logger("other").enabled("info")).toBe(false);
  });

  test("an invalid starting configuration throws a LoggingConfigError", () => {
    expect(() => createLoggerProvider((b) => b.addLevels({ a: "loud" as Threshold }))).toThrow(isConfigError);
  });

  test("reports the starting configuration's issues, and publishes nothing", () => {
    const onIssues = vi.fn();
    const publish = vi.fn();

    createLoggerProvider((b) => b.addSpec("a:loud"), { onIssues, publish });

    expect(onIssues).toHaveBeenCalledTimes(1);
    expect(onIssues.mock.calls[0]?.[0]).toHaveLength(1);
    expect(publish).not.toHaveBeenCalled();
  });

  test("an isolated provider never touches either globalThis slot", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ a: "info" }));
    provider.configure((b) => b.addSpec("b:debug"));
    provider.override("c", "trace");
    provider.logger("a.b").enabled("info");
    provider.reset();
    provider.logger("c").enabled("trace");

    expect(Object.hasOwn(registry, LEVELS_SLOT)).toBe(false);
    expect(Object.hasOwn(registry, PROVIDER_SLOT)).toBe(false);
  });
});

describe("resolution through loggers", () => {
  test("the longest dot-boundary prefix wins", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ "*": "error", react: "info", "react.dom": "trace" }));

    expect(provider.logger("react.dom.events").enabled("trace")).toBe(true);
    expect(provider.logger("react.native").enabled("info")).toBe(true);
    expect(provider.logger("react.native").enabled("debug")).toBe(false);
    expect(provider.logger("vue").enabled("warn")).toBe(false);
  });

  test("react governs react and react.x, never reactive", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ react: "debug" }));

    expect(provider.logger("react").enabled("debug")).toBe(true);
    expect(provider.logger("react.x").enabled("debug")).toBe(true);
    expect(provider.logger("reactive").enabled("debug")).toBe(false);
  });

  test("is case-sensitive", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ react: "debug" }));

    expect(provider.logger("React").enabled("debug")).toBe(false);
  });

  test("falls back to warn when no key and no root govern a category", () => {
    const provider = createLoggerProvider((b) => b.clearDefaults().addLevels({ a: "trace" }));
    const logger = provider.logger("b");

    expect(logger.enabled("info")).toBe(false);
    expect(logger.enabled("warn")).toBe(true);
  });

  test("a category with no key and no root resolves to one shared fallback entry", () => {
    const provider = createLoggerProvider((b) => b.clearDefaults().addLevels({ a: "trace" }));
    const logger = provider.logger("b");
    const index = vi.mocked(createLogger).mock.results.findIndex((result) => result.value === logger);
    const resolve = vi.mocked(createLogger).mock.calls[index]?.[1] as (category: string) => LevelEntry;

    expect(resolve("b")).toEqual(entryFor("warn"));
    expect(resolve("b")).toBe(resolve("c"));
    expect(Object.isFrozen(resolve("b"))).toBe(true);
  });

  test("loggers created before a change see it", () => {
    const provider = createLoggerProvider();
    const logger = provider.logger("services");

    provider.configure((b) => b.addLevels({ services: "debug" }));
    expect(logger.enabled("debug")).toBe(true);

    provider.override("services", "off");
    expect(logger.enabled("fatal")).toBe(false);

    provider.reset();
    expect(logger.enabled("warn")).toBe(true);
    expect(logger.enabled("info")).toBe(false);
  });

  test("logger throws a LoggingConfigError on an invalid category, the root included", () => {
    const provider = createLoggerProvider();

    expect(() => provider.logger("*")).toThrow(isConfigError);
    expect(() => provider.logger("a..b")).toThrow(isConfigError);
  });

  test("a supplied resolve replaces the provider's own table, asked on every call", () => {
    let threshold: Threshold = "error";
    const resolve = vi.fn(() => entryFor(threshold));
    const provider = createLoggerProvider((b) => b.addLevels({ "*": "trace" }), { resolve });
    const logger = provider.logger("a.b");

    expect(logger.enabled("warn")).toBe(false);
    threshold = "debug";
    expect(logger.enabled("debug")).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenCalledWith("a.b");
  });
});

describe("configure", () => {
  test("rebuilds from the defaults every time", () => {
    const provider = createLoggerProvider((b) => b.clearDefaults().addLevels({ a: "info" }));

    const settings = provider.configure((b) => b.addLevels({ b: "debug" }));

    expect(layersOf(settings)).toEqual({ defaults: { "*": "warn" }, builder: { b: "debug" }, overrides: {}, environment: {} });
    expect(provider.logger("a").enabled("info")).toBe(false);
  });

  test("applies the builder the callback mutated, whatever the callback returns", () => {
    const provider = createLoggerProvider();

    const settings = provider.configure((b) => {
      b.addLevels({ a: "trace" });
    });

    expect({ ...settings.layers.builder }).toEqual({ a: "trace" });
  });

  test("keeps existing overrides", () => {
    const provider = createLoggerProvider();
    provider.override("a", "trace");

    const settings = provider.configure((b) => b.addLevels({ a: "error" }));

    expect({ ...settings.layers.overrides }).toEqual({ a: "trace" });
    expect(provider.logger("a").enabled("trace")).toBe(true);
  });

  test("applies whole or not at all: a bad level throws and leaves the configuration in force", () => {
    const publish = vi.fn();
    const onIssues = vi.fn();
    const provider = createLoggerProvider((b) => b.addLevels({ a: "info" }), { publish, onIssues });
    provider.override("b", "debug");
    const logger = provider.logger("a");

    expect(() => provider.configure((b) => b.addSpec("bad").addLevels({ a: "trace", c: "loud" as Threshold }))).toThrow(isConfigError);
    expect(() => provider.configure((b) => b.addLevels({ "a..b": "trace" }))).toThrow(isConfigError);

    expect(logger.enabled("info")).toBe(true);
    expect(logger.enabled("debug")).toBe(false);
    expect(provider.logger("b").enabled("debug")).toBe(true);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(onIssues).not.toHaveBeenCalled();
  });

  test("a callback that throws leaves the configuration in force", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ a: "info" }));
    const failure = new Error("boom");

    expect(() =>
      provider.configure((b) => {
        b.addLevels({ a: "trace" });
        throw failure;
      }),
    ).toThrow(failure);
    expect(provider.logger("a").enabled("debug")).toBe(false);
  });

  test("reports the build's issues once per call, and not at all when there are none", () => {
    const onIssues = vi.fn();
    const provider = createLoggerProvider(undefined, { onIssues });

    provider.configure((b) => b.addSpec("a:loud,b:debug").addSpec("c"));
    expect(onIssues).toHaveBeenCalledTimes(1);
    expect(onIssues.mock.calls[0]?.[0]).toHaveLength(2);

    provider.configure((b) => b.addSpec("a:info"));
    expect(onIssues).toHaveBeenCalledTimes(1);

    provider.configure((b) => b.addSpec("x"));
    expect(onIssues).toHaveBeenCalledTimes(2);
  });

  test("reports issues after the new configuration is in force", () => {
    expect.assertions(1);
    const provider = createLoggerProvider(undefined, {
      onIssues: () => {
        expect(provider.logger("b").enabled("debug")).toBe(true);
      },
    });

    provider.configure((b) => b.addSpec("a:loud,b:debug"));
  });
});

describe("override", () => {
  test("an override beats the builder", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ a: "error" }));

    provider.override("a", "debug");

    expect(provider.logger("a").enabled("debug")).toBe(true);
  });

  test("null removes the override and lets the layers beneath show through", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ a: "error" }));
    provider.override("a", "debug");
    provider.override("b", "trace");

    const settings = provider.override("a", null);

    expect({ ...settings.layers.overrides }).toEqual({ b: "trace" });
    expect(provider.logger("a").enabled("warn")).toBe(false);
    expect(provider.logger("a").enabled("error")).toBe(true);
  });

  test("null for a category with no override changes nothing", () => {
    const provider = createLoggerProvider();

    const settings = provider.override("a", null);

    expect(Object.keys(settings.layers.overrides)).toEqual([]);
  });

  test("accepts the root", () => {
    const provider = createLoggerProvider();

    provider.override("*", "trace");

    expect(provider.logger("anything").enabled("trace")).toBe(true);
  });

  test("keeps a __proto__ category as an own key", () => {
    const provider = createLoggerProvider();

    const settings = provider.override("__proto__", "trace");

    expect(Object.hasOwn(settings.layers.overrides, "__proto__")).toBe(true);
    expect(provider.logger("__proto__").enabled("trace")).toBe(true);
    expect(provider.logger("constructor").enabled("trace")).toBe(false);
  });

  test("throws a LoggingConfigError on an invalid category or level, changing nothing", () => {
    const publish = vi.fn();
    const provider = createLoggerProvider(undefined, { publish });

    expect(() => provider.override("a..b", "info")).toThrow(isConfigError);
    expect(() => provider.override("a", "loud" as Threshold)).toThrow(isConfigError);
    expect(() => provider.override("a", "constructor" as Threshold)).toThrow(isConfigError);
    expect(() => provider.override("a", undefined as unknown as Threshold)).toThrow(isConfigError);

    expect(publish).not.toHaveBeenCalled();
    expect(Object.keys(provider.reset().layers.overrides)).toEqual([]);
  });
});

describe("reset", () => {
  test("drops overrides and the builder layer and restores the defaults", () => {
    const provider = createLoggerProvider((b) => b.clearDefaults().addLevels({ a: "trace" }));
    provider.override("b", "debug");

    const settings = provider.reset();

    expect(layersOf(settings)).toEqual({ defaults: { "*": "warn" }, builder: {}, overrides: {}, environment: {} });
    expect(provider.logger("a").enabled("info")).toBe(false);
    expect(provider.logger("b").enabled("info")).toBe(false);
  });
});

describe("snapshots", () => {
  test("are frozen", () => {
    const settings = createLoggerProvider().override("a", "info");

    expect(Object.isFrozen(settings)).toBe(true);
    expect(Object.isFrozen(settings.layers)).toBe(true);
    expect(Object.isFrozen(settings.layers.overrides)).toBe(true);
    expect(Object.isFrozen(settings.levels)).toBe(true);
  });

  test("never change after they are returned", () => {
    const provider = createLoggerProvider();
    const first = provider.configure((b) => b.addLevels({ a: "info" }));

    const second = provider.override("a", "trace");
    provider.reset();

    expect(first).not.toBe(second);
    expect(layersOf(first)).toEqual({ defaults: { "*": "warn" }, builder: { a: "info" }, overrides: {}, environment: {} });
    expect(first.levels.a).toEqual(entryFor("info"));
    expect(layersOf(second)).toEqual({ defaults: { "*": "warn" }, builder: { a: "info" }, overrides: { a: "trace" }, environment: {} });
    expect(second.levels.a).toEqual(entryFor("trace"));
  });

  test("are published after every configure, override and reset", () => {
    const publish = vi.fn();
    const provider = createLoggerProvider(undefined, { publish });

    const configured = provider.configure((b) => b.addLevels({ a: "info" }));
    const overridden = provider.override("a", "debug");
    const removed = provider.override("a", null);
    const reset = provider.reset();

    expect(publish.mock.calls.map(([settings]) => settings)).toEqual([configured, overridden, removed, reset]);
    expect(publish.mock.calls[0]?.[0]).toBe(configured);
  });

  test("are published before the configure's issues are reported", () => {
    const order: string[] = [];
    const provider = createLoggerProvider(undefined, {
      publish: () => order.push("publish"),
      onIssues: () => order.push("issues"),
    });

    provider.configure((b) => b.addSpec("bad"));

    expect(order).toEqual(["publish", "issues"]);
  });
});

describe("sinks, clock and redaction", () => {
  test("a provider starts with no sinks, the system clock and the secretKeys redaction", () => {
    const settings = createLoggerProvider().override("a", null);

    expect(settings.sinks).toEqual([]);
    expect(settings.clock).toBe(systemClock);
    expect(settings.redaction).toBe(secretKeys);
  });

  test("the starting configure sets them", () => {
    const only = sink();
    const clock = () => 1;
    const provider = createLoggerProvider((b) => b.addSink(only).clock(clock).redaction(null));

    const emit = emitOf(provider.logger("a"))();

    expect(emit.sinks.map(({ sink }) => sink)).toEqual([only]);
    expect(emit.clock).toBe(clock);
    expect(emit.redaction).toBeNull();
  });

  test("each configure replaces the sinks, clock and redaction, never appending to an earlier sink list", () => {
    const [first, second, third] = [sink(), sink(), sink()];
    const provider = createLoggerProvider();

    const before = provider.configure((b) =>
      b
        .addSink(first)
        .addSink(second)
        .clock(() => 1)
        .redaction(null),
    );
    const after = provider.configure((b) => b.addSink(third));

    expect(before.sinks.map(({ sink }) => sink)).toEqual([first, second]);
    expect(before.redaction).toBeNull();
    expect(after.sinks.map(({ sink }) => sink)).toEqual([third]);
    expect(after.clock).toBe(systemClock);
    expect(after.redaction).toBe(secretKeys);
  });

  test("a settings snapshot shows the replaced sinks while publish receives the same snapshot", () => {
    const publish = vi.fn();
    const [first, second] = [sink(), sink()];
    const provider = createLoggerProvider((b) => b.addSink(first), { publish });

    const settings = provider.configure((b) => b.addLevels({ a: "debug" }).addSink(second));

    expect(settings.sinks.map(({ sink }) => sink)).toEqual([second]);
    expect({ ...settings.layers.builder }).toEqual({ a: "debug" });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]?.[0]).toBe(settings);
  });

  test("override keeps the sinks, clock and redaction in force; reset restores the defaults", () => {
    const only = sink();
    const clock = () => 1;
    const provider = createLoggerProvider((b) => b.addSink(only).clock(clock).redaction(null));

    const overridden = provider.override("a", "trace");
    expect(overridden.sinks.map(({ sink }) => sink)).toEqual([only]);
    expect(overridden.clock).toBe(clock);
    expect(overridden.redaction).toBeNull();

    const reset = provider.reset();
    expect(reset.sinks).toEqual([]);
    expect(reset.clock).toBe(systemClock);
    expect(reset.redaction).toBe(secretKeys);
    expect(emitOf(provider.logger("a"))().sinks).toEqual([]);
  });

  test("a configure that throws leaves the sinks, clock and redaction in force untouched", () => {
    const only = sink();
    const clock = () => 1;
    const provider = createLoggerProvider((b) => b.addSink(only).clock(clock).redaction(null));
    const emit = emitOf(provider.logger("a"));
    const inForce = emit();

    expect(() =>
      provider.configure((b) =>
        b
          .addSink(sink())
          .addSink(null as unknown as Sink)
          .clock(() => 2),
      ),
    ).toThrow(isConfigError);
    expect(() => provider.configure((b) => b.addSink(sink()).addLevels({ a: "loud" as Threshold }))).toThrow(isConfigError);
    expect(() =>
      provider.configure((b) => {
        b.addSink(sink()).redaction({ keys: ["ssn"] });
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(emit()).toBe(inForce);
    expect(emit().sinks.map(({ sink }) => sink)).toEqual([only]);
    expect(emit().clock).toBe(clock);
    expect(emit().redaction).toBeNull();
    expect(provider.override("a", null).sinks.map(({ sink }) => sink)).toEqual([only]);
  });

  test("an invalid starting sink throws a LoggingConfigError", () => {
    expect(() => createLoggerProvider((b) => b.addSink(undefined as unknown as Sink))).toThrow(isConfigError);
  });

  test("providers never share a sink list", () => {
    const only = sink();
    const one = createLoggerProvider();
    const other = createLoggerProvider();

    one.configure((b) => b.addSink(only));

    expect(emitOf(one.logger("a"))().sinks.map(({ sink }) => sink)).toEqual([only]);
    expect(emitOf(other.logger("a"))().sinks).toEqual([]);
  });
});

describe("emit settings", () => {
  test("every Logger of a provider reads the configuration in force on each call, not at its creation", () => {
    const provider = createLoggerProvider();
    const emit = emitOf(provider.logger("a"));
    const only = sink();

    expect(emit().sinks).toEqual([]);
    provider.configure((b) => b.addSink(only));
    expect(emit().sinks.map(({ sink }) => sink)).toEqual([only]);
    expect(emitOf(provider.logger("b"))()).toBe(emit());
  });

  test("are frozen", () => {
    expect(Object.isFrozen(emitOf(createLoggerProvider().logger("a"))())).toBe(true);
  });

  test("without options, the resource is frozen with every key undefined and a sink error is dropped", () => {
    const emit = emitOf(createLoggerProvider().logger("a"))();

    expect(emit.resource()).toEqual({
      "service.name": undefined,
      "service.version": undefined,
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
    expect(Object.keys(emit.resource())).toHaveLength(11);
    expect(Object.isFrozen(emit.resource())).toBe(true);
    expect(emit.onSinkError(new Error("lost"), sink())).toBeUndefined();
  });

  test("resource and onSinkError come from the options, called on the options object", () => {
    const resource: Resource = {
      "service.name": "checkout",
      "service.version": "1.2.3",
      "service.dist": undefined,
      "deployment.environment.name": "production",
      "process.runtime.name": "node",
      "process.runtime.version": undefined,
      "os.type": undefined,
      "os.version": undefined,
      "browser.name": undefined,
      "browser.version": undefined,
      "device.type": undefined,
    };
    const seen: unknown[] = [];
    const options = {
      resource(): Resource {
        expect(this).toBe(options);
        return resource;
      },
      onSinkError(error: unknown): void {
        expect(this).toBe(options);
        seen.push(error);
      },
    };
    const failure = new Error("sink down");
    const source = sink();

    const emit = emitOf(createLoggerProvider(undefined, options).logger("a"))();
    emit.onSinkError(failure, source);

    expect(emit.resource()).toBe(resource);
    expect(seen).toEqual([failure]);
  });
});

describe("sampling and rate-limit policy", () => {
  const ONE_TOKEN = { a: { burst: 1, perMinute: 1 } } as const;
  const NO_RULES = { sample: [], rateLimit: [] };

  test("a provider starts with no rule in any policy layer and Math.random", () => {
    const provider = createLoggerProvider();
    const emit = emitOf(provider.logger("a"));

    expect(policyLayersOf(provider.override("a", null))).toEqual({
      defaults: NO_RULES,
      builder: NO_RULES,
      overrides: NO_RULES,
      environment: NO_RULES,
    });
    expect(Object.keys(emit().policy?.table.sample ?? {})).toEqual([]);
    expect(Object.keys(emit().policy?.table.rateLimit ?? {})).toEqual([]);
    expect(emit().random).toBe(Math.random);
  });

  test("the starting configure puts the builder's rules and random source in force", () => {
    const random = () => 0.5;
    const provider = createLoggerProvider((b) => b.sample({ a: 0.5 }).rateLimit(ONE_TOKEN).random(random));
    const emit = emitOf(provider.logger("a"));

    expect(emit().random).toBe(random);
    expect({ ...emit().policy?.table.sample }).toEqual({ a: { rate: 0.5, upTo: "info" } });
    expect(emit().policy?.table.rateLimit.a).toMatchObject({ burst: 1, perMinute: 1, upTo: "info" });
  });

  test("a configure puts its rules in the builder policy layer and replaces the random source", () => {
    const random = () => 0.5;
    const provider = createLoggerProvider((b) => b.random(random).sample({ b: 0.5 }));

    const settings = provider.configure((b) => b.sample({ a: 0.5 }).rateLimit(ONE_TOKEN));

    expect(policyLayersOf(settings)).toEqual({
      defaults: NO_RULES,
      builder: { sample: ["a"], rateLimit: ["a"] },
      overrides: NO_RULES,
      environment: NO_RULES,
    });
    expect(Object.keys(settings.policy.sample)).toEqual(["a"]);
    expect(settings.random).toBe(Math.random);
    expect(emitOf(provider.logger("a"))().random).toBe(Math.random);
  });

  test("an override keeps the builder's rules and random source in force", () => {
    const random = () => 0.5;
    const provider = createLoggerProvider((b) => b.sample({ a: 0.5 }).random(random));

    const settings = provider.override("a", "debug");

    expect(Object.keys(settings.policyLayers.builder.sample)).toEqual(["a"]);
    expect(Object.keys(settings.policy.sample)).toEqual(["a"]);
    expect(emitOf(provider.logger("a"))().random).toBe(random);
  });

  test("reset goes back to no rule and Math.random", () => {
    const provider = createLoggerProvider((b) =>
      b
        .sample({ a: 0.5 })
        .rateLimit(ONE_TOKEN)
        .random(() => 0.5),
    );
    const emit = emitOf(provider.logger("a"));

    const settings = provider.reset();

    expect(policyLayersOf(settings)).toEqual({ defaults: NO_RULES, builder: NO_RULES, overrides: NO_RULES, environment: NO_RULES });
    expect(emit().random).toBe(Math.random);
    expect(admit(emit, "a")).toMatchObject({ time: undefined, dropped: 0 });
  });

  test("a configure that throws leaves the policy in force untouched", () => {
    const provider = createLoggerProvider((b) => b.rateLimit(ONE_TOKEN));
    const emit = emitOf(provider.logger("a"));
    const policy = emit().policy;

    expect(() => provider.configure((b) => b.rateLimit({ a: { burst: 0, perMinute: 1 } }))).toThrow(isConfigError);

    expect(emit().policy).toBe(policy);
  });

  test("an unchanged rule keeps its bucket and dropped count across override, configure, the console handle and settle", () => {
    const name = "__vipengeleProviderPolicyTest";
    const provider = createLoggerProvider((b) => b.rateLimit(ONE_TOKEN), { environment: () => "z:debug", warn: () => {} });
    const logger = provider.logger("a");
    const emit = emitOf(logger);
    expect(admit(emit, "a")).toBeDefined();
    expect(admit(emit, "a")).toBeUndefined();
    const before = emit().policy;
    const state = before?.states.values().next().value;
    expect(state?.dropped).toBe(1);

    logger.enabled("info");
    expect(emit().policy).not.toBe(before);
    provider.override("b", "debug");
    provider.configure((b) => b.rateLimit(ONE_TOKEN).addLevels({ c: "info" }));
    const uninstall = provider.installConsole(name);
    try {
      (globalThis as unknown as Record<string, (spec: string) => void>)[name]?.("d:debug");
    } finally {
      uninstall();
    }

    expect(emit().policy?.states.size).toBe(1);
    expect(emit().policy?.states.values().next().value).toBe(state);
    expect(admit(emit, "a")).toBeUndefined();
    expect(state?.dropped).toBe(2);
  });

  test("a changed rule starts with a full bucket and no drops", () => {
    const provider = createLoggerProvider((b) => b.rateLimit(ONE_TOKEN));
    const emit = emitOf(provider.logger("a"));
    expect(admit(emit, "a")).toBeDefined();
    expect(admit(emit, "a")).toBeUndefined();

    provider.configure((b) => b.rateLimit({ a: { burst: 1, perMinute: 2 } }));

    expect(admit(emit, "a")).toMatchObject({ time: 0, dropped: 0 });
    expect(admit(emit, "a")).toBeUndefined();
  });

  test("a rule configured again after a reset starts afresh", () => {
    const provider = createLoggerProvider((b) => b.rateLimit(ONE_TOKEN));
    const emit = emitOf(provider.logger("a"));
    expect(admit(emit, "a")).toBeDefined();
    expect(admit(emit, "a")).toBeUndefined();

    provider.reset();
    provider.configure((b) => b.rateLimit(ONE_TOKEN));

    expect(admit(emit, "a")).toMatchObject({ time: 0, dropped: 0 });
  });

  test("providers never share rule state", () => {
    const one = createLoggerProvider((b) => b.rateLimit(ONE_TOKEN));
    const other = createLoggerProvider((b) => b.rateLimit(ONE_TOKEN));
    const emitOne = emitOf(one.logger("a"));
    expect(admit(emitOne, "a")).toBeDefined();
    expect(admit(emitOne, "a")).toBeUndefined();

    expect(admit(emitOf(other.logger("a")), "a")).toBeDefined();
  });
});

/** A sink whose every `write` throws `failure`. */
function throwing(failure: unknown): Sink {
  return {
    write() {
      throw failure;
    },
  };
}

describe("failure reports", () => {
  test("onSinkError receives every failure with its source, the same sink twice and a shared processor included", () => {
    const onSinkError = vi.fn();
    const failure = new Error("down");
    const failing = throwing(failure);
    const processorFailure = new Error("processor");
    const processor: LogProcessor = () => {
      throw processorFailure;
    };
    const provider = createLoggerProvider(
      (b) =>
        b
          .addSink(failing)
          .addSink(failing)
          .addSink(sink(), { processors: [processor] }),
      {
        onSinkError,
      },
    );
    const logger = provider.logger("a");

    logger.error(CTX, "first");
    logger.error(CTX, "second");

    expect(onSinkError.mock.calls).toEqual([
      [failure, failing],
      [failure, failing],
      [processorFailure, processor],
      [failure, failing],
      [failure, failing],
      [processorFailure, processor],
    ]);
  });

  test("with sinkErrorsOncePerSource, a sink added twice is reported once per configuration", () => {
    const onSinkError = vi.fn();
    const failure = new Error("down");
    const failing = throwing(failure);
    const provider = createLoggerProvider((b) => b.addSink(failing).addSink(failing), { onSinkError, sinkErrorsOncePerSource: true });
    const logger = provider.logger("a");

    logger.error(CTX, "first");
    logger.error(CTX, "second");

    expect(onSinkError.mock.calls).toEqual([[failure, failing]]);
  });

  test("with sinkErrorsOncePerSource, a processor in the global chain and a sink's chain is reported once", () => {
    const onSinkError = vi.fn();
    const failure = new Error("processor");
    let calls = 0;
    const shared: LogProcessor = (record) => {
      calls += 1;
      if (calls >= 2) {
        throw failure;
      }
      return record;
    };
    const provider = createLoggerProvider((b) => b.addProcessor(shared).addSink(sink(), { processors: [shared] }), {
      onSinkError,
      sinkErrorsOncePerSource: true,
    });
    const logger = provider.logger("a");

    logger.error(CTX, "fails in the sink's chain");
    logger.error(CTX, "fails in the global chain");

    expect(calls).toBe(3);
    expect(onSinkError.mock.calls).toEqual([[failure, shared]]);
  });

  test("with sinkErrorsOncePerSource, distinct sources are each reported", () => {
    const onSinkError = vi.fn();
    const first = throwing(new Error("first"));
    const second = throwing(new Error("second"));
    const provider = createLoggerProvider((b) => b.addSink(first).addSink(second), { onSinkError, sinkErrorsOncePerSource: true });

    provider.logger("a").error(CTX, "m");

    expect(onSinkError.mock.calls.map(([, source]) => source)).toEqual([first, second]);
  });

  test("with sinkErrorsOncePerSource, a successful configure reports a source again", () => {
    const onSinkError = vi.fn();
    const failing = throwing(new Error("down"));
    const provider = createLoggerProvider((b) => b.addSink(failing), { onSinkError, sinkErrorsOncePerSource: true });
    const logger = provider.logger("a");

    logger.error(CTX, "first");
    provider.configure((b) => b.addSink(failing));
    logger.error(CTX, "second");

    expect(onSinkError).toHaveBeenCalledTimes(2);
  });

  test("with sinkErrorsOncePerSource, a rejected configure does not report a source again", () => {
    const onSinkError = vi.fn();
    const failing = throwing(new Error("down"));
    const provider = createLoggerProvider((b) => b.addSink(failing), { onSinkError, sinkErrorsOncePerSource: true });
    const logger = provider.logger("a");

    logger.error(CTX, "first");
    expect(() => provider.configure((b) => b.addLevels({ a: "loud" as Threshold }))).toThrow(isConfigError);
    logger.error(CTX, "second");

    expect(onSinkError).toHaveBeenCalledOnce();
  });

  test("with sinkErrorsOncePerSource, reset reports a source again", () => {
    const onSinkError = vi.fn();
    const failure = new Error("down");
    const failing = throwing(failure);
    const provider = createLoggerProvider(undefined, { onSinkError, sinkErrorsOncePerSource: true });
    const emit = emitOf(provider.logger("a"));

    emit().onSinkError(failure, failing);
    emit().onSinkError(failure, failing);
    provider.reset();
    emit().onSinkError(failure, failing);

    expect(onSinkError.mock.calls).toEqual([
      [failure, failing],
      [failure, failing],
    ]);
  });

  test("with sinkErrorsOncePerSource, override does not report a source again", () => {
    const onSinkError = vi.fn();
    const failing = throwing(new Error("down"));
    const provider = createLoggerProvider((b) => b.addSink(failing), { onSinkError, sinkErrorsOncePerSource: true });
    const logger = provider.logger("a");

    logger.error(CTX, "first");
    provider.override("a", "info");
    provider.override("a", null);
    logger.error(CTX, "second");

    expect(onSinkError).toHaveBeenCalledOnce();
  });

  test("with sinkErrorsOncePerSource, onSinkError is still called on the options object", () => {
    const seen: unknown[] = [];
    const options = {
      sinkErrorsOncePerSource: true,
      onSinkError(error: unknown): void {
        expect(this).toBe(options);
        seen.push(error);
      },
    };
    const failure = new Error("down");

    createLoggerProvider((b) => b.addSink(throwing(failure)), options)
      .logger("a")
      .error(CTX, "m");

    expect(seen).toEqual([failure]);
  });

  test("the sources one provider reported are not shared with another", () => {
    const onFirst = vi.fn();
    const onSecond = vi.fn();
    const failing = throwing(new Error("down"));
    const first = createLoggerProvider((b) => b.addSink(failing), { onSinkError: onFirst, sinkErrorsOncePerSource: true });
    const second = createLoggerProvider((b) => b.addSink(failing), { onSinkError: onSecond, sinkErrorsOncePerSource: true });

    first.logger("a").error(CTX, "m");
    second.logger("a").error(CTX, "m");

    expect(onFirst).toHaveBeenCalledOnce();
    expect(onSecond).toHaveBeenCalledOnce();
  });
});

describe("the environment policy layer", () => {
  const ENV = "db:debug;sample=0.5;limit=2/2";
  const ENV_RULES = { sample: ["db"], rateLimit: ["db"] };
  const NO_RULES = { sample: [], rateLimit: [] };

  test("VPG_LOG's modifiers come in with its levels on the first level check", () => {
    const publish = vi.fn();
    const provider = createLoggerProvider((b) => b.sample({ db: 0.9, other: 0.9 }), { environment: () => ENV, publish });
    const logger = provider.logger("db");
    const emit = emitOf(logger);
    expect(Object.keys(emit().policy?.table.rateLimit ?? {})).toEqual([]);

    logger.enabled("debug");

    const published = publish.mock.lastCall?.[0] as LoggingSettings;
    expect(policyLayersOf(published).environment).toEqual(ENV_RULES);
    expect(emit().policy?.table.sample.db).toEqual({ rate: 0.5, upTo: "info" });
    expect(emit().policy?.table.sample.other).toEqual({ rate: 0.9, upTo: "info" });
    expect(emit().policy?.table.rateLimit.db).toMatchObject({ burst: 2, perMinute: 2 });
  });

  test("configure, override and reset each carry it, above the builder's rules", () => {
    const provider = createLoggerProvider(undefined, { environment: () => ENV });

    const configured = provider.configure((b) => b.sample({ db: 0.1 }));
    expect(policyLayersOf(configured).environment).toEqual(ENV_RULES);
    expect(configured.policy.sample.db).toEqual({ rate: 0.5, upTo: "info" });
    expect(policyLayersOf(provider.override("x", "info")).environment).toEqual(ENV_RULES);
    const reset = provider.reset();
    expect(policyLayersOf(reset)).toEqual({ defaults: NO_RULES, builder: NO_RULES, overrides: NO_RULES, environment: ENV_RULES });
  });

  test("a build that ignores the environment leaves its rules out, and the next configure brings them back", () => {
    const provider = createLoggerProvider(undefined, { environment: () => ENV });

    expect(policyLayersOf(provider.configure((b) => b.ignoreEnvironment())).environment).toEqual(NO_RULES);
    expect(policyLayersOf(provider.override("x", "info")).environment).toEqual(NO_RULES);
    expect(policyLayersOf(provider.configure(() => {})).environment).toEqual(ENV_RULES);
  });

  test("a bad VPG_LOG modifier is reported and its entry's level still applies", () => {
    const onIssues = vi.fn();
    const provider = createLoggerProvider(undefined, { environment: () => "db:debug;sample=2", onIssues });

    expect(provider.logger("db").enabled("debug")).toBe(true);
    expect(onIssues).toHaveBeenCalledOnce();
    expect(onIssues.mock.lastCall?.[0]?.[0]).toMatch(/^VPG_LOG: Level spec entry "db:debug;sample=2" keeps its level but skips modifier /);
  });

  test("override touches levels only, keeping the overrides policy layer", () => {
    const name = "__vipengeleProviderOverridePolicyTest";
    const provider = createLoggerProvider(undefined, { warn: () => {} });
    const uninstall = provider.installConsole(name);
    try {
      (globalThis as unknown as Record<string, (spec: string | null) => void>)[name]?.("db:debug;limit=1/1");
      expect(policyLayersOf(provider.override("db", null)).overrides).toEqual({ sample: [], rateLimit: ["db"] });
      (globalThis as unknown as Record<string, (spec: string | null) => void>)[name]?.(null);
      expect(policyLayersOf(provider.override("x", "info")).overrides).toEqual(NO_RULES);
    } finally {
      uninstall();
    }
  });
});

describe("the environment layer", () => {
  test("sits above every other layer: environment over overrides over builder over defaults", () => {
    const provider = createLoggerProvider((b) => b.addLevels({ "*": "info", a: "error", b: "error", c: "error" }), {
      environment: () => "a:trace,b:off",
    });
    provider.override("a", "fatal");
    const settings = provider.override("c", "debug");

    expect(layersOf(settings)).toEqual({
      defaults: { "*": "warn" },
      builder: { "*": "info", a: "error", b: "error", c: "error" },
      overrides: { a: "fatal", c: "debug" },
      environment: { a: "trace", b: "off" },
    });
    expect(provider.logger("a").enabled("trace")).toBe(true);
    expect(provider.logger("b").enabled("fatal")).toBe(false);
    expect(provider.logger("c").enabled("debug")).toBe(true);
    expect(provider.logger("d").enabled("info")).toBe(true);
  });

  test("is read once, on the first level check, and not when the provider or a Logger is created", () => {
    const environment = vi.fn(() => "a:debug");
    const provider = createLoggerProvider((b) => b.addLevels({ b: "info" }), { environment });
    const logger = provider.logger("a");
    expect(environment).not.toHaveBeenCalled();

    expect(logger.enabled("debug")).toBe(true);
    expect(logger.enabled("trace")).toBe(false);
    provider.override("b", "trace");
    provider.configure((b) => b.addLevels({ c: "info" }));
    provider.reset();

    expect(environment).toHaveBeenCalledOnce();
  });

  test.for([
    ["configure", (provider: LoggerProvider) => provider.configure(() => {})],
    ["override", (provider: LoggerProvider) => provider.override("b", "info")],
    ["reset", (provider: LoggerProvider) => provider.reset()],
  ] as const)("is read once by a first %s, whose snapshot carries it", ([, operation]) => {
    const environment = vi.fn(() => "a:debug");
    const provider = createLoggerProvider(undefined, { environment });

    const settings = operation(provider);
    provider.logger("a").enabled("debug");

    expect({ ...settings.layers.environment }).toEqual({ a: "debug" });
    expect(settings.levels.a).toEqual(entryFor("debug"));
    expect(environment).toHaveBeenCalledOnce();
  });

  test("survives clearDefaults and reset", () => {
    const provider = createLoggerProvider(undefined, { environment: () => "a:debug" });

    const cleared = provider.configure((b) => b.clearDefaults().addLevels({ a: "error" }));
    expect({ ...cleared.layers.environment }).toEqual({ a: "debug" });
    expect(provider.logger("a").enabled("debug")).toBe(true);

    const reset = provider.reset();
    expect({ ...reset.layers.environment }).toEqual({ a: "debug" });
    expect(provider.logger("a").enabled("debug")).toBe(true);
  });

  test("ignoreEnvironment removes it until a configure without it, or a reset, restores it", () => {
    const environment = vi.fn(() => "a:debug");
    const provider = createLoggerProvider(undefined, { environment });

    const ignored = provider.configure((b) => b.ignoreEnvironment());
    expect(Object.keys(ignored.layers.environment)).toEqual([]);
    expect(provider.logger("a").enabled("debug")).toBe(false);
    expect(Object.keys(provider.override("b", "info").layers.environment)).toEqual([]);
    expect(environment).not.toHaveBeenCalled();

    const restored = provider.configure(() => {});
    expect({ ...restored.layers.environment }).toEqual({ a: "debug" });
    expect(provider.logger("a").enabled("debug")).toBe(true);

    provider.configure((b) => b.ignoreEnvironment());
    expect({ ...provider.reset().layers.environment }).toEqual({ a: "debug" });
    expect(environment).toHaveBeenCalledOnce();
  });

  test("a starting configure that ignores it leaves it unread through level checks", () => {
    const environment = vi.fn(() => "a:debug");
    const provider = createLoggerProvider((b) => b.ignoreEnvironment(), { environment });

    expect(provider.logger("a").enabled("debug")).toBe(false);
    expect(environment).not.toHaveBeenCalled();
  });

  test("a rejected configure leaves it unread", () => {
    const environment = vi.fn(() => "a:debug");
    const provider = createLoggerProvider(undefined, { environment });

    expect(() => provider.configure((b) => b.addLevels({ a: "loud" as Threshold }))).toThrow(isConfigError);
    expect(environment).not.toHaveBeenCalled();
  });

  test("is empty without an environment option", () => {
    const provider = createLoggerProvider();

    expect(provider.logger("a").enabled("warn")).toBe(true);
    expect(Object.keys(provider.reset().layers.environment)).toEqual([]);
  });

  const unreadable: readonly (readonly [string, () => string | undefined])[] = [
    ["undefined", () => undefined],
    ["a value that is not a string", () => 42 as unknown as string],
    [
      "a throw",
      () => {
        throw new Error("denied");
      },
    ],
    ["an empty string", () => ""],
  ];

  test.for(unreadable)("reads %s as no spec, reporting nothing", ([, environment]) => {
    const onIssues = vi.fn();
    const provider = createLoggerProvider(undefined, { environment, onIssues });

    expect(provider.logger("a").enabled("info")).toBe(false);
    expect(Object.keys(provider.reset().layers.environment)).toEqual([]);
    expect(onIssues).not.toHaveBeenCalled();
  });

  test("calls environment on the options object", () => {
    const options = {
      environment(): string {
        expect(this).toBe(options);
        return "a:debug";
      },
    };

    expect(createLoggerProvider(undefined, options).logger("a").enabled("debug")).toBe(true);
  });

  test("skips a bad entry, reporting it once through onIssues naming VPG_LOG", () => {
    const onIssues = vi.fn();
    const provider = createLoggerProvider(undefined, { environment: () => "a:loud,b:debug", onIssues });
    const logger = provider.logger("b");

    expect(logger.enabled("debug")).toBe(true);
    expect(logger.enabled("debug")).toBe(true);
    provider.reset();

    expect(onIssues.mock.calls).toEqual([[['VPG_LOG: Level spec entry "a:loud" is skipped: invalid level "loud".']]]);
  });

  test("reports its issues on their own, after the configure is in force and before the build's", () => {
    const calls: string[][] = [];
    const provider: LoggerProvider = createLoggerProvider(undefined, {
      environment: () => "a:loud",
      onIssues: (issues): void => {
        expect(provider.logger("b").enabled("debug")).toBe(true);
        calls.push([...issues]);
      },
    });

    provider.configure((b) => b.addSpec("b:debug,c"));

    expect(calls).toEqual([
      ['VPG_LOG: Level spec entry "a:loud" is skipped: invalid level "loud".'],
      ['Level spec entry "c" is skipped: expected "category:level" with exactly one ":".'],
    ]);
  });

  test("a throwing onIssues never reaches a level check or an override", () => {
    const onIssues = vi.fn(() => {
      throw new Error("warn target down");
    });
    const first = createLoggerProvider(undefined, { environment: () => "a:loud,b:debug", onIssues });
    const second = createLoggerProvider(undefined, { environment: () => "a:loud,b:debug", onIssues });

    expect(first.logger("b").enabled("debug")).toBe(true);
    expect(second.override("c", "info").levels.b).toEqual(entryFor("debug"));
    expect(onIssues).toHaveBeenCalledTimes(2);
  });

  test("a first level check publishes the configuration with it when it holds a level", () => {
    const publish = vi.fn();
    const provider = createLoggerProvider((b) => b.addLevels({ c: "info" }), { environment: () => "a:debug", publish });

    provider.logger("a").enabled("debug");
    provider.logger("a").enabled("debug");

    expect(publish).toHaveBeenCalledOnce();
    const published = publish.mock.calls[0]?.[0] as LoggingSettings;
    expect(layersOf(published)).toEqual({ defaults: { "*": "warn" }, builder: { c: "info" }, overrides: {}, environment: { a: "debug" } });
    expect(published.levels.a).toEqual(entryFor("debug"));
  });

  test("a first level check publishes nothing when it holds no level", () => {
    const publish = vi.fn();
    const provider = createLoggerProvider(undefined, { environment: () => "a:loud", publish });

    provider.logger("a").enabled("debug");

    expect(publish).not.toHaveBeenCalled();
  });

  test("a throwing publish on a first level check leaves it in force and never reaches the caller", () => {
    const publish = vi.fn(() => {
      throw new Error("slot down");
    });
    const provider = createLoggerProvider(undefined, { environment: () => "a:debug", publish });
    const logger = provider.logger("a");

    expect(logger.enabled("debug")).toBe(true);
    expect(logger.enabled("debug")).toBe(true);
    expect(publish).toHaveBeenCalledOnce();
  });

  test("a supplied resolve is asked after the first level check has published it", () => {
    let published: LoggingSettings | undefined;
    const provider = createLoggerProvider(undefined, {
      environment: () => "a:debug",
      publish: (settings) => {
        published = settings;
      },
      resolve: (category) => entryFor(published?.levels[category]?.level ?? "warn"),
    });

    expect(provider.logger("a").enabled("debug")).toBe(true);
  });
});

describe("the default warn line", () => {
  test("writes to console.warn with breadcrumbs suppressed", () => {
    const name = "__vipengeleProviderWarnSuppressionTest";
    const seen: boolean[] = [];
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {
      seen.push(breadcrumbsSuppressed());
    });
    const provider = createLoggerProvider();
    const uninstall = provider.installConsole(name);
    try {
      (globalThis as unknown as Record<string, () => void>)[name]?.();
    } finally {
      uninstall();
      consoleWarn.mockRestore();
    }

    expect(seen).toEqual([true]);
    expect(breadcrumbsSuppressed()).toBe(false);
  });
});
