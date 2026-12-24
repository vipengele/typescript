import { type SerializedError, type SerializeErrorOptions, serializeError } from "@vipengele/ts-core-common";
import {
  type Breadcrumb,
  contextBreadcrumbs,
  ExecutionContext,
  requestIdKey,
  userPrincipal,
} from "@vipengele/ts-core-common/execution-context";
import { type Resource, Scope } from "@vipengele/ts-core-common/scope";
import { secretKeys } from "@vipengele/ts-core-redaction";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readContextFields } from "../context-fields";
import { aContext, clearResource, SPAN, SPAN_ID, setAll, TRACE, TRACE_ID } from "./context.test-support";
import type { ErrorEvent } from "./event";
import type { IntegrationHost } from "./integration";
import { type CaptureInput, createCapture, type Pipeline } from "./pipeline";
import { createReporter } from "./reporter";
import { createTestTransport } from "./transports/test-transport";

const CTX = ExecutionContext.root();

// biome-ignore lint/security/noSecrets: a fixed marker string, flagged only for its entropy
const CUT = "…[truncated]";

const RESOURCE_KEYS = [
  "service.name",
  "service.version",
  "service.dist",
  "deployment.environment.name",
  "process.runtime.name",
  "process.runtime.version",
  "os.type",
  "os.version",
  "browser.name",
  "browser.version",
  "device.type",
];

const EVENT_ID = /^[0-9a-f]{32}$/;

function onlyEvent(events: readonly ErrorEvent[]): ErrorEvent {
  expect(events).toHaveLength(1);
  return events[0] as ErrorEvent;
}

function aReporter() {
  const transport = createTestTransport();
  return { transport, reporter: createReporter((b) => b.transport(transport)) };
}

afterEach(() => {
  clearResource();
  vi.restoreAllMocks();
});

describe("context properties in an event", () => {
  it("lays the context's properties beneath the call's attributes, the call's value winning a shared key", () => {
    const { transport, reporter } = aReporter();

    const context = aContext({ shared: "context", contextOnly: 1 });
    reporter.captureException(context, new Error("hello"), { attributes: { shared: "call", callOnly: 2 } });

    expect(onlyEvent(transport.events).attributes).toEqual({ shared: "call", contextOnly: 1, callOnly: 2 });
  });

  it("takes the properties of every ancestor up to the root, the nearest winning", () => {
    const { transport, reporter } = aReporter();
    const context = aContext({ outer: "outer", both: "outer" });
    setAll(ExecutionContext.root(), { process: "p", both: "root" });
    const step = context.child("step");
    setAll(step, { inner: "inner", both: "inner" });

    reporter.captureMessage(step, "hello");

    expect(onlyEvent(transport.events).attributes).toEqual({ process: "p", outer: "outer", inner: "inner", both: "inner" });
  });

  it("keeps the call's own attributes intact when the context holds more properties than the breadth bound", () => {
    const { transport, reporter } = aReporter();
    const many = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`key${index}`, index]));

    const context = aContext(many);
    reporter.captureException(context, new Error("hello"), { attributes: { callOnly: "kept", key0: "call" } });

    const attributes = onlyEvent(transport.events).attributes;
    expect(attributes.callOnly).toBe("kept");
    expect(attributes.key0).toBe("call");
    expect(Object.keys(attributes).length).toBeGreaterThan(100);
  });

  it("keeps the context's truncation marker under a free key when the call's attributes are truncated too", () => {
    const { transport, reporter } = aReporter();
    const many = (prefix: string) => Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`${prefix}${index}`, index]));

    const context = aContext(many("property"));
    reporter.captureException(context, new Error("hello"), { attributes: { "…#1": "taken", ...many("call") } });

    const attributes = onlyEvent(transport.events).attributes;
    expect(attributes["…"]).toMatch(/^\[Truncated: \d+ more\]$/);
    expect(attributes["…#1"]).toBe("taken");
    expect(attributes["…#2"]).toBe("[Truncated: 50 more]");
  });

  it("leaves the context's truncation marker under its own key when the call's attributes are not truncated", () => {
    const { transport, reporter } = aReporter();
    const many = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`property${index}`, index]));

    const context = aContext(many);
    reporter.captureException(context, new Error("hello"), { attributes: { callOnly: 1 } });

    expect(onlyEvent(transport.events).attributes["…"]).toBe("[Truncated: 50 more]");
  });

  it("separates the properties of two contexts whose captures interleave", () => {
    const { transport, reporter } = aReporter();
    const first = aContext({ request: "a" });
    const second = ExecutionContext.root().newUnitOfWork("request");
    setAll(second, { other: "b" });

    reporter.captureMessage(first, "one");
    reporter.captureMessage(second, "two");
    reporter.captureMessage(first, "three");

    expect(transport.events.map((event) => event.attributes)).toEqual([{ request: "a" }, { other: "b" }, { request: "a" }]);
  });

  it("merges a null-prototype call attributes record with the context's properties", () => {
    const { transport, reporter } = aReporter();
    const call = Object.create(null) as Record<string, unknown>;
    call.shared = "call";
    call.callOnly = true;

    const context = aContext({ shared: "context", contextOnly: true });
    reporter.captureException(context, new Error("hello"), { attributes: call });

    expect(onlyEvent(transport.events).attributes).toEqual({ shared: "call", contextOnly: true, callOnly: true });
  });

  it("keeps a __proto__ attribute a plain key instead of replacing the prototype of the merged record", () => {
    const { transport, reporter } = aReporter();
    const call = JSON.parse('{"__proto__": {"polluted": true}, "plain": 1}') as Record<string, unknown>;

    const context = aContext({ contextOnly: 1 });
    reporter.captureException(context, new Error("hello"), { attributes: call });

    const attributes = onlyEvent(transport.events).attributes;
    expect(Object.getPrototypeOf(attributes)).toBe(Object.prototype);
    expect(attributes).not.toHaveProperty("polluted");
    expect(Object.keys(attributes)).toEqual(expect.arrayContaining(["contextOnly", "plain"]));
  });

  it("keeps the framework's own properties out of the attributes", () => {
    const { transport, reporter } = aReporter();
    aContext();
    const context = ExecutionContext.root().continueFrom({ upstreamId: "up-1", upstreamService: "cart" }, "request");
    context.set(requestIdKey, "req-1");

    reporter.captureMessage(context, "hello");

    expect(onlyEvent(transport.events).attributes).toEqual({});
  });

  it("drops a capture whose context is not one, and still returns an id", () => {
    const { transport, reporter } = aReporter();

    expect(reporter.captureException(undefined as unknown as ExecutionContext, new Error("boom"))).toMatch(EVENT_ID);

    expect(transport.events).toEqual([]);
  });
});

describe("the Resource an event is sent with", () => {
  it("hands send the Resource Scope.resource() returns at capture, alongside the event", () => {
    const sent: [ErrorEvent, Resource][] = [];
    const reporter = createReporter((b) =>
      b.transport({
        send: (event, resource) => {
          sent.push([event, resource]);
        },
        flush: async () => true,
        close: async () => true,
      }),
    );

    const id = reporter.captureMessage(CTX, "hello");

    expect(sent).toHaveLength(1);
    expect(sent[0]?.[0].id).toBe(id);
    expect(sent[0]?.[1]).toEqual(Scope.resource());
    expect(Object.isFrozen(sent[0]?.[1])).toBe(true);
  });

  it("carries a Resource set through Scope.setResource on the next event after the Reporter exists", () => {
    const { transport, reporter } = aReporter();

    reporter.captureMessage(CTX, "before");
    Scope.setResource({ "service.name": "checkout", "service.version": "1.2.3" });
    reporter.captureMessage(CTX, "after");

    expect(transport.resources).toHaveLength(2);
    expect(transport.resources[1]).toEqual(Scope.resource());
    expect(transport.resources[0]?.["service.name"]).toBeUndefined();
    expect(transport.resources[1]?.["service.name"]).toBe("checkout");
    expect(transport.resources[1]?.["service.version"]).toBe("1.2.3");
  });

  it("still delivers the event, with every Resource key undefined, when reading the Resource throws", () => {
    const { transport, reporter } = aReporter();
    vi.spyOn(Scope, "resource").mockImplementation(() => {
      throw new Error("resource unreadable");
    });

    const id = reporter.captureException(CTX, new Error("hello"), { attributes: { callOnly: 1 } });

    expect(onlyEvent(transport.events).id).toBe(id);
    expect(transport.resources).toHaveLength(1);
    const resource = transport.resources[0] as Resource;
    expect(Object.keys(resource).sort()).toEqual([...RESOURCE_KEYS].sort());
    for (const key of RESOURCE_KEYS) {
      expect(resource[key as keyof Resource]).toBeUndefined();
    }
    expect(Object.isFrozen(resource)).toBe(true);
  });
});

describe("the enabled environments gate", () => {
  function aGatedReporter(environments: readonly string[], clock: () => number = () => 1) {
    const transport = createTestTransport();
    return { transport, reporter: createReporter((b) => b.transport(transport).clock(clock).enabledEnvironments(environments)) };
  }

  /** An error that counts every read of its `name`, `message` and `stack`, so a test sees whether normalization reached it. */
  function aWatchedError() {
    const read = vi.fn();
    const error = new Error("boom");
    for (const key of ["name", "message", "stack"] as const) {
      Object.defineProperty(error, key, {
        get: () => {
          read(key);
          return key;
        },
      });
    }
    return { error, read };
  }

  it("sends an event whose environment the list holds, with the Resource naming it", () => {
    Scope.setResource({ "deployment.environment.name": "production" });
    const { transport, reporter } = aGatedReporter(["staging", "production"]);

    const id = reporter.captureException(CTX, new Error("boom"));

    expect(onlyEvent(transport.events).id).toBe(id);
    expect(transport.resources[0]?.["deployment.environment.name"]).toBe("production");
  });

  it("drops an event whose environment the list does not hold before normalizing it, and still returns an id", () => {
    Scope.setResource({ "deployment.environment.name": "development" });
    const clock = vi.fn(() => 1);
    const { transport, reporter } = aGatedReporter(["production"], clock);
    const { error, read } = aWatchedError();

    const exceptionId = reporter.captureException(CTX, error, { attributes: { call: 1 } });
    const messageId = reporter.captureMessage(CTX, "hello");

    expect(exceptionId).toMatch(EVENT_ID);
    expect(messageId).toMatch(EVENT_ID);
    expect(exceptionId).not.toBe(messageId);
    expect(read).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    expect(transport.events).toEqual([]);
    expect(transport.resources).toEqual([]);
  });

  it("sends an event whose Resource has no environment", () => {
    clearResource();
    const { transport, reporter } = aGatedReporter(["production"]);

    reporter.captureMessage(CTX, "hello");

    expect(onlyEvent(transport.events).message).toBe("hello");
    expect(transport.resources[0]?.["deployment.environment.name"]).toBeUndefined();
  });

  it("counts the empty string as an environment, dropping it unless the list holds it", () => {
    Scope.setResource({ "deployment.environment.name": "" });
    const dropped = aGatedReporter(["production"]);
    const kept = aGatedReporter(["", "production"]);

    dropped.reporter.captureMessage(CTX, "hello");
    kept.reporter.captureMessage(CTX, "hello");

    expect(dropped.transport.events).toEqual([]);
    expect(onlyEvent(kept.transport.events).message).toBe("hello");
    expect(kept.transport.resources[0]?.["deployment.environment.name"]).toBe("");
  });

  it("sends every event, whatever its environment, when no list is set", () => {
    Scope.setResource({ "deployment.environment.name": "anywhere" });
    const { transport, reporter } = aReporter();

    reporter.captureMessage(CTX, "hello");

    expect(onlyEvent(transport.events).message).toBe("hello");
  });

  it("sends the event, with every Resource key undefined, when reading the Resource throws", () => {
    Scope.setResource({ "deployment.environment.name": "development" });
    const { transport, reporter } = aGatedReporter(["production"]);
    vi.spyOn(Scope, "resource").mockImplementation(() => {
      throw new Error("resource unreadable");
    });

    const id = reporter.captureMessage(CTX, "hello");

    expect(onlyEvent(transport.events).id).toBe(id);
    expect(transport.resources[0]?.["deployment.environment.name"]).toBeUndefined();
  });

  it("follows a Scope.setResource from the next event on", () => {
    Scope.setResource({ "deployment.environment.name": "development" });
    const { transport, reporter } = aGatedReporter(["production"]);

    reporter.captureMessage(CTX, "first");
    Scope.setResource({ "deployment.environment.name": "production" });
    reporter.captureMessage(CTX, "second");
    Scope.setResource({ "deployment.environment.name": "development" });
    reporter.captureMessage(CTX, "third");

    expect(onlyEvent(transport.events).message).toBe("second");
  });

  it("reads the Resource once per event, and sends the event with the Resource the gate read", () => {
    Scope.setResource({ "deployment.environment.name": "staging" });
    // The clock runs during enrichment, after the gate and before delivery.
    const clock = vi.fn(() => {
      Scope.setResource({ "deployment.environment.name": "production" });
      return 1;
    });
    const { transport, reporter } = aGatedReporter(["staging"], clock);
    const resource = vi.spyOn(Scope, "resource");

    reporter.captureMessage(CTX, "first");

    expect(resource).toHaveBeenCalledOnce();
    expect(clock).toHaveBeenCalledOnce();
    expect(onlyEvent(transport.events).message).toBe("first");
    expect(transport.resources[0]?.["deployment.environment.name"]).toBe("staging");
    expect(transport.resources[0]).toBe(resource.mock.results[0]?.value);

    reporter.captureMessage(CTX, "second");

    expect(resource).toHaveBeenCalledTimes(2);
    expect(clock).toHaveBeenCalledOnce();
    expect(transport.events).toHaveLength(1);
  });
});

describe("the limits an event is cut to", () => {
  function aLimitedReporter(limits: SerializeErrorOptions) {
    const transport = createTestTransport();
    return { transport, reporter: createReporter((b) => b.transport(transport).limits(limits)) };
  }

  function anErrorWithFrames(count: number, message = "boom"): Error {
    const error = new Error(message);
    const lines = Array.from({ length: count }, (_, index) => `    at fn${index} (/app/src/file.js:${index + 1}:1)`);
    error.stack = [`Error: ${message}`, ...lines].join("\n");
    return error;
  }

  it("cuts a message longer than maxStringLength and appends the truncation suffix", () => {
    const { transport, reporter } = aLimitedReporter({ maxStringLength: 5 });

    reporter.captureMessage(CTX, "abcdefgh");

    expect(onlyEvent(transport.events).message).toBe(`abcde${CUT}`);
  });

  it("keeps a message exactly maxStringLength long as it is", () => {
    const { transport, reporter } = aLimitedReporter({ maxStringLength: 5 });

    reporter.captureMessage(CTX, "abcde");

    expect(onlyEvent(transport.events).message).toBe("abcde");
  });

  it("keeps a message of 8192 code units and cuts one of 8193 when no maxStringLength is set", () => {
    const { transport, reporter } = aReporter();

    reporter.captureMessage(CTX, "a".repeat(8192));
    reporter.captureMessage(CTX, "a".repeat(8193));

    expect(transport.events[0]?.message).toBe("a".repeat(8192));
    expect(transport.events[1]?.message).toBe(`${"a".repeat(8192)}${CUT}`);
  });

  it("keeps the first maxBreadth frames, the throw site first, with no marker for the rest", () => {
    const { transport, reporter } = aLimitedReporter({ maxBreadth: 2 });

    reporter.captureException(CTX, anErrorWithFrames(5));

    expect(onlyEvent(transport.events).exception?.frames.map((frame) => frame.function)).toEqual(["fn0", "fn1"]);
  });

  it("keeps every frame when there are no more than maxBreadth", () => {
    const { transport, reporter } = aLimitedReporter({ maxBreadth: 3 });

    reporter.captureException(CTX, anErrorWithFrames(3));

    expect(onlyEvent(transport.events).exception?.frames.map((frame) => frame.function)).toEqual(["fn0", "fn1", "fn2"]);
  });

  it("caps the frames of every link of the exception chain", () => {
    const { transport, reporter } = aLimitedReporter({ maxBreadth: 1 });
    const outer = anErrorWithFrames(4, "outer");
    outer.cause = anErrorWithFrames(4, "inner");

    reporter.captureException(CTX, outer);

    const exception = onlyEvent(transport.events).exception;
    expect(exception?.frames).toHaveLength(1);
    expect(exception?.cause?.frames).toHaveLength(1);
  });

  it("keeps 100 frames and drops the rest when no maxBreadth is set", () => {
    const { transport, reporter } = aReporter();

    reporter.captureException(CTX, anErrorWithFrames(150));

    const frames = onlyEvent(transport.events).exception?.frames ?? [];
    expect(frames).toHaveLength(100);
    expect(frames[99]?.function).toBe("fn99");
  });

  it("caps frames at the same default breadth that attributes are cut to", () => {
    const { transport, reporter } = aReporter();

    reporter.captureException(CTX, anErrorWithFrames(150), { attributes: { entries: Array.from({ length: 150 }, (_, index) => index) } });

    const event = onlyEvent(transport.events);
    const kept = (event.attributes.entries as unknown[]).length - 1;
    expect(kept).toBeLessThan(150);
    expect(event.exception?.frames).toHaveLength(kept);
  });

  it("bounds the call's attributes and the context's properties by the configured limits", () => {
    const { transport, reporter } = aLimitedReporter({ maxStringLength: 3 });

    const context = aContext({ scoped: "abcdef" });
    reporter.captureMessage(context, "m");
    reporter.captureException(CTX, new Error("e"), { attributes: { called: "abcdef" } });

    expect(transport.events[0]?.attributes.scoped).toBe(`abc${CUT}`);
    expect(transport.events[1]?.attributes.called).toBe(`abc${CUT}`);
  });

  it("bounds the exception chain by the configured limits", () => {
    const { transport, reporter } = aLimitedReporter({ maxLinks: 1, maxStringLength: 4 });
    const error = new Error("outermost", { cause: new Error("middle", { cause: new Error("innermost") }) });

    reporter.captureException(CTX, error);

    const exception = onlyEvent(transport.events).exception;
    expect(exception?.message).toBe(`oute${CUT}`);
    expect(exception?.cause?.message).toBe(`midd${CUT}`);
    expect(exception?.cause?.cause?.type).toBe("[Truncated]");
  });
});

describe("processors and beforeSend", () => {
  function tagging(tag: string): (event: ErrorEvent) => ErrorEvent {
    return (event) => ({ ...event, attributes: { ...event.attributes, order: `${event.attributes.order ?? ""}${tag}` } });
  }

  it("runs the builder's processors in the order added, then beforeSend, before the transport", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) =>
      b.transport(transport).beforeSend(tagging("s")).addProcessor(tagging("a")).addProcessor(tagging("b")),
    );

    expect(reporter.captureMessage(CTX, "m")).toMatch(EVENT_ID);

    expect(onlyEvent(transport.events).attributes.order).toBe("abs");
  });

  it("runs only the beforeSend hook set last", () => {
    const transport = createTestTransport();
    const first = vi.fn(tagging("first"));
    const reporter = createReporter((b) => b.transport(transport).beforeSend(first).beforeSend(tagging("last")));

    reporter.captureMessage(CTX, "m");

    expect(first).not.toHaveBeenCalled();
    expect(onlyEvent(transport.events).attributes.order).toBe("last");
  });

  it("drops an event beforeSend returns null for, and still returns its id", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).beforeSend(() => null));

    expect(reporter.captureException(CTX, new Error("boom"))).toMatch(EVENT_ID);
    expect(transport.events).toEqual([]);
  });

  it("hands processors and beforeSend an event already redacted", () => {
    const transport = createTestTransport();
    const seen: unknown[] = [];
    const record = (event: ErrorEvent): ErrorEvent => {
      seen.push(event.attributes.password);
      return event;
    };
    const reporter = createReporter((b) => b.transport(transport).addProcessor(record).beforeSend(record));

    reporter.captureMessage(CTX, "m");
    const context = aContext({ password: "hunter2" });
    reporter.captureException(context, new Error("boom"), { attributes: { password: "hunter2" } });

    expect(seen).toEqual([undefined, undefined, "[REDACTED]", "[REDACTED]"]);
    expect(transport.events[1]?.attributes.password).toBe("[REDACTED]");
  });

  it("never throws out of a capture when a processor throws, and drops the event", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) =>
      b.transport(transport).addProcessor(() => {
        throw new Error("processor failed");
      }),
    );

    expect(() => reporter.captureMessage(CTX, "m")).not.toThrow();
    expect(transport.events).toEqual([]);
  });
});

describe("sampling", () => {
  function aSampledReporter(rate: number, random: () => number, clock: () => number = () => 1) {
    const transport = createTestTransport();
    return { transport, reporter: createReporter((b) => b.transport(transport).clock(clock).sampleRate(rate).random(random)) };
  }

  it("sends an event when random() returns less than the rate", () => {
    const { transport, reporter } = aSampledReporter(0.5, () => 0.49);

    const id = reporter.captureMessage(CTX, "kept");

    expect(onlyEvent(transport.events).id).toBe(id);
  });

  it("drops an event when random() returns exactly the rate, and still returns an id", () => {
    const { transport, reporter } = aSampledReporter(0.5, () => 0.5);

    expect(reporter.captureMessage(CTX, "dropped")).toMatch(EVENT_ID);
    expect(transport.events).toEqual([]);
  });

  it("draws one number per event, and keeps or drops each on its own", () => {
    const draws = [0.1, 0.9, 0.2];
    const random = vi.fn(() => draws.shift() as number);
    const { transport, reporter } = aSampledReporter(0.5, random);

    reporter.captureMessage(CTX, "first");
    reporter.captureMessage(CTX, "second");
    reporter.captureMessage(CTX, "third");

    expect(random).toHaveBeenCalledTimes(3);
    expect(transport.events.map((event) => event.message)).toEqual(["first", "third"]);
  });

  it("drops an event outside the sample before normalizing it, and runs no later stage", () => {
    const clock = vi.fn(() => 1);
    const processor = vi.fn((event: ErrorEvent) => event);
    const beforeSend = vi.fn((event: ErrorEvent) => event);
    const transport = createTestTransport();
    const send = vi.spyOn(transport, "send");
    const reporter = createReporter((b) =>
      b
        .transport(transport)
        .clock(clock)
        .sampleRate(0.1)
        .random(() => 0.5)
        .addProcessor(processor)
        .beforeSend(beforeSend),
    );
    const error = new Error("boom");
    const read = vi.fn();
    Object.defineProperty(error, "message", {
      get: () => {
        read();
        return "boom";
      },
    });

    expect(reporter.captureException(CTX, error)).toMatch(EVENT_ID);

    expect(read).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    expect(processor).not.toHaveBeenCalled();
    expect(beforeSend).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("does not draw for an event the environment gate drops", () => {
    Scope.setResource({ "deployment.environment.name": "development" });
    const random = vi.fn(() => 0);
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).enabledEnvironments(["production"]).random(random));

    reporter.captureMessage(CTX, "hello");

    expect(random).not.toHaveBeenCalled();
    expect(transport.events).toEqual([]);
  });

  it("keeps every event at the default rate of 1 drawn with Math.random", () => {
    const { transport, reporter } = aReporter();

    for (let index = 0; index < 20; index += 1) {
      reporter.captureMessage(CTX, `event ${index}`);
    }

    expect(transport.events).toHaveLength(20);
  });

  it("drops every event at a rate of 0 drawn with Math.random", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).sampleRate(0));

    for (let index = 0; index < 20; index += 1) {
      reporter.captureMessage(CTX, `event ${index}`);
    }

    expect(transport.events).toEqual([]);
  });

  it("keeps every event at a rate of 1 set explicitly and drawn with Math.random", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).sampleRate(1));

    for (let index = 0; index < 20; index += 1) {
      reporter.captureMessage(CTX, `event ${index}`);
    }

    expect(transport.events).toHaveLength(20);
  });

  it("keeps every event at a rate of 1 even when random() returns its largest value", () => {
    const { transport, reporter } = aSampledReporter(1, () => 1 - Number.EPSILON);

    reporter.captureMessage(CTX, "kept");

    expect(onlyEvent(transport.events).message).toBe("kept");
  });

  it("draws with Math.random when a pipeline sets a rate and no random source", () => {
    const transport = createTestTransport();
    const random = vi.spyOn(Math, "random");
    const capture = createCapture({ clock: () => 1, processors: [], transport, sampleRate: 0 });

    expect(capture({ kind: "message", context: CTX, message: "dropped" }, { handled: true, source: "capture" })).toMatch(EVENT_ID);

    expect(random).toHaveBeenCalled();
    expect(transport.events).toEqual([]);
  });

  it("drops every event at a rate of 0 even when random() returns 0", () => {
    const { transport, reporter } = aSampledReporter(0, () => 0);

    reporter.captureMessage(CTX, "dropped");

    expect(transport.events).toEqual([]);
  });
});

describe("ignoreErrors", () => {
  function anIgnoringReporter(patterns: readonly (string | RegExp)[], processor: (event: ErrorEvent) => ErrorEvent = (event) => event) {
    const transport = createTestTransport();
    return { transport, reporter: createReporter((b) => b.transport(transport).ignoreErrors(patterns).addProcessor(processor)) };
  }

  class TimeoutError extends Error {
    override name = "TimeoutError";
  }

  it("drops an exception whose type and message contain a string pattern, and still returns an id", () => {
    const { transport, reporter } = anIgnoringReporter(["ResizeObserver loop"]);

    expect(reporter.captureException(CTX, new Error("ResizeObserver loop limit exceeded"))).toMatch(EVENT_ID);
    expect(transport.events).toEqual([]);
  });

  it("matches a string pattern against the exception's type", () => {
    const { transport, reporter } = anIgnoringReporter(["TimeoutError: "]);

    reporter.captureException(CTX, new TimeoutError("request took too long"));
    reporter.captureException(CTX, new Error("request took too long"));

    expect(onlyEvent(transport.events).exception?.type).toBe("Error");
  });

  it("drops an exception a RegExp matches in its type and message", () => {
    const { transport, reporter } = anIgnoringReporter([/^TimeoutError: request/]);

    reporter.captureException(CTX, new TimeoutError("request took too long"));
    reporter.captureException(CTX, new Error("request took too long"));

    expect(onlyEvent(transport.events).exception?.type).toBe("Error");
  });

  it("drops an exception a RegExp anchored to the start matches in its message alone", () => {
    const { transport, reporter } = anIgnoringReporter([/^request took/]);

    reporter.captureException(CTX, new TimeoutError("request took too long"));
    reporter.captureException(CTX, new Error("the request took too long"));

    expect(onlyEvent(transport.events).exception?.message).toBe("the request took too long");
  });

  it("matches only the top exception of the chain, never its cause", () => {
    const { transport, reporter } = anIgnoringReporter(["socket hang up"]);

    reporter.captureException(CTX, new Error("fetch failed", { cause: new Error("socket hang up") }));

    expect(onlyEvent(transport.events).exception?.message).toBe("fetch failed");
  });

  it("drops every capture a global RegExp matches, whatever position an earlier test left it at", () => {
    const pattern = /flaky/g;
    const { transport, reporter } = anIgnoringReporter([pattern]);

    reporter.captureException(CTX, new Error("flaky network"));
    reporter.captureException(CTX, new Error("flaky network"));
    pattern.lastIndex = 99;
    reporter.captureMessage(CTX, "flaky network");

    expect(transport.events).toEqual([]);
  });

  it("drops a captured message whose text a pattern matches", () => {
    const { transport, reporter } = anIgnoringReporter(["heartbeat", /^noise$/]);

    reporter.captureMessage(CTX, "missed heartbeat");
    reporter.captureMessage(CTX, "noise");
    reporter.captureMessage(CTX, "kept");

    expect(onlyEvent(transport.events).message).toBe("kept");
  });

  it("drops nothing with an empty list", () => {
    const { transport, reporter } = anIgnoringReporter([]);

    reporter.captureException(CTX, new Error("boom"));
    reporter.captureMessage(CTX, "hello");

    expect(transport.events).toHaveLength(2);
  });

  it("drops a matching event before the processors and the transport run", () => {
    const processor = vi.fn((event: ErrorEvent) => event);
    const { transport, reporter } = anIgnoringReporter(["boom"], processor);
    const send = vi.spyOn(transport, "send");

    expect(reporter.captureException(CTX, new Error("boom"))).toMatch(EVENT_ID);

    expect(processor).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("deduplication", () => {
  const HANDLED = { handled: true, source: "capture" } as const;
  const UNHANDLED = { handled: false, source: "global.error" } as const;

  /** Every error made by one line that calls this has the same frames. */
  function errorAt(message: string): Error {
    return new Error(message);
  }

  function aDedupingReporter(configure: Parameters<typeof createReporter>[0] = (b) => b) {
    const transport = createTestTransport();
    return { transport, reporter: createReporter((b) => configure(b.transport(transport))) };
  }

  it("drops an exception identical to the one before it, and still returns its id", () => {
    const { transport, reporter } = aDedupingReporter();
    const ids: string[] = [];

    for (let index = 0; index < 3; index += 1) {
      ids.push(reporter.captureException(CTX, errorAt("boom"), { attributes: { index } }));
    }

    expect(onlyEvent(transport.events).id).toBe(ids[0]);
    expect(ids[1]).toMatch(EVENT_ID);
    expect(ids[2]).toMatch(EVENT_ID);
  });

  it("collapses a message captured twice in a row", () => {
    const { transport, reporter } = aDedupingReporter();

    reporter.captureMessage(CTX, "hello");
    reporter.captureMessage(CTX, "hello");

    expect(onlyEvent(transport.events).message).toBe("hello");
  });

  it("sends A, B, A, since an event is compared with the last one that passed only", () => {
    const { transport, reporter } = aDedupingReporter();

    reporter.captureMessage(CTX, "A");
    reporter.captureMessage(CTX, "B");
    reporter.captureMessage(CTX, "A");

    expect(transport.events.map((event) => event.message)).toEqual(["A", "B", "A"]);
  });

  it("sends errors with the same message thrown from different places", () => {
    const { transport, reporter } = aDedupingReporter();

    reporter.captureException(CTX, errorAt("boom"));
    reporter.captureException(CTX, new Error("boom"));
    reporter.captureException(CTX, new TypeError("boom"));

    expect(transport.events).toHaveLength(3);
  });

  it("compares the event a processor returns, so a processor that rewrites the message changes what counts as a duplicate", () => {
    const messages = ["first", "second", "second"];
    const { transport, reporter } = aDedupingReporter((b) =>
      b.addProcessor((event) => ({ ...event, message: messages.shift() as string })),
    );

    reporter.captureMessage(CTX, "same");
    reporter.captureMessage(CTX, "same");
    reporter.captureMessage(CTX, "same");

    expect(transport.events.map((event) => event.message)).toEqual(["first", "second"]);
  });

  it("drops events whose fingerprints a processor set equal, and sends those it set different", () => {
    const fingerprints = [["a"], ["a"], ["b"]];
    const { transport, reporter } = aDedupingReporter((b) =>
      b.addProcessor((event) => ({ ...event, fingerprint: fingerprints.shift() as string[] })),
    );

    reporter.captureMessage(CTX, "one");
    reporter.captureMessage(CTX, "two");
    reporter.captureMessage(CTX, "two");

    expect(transport.events.map((event) => event.message)).toEqual(["one", "two"]);
  });

  it("sends every duplicate with dedupe(false)", () => {
    const { transport, reporter } = aDedupingReporter((b) => b.dedupe(false));

    reporter.captureMessage(CTX, "hello");
    reporter.captureMessage(CTX, "hello");

    expect(transport.events).toHaveLength(2);
  });

  it("runs the processors and beforeSend for a duplicate it then drops", () => {
    const processor = vi.fn((event: ErrorEvent) => event);
    const beforeSend = vi.fn((event: ErrorEvent) => event);
    const { transport, reporter } = aDedupingReporter((b) => b.addProcessor(processor).beforeSend(beforeSend));

    reporter.captureMessage(CTX, "hello");
    reporter.captureMessage(CTX, "hello");

    expect(processor).toHaveBeenCalledTimes(2);
    expect(beforeSend).toHaveBeenCalledTimes(2);
    expect(transport.events).toHaveLength(1);
  });

  it("never compares with an event beforeSend dropped", () => {
    let drop = true;
    const { transport, reporter } = aDedupingReporter((b) =>
      b.beforeSend((event) => {
        const kept = drop ? null : event;
        drop = false;
        return kept;
      }),
    );

    reporter.captureMessage(CTX, "hello");
    reporter.captureMessage(CTX, "hello");

    expect(onlyEvent(transport.events).message).toBe("hello");
  });

  it("compares with an event that passed it even when the rate limit then dropped that event", () => {
    const times = [0, 0, 10_000, 10_000];
    const { transport, reporter } = aDedupingReporter((b) => b.clock(() => times.shift() as number).rateLimit({ burst: 1, perMinute: 60 }));

    reporter.captureMessage(CTX, "A");
    reporter.captureMessage(CTX, "B");
    reporter.captureMessage(CTX, "B");
    reporter.captureMessage(CTX, "C");

    expect(transport.events.map((event) => event.message)).toEqual(["A", "C"]);
  });

  it("keeps a last event per capture function", () => {
    const transport = createTestTransport();
    const first = createCapture({ clock: () => 1, processors: [], transport });
    const second = createCapture({ clock: () => 1, processors: [], transport });

    first({ kind: "message", context: CTX, message: "hello" }, HANDLED);
    second({ kind: "message", context: CTX, message: "hello" }, HANDLED);

    expect(transport.events).toHaveLength(2);
  });

  it("turns off in a pipeline that sets dedupe to false", () => {
    const transport = createTestTransport();
    const capture = createCapture({ clock: () => 1, processors: [], transport, dedupe: false });

    capture({ kind: "message", context: CTX, message: "hello" }, HANDLED);
    capture({ kind: "message", context: CTX, message: "hello" }, HANDLED);

    expect(transport.events).toHaveLength(2);
  });

  describe("an unhandled event", () => {
    it("is never dropped as a duplicate, and never becomes the event the next one is compared with", () => {
      const transport = createTestTransport();
      const capture = createCapture({ clock: () => 1, processors: [], transport });

      capture({ kind: "message", context: CTX, message: "hello" }, UNHANDLED);
      capture({ kind: "message", context: CTX, message: "hello" }, UNHANDLED);
      capture({ kind: "message", context: CTX, message: "hello" }, HANDLED);
      capture({ kind: "message", context: CTX, message: "other" }, UNHANDLED);
      capture({ kind: "message", context: CTX, message: "hello" }, HANDLED);

      expect(transport.events.map((event) => [event.message, event.mechanism.handled])).toEqual([
        ["hello", false],
        ["hello", false],
        ["hello", true],
        ["other", false],
      ]);
    });

    it("takes no token, and is sent when the bucket is empty", () => {
      const transport = createTestTransport();
      const capture = createCapture({ clock: () => 1, processors: [], transport, rateLimit: { burst: 1, perMinute: 1 } });

      capture({ kind: "message", context: CTX, message: "unhandled 1" }, UNHANDLED);
      capture({ kind: "message", context: CTX, message: "handled 1" }, HANDLED);
      capture({ kind: "message", context: CTX, message: "handled 2" }, HANDLED);
      capture({ kind: "message", context: CTX, message: "unhandled 2" }, UNHANDLED);

      expect(transport.events.map((event) => event.message)).toEqual(["unhandled 1", "handled 1", "unhandled 2"]);
    });

    it("is delivered after a loop of handled errors floods the reporter", async () => {
      let crash: IntegrationHost | undefined;
      // A fixed clock keeps the rate limit's token bucket from refilling while the loop runs.
      const { transport, reporter } = aDedupingReporter((b) =>
        b
          .clock(() => 1)
          .add({
            name: "crash",
            setup: (host) => {
              crash = host;
            },
          }),
      );

      for (let index = 0; index < 500; index += 1) {
        reporter.captureException(CTX, new Error(`render ${index}`));
      }
      const id = crash?.capture(CTX, new Error("fatal"), { mechanism: { handled: false, source: "global.error" }, level: "fatal" });

      expect(transport.events).toHaveLength(61);
      expect(transport.events.at(-1)?.id).toBe(id);
      expect(transport.events.at(-1)?.exception?.message).toBe("fatal");
      await reporter.close();
    });

    it("still runs ignoreErrors and beforeSend", () => {
      const transport = createTestTransport();
      const beforeSend = vi.fn(() => null);
      const capture = createCapture({ clock: () => 1, processors: [], transport, ignoreErrors: ["ignored"], beforeSend });

      capture({ kind: "message", context: CTX, message: "ignored" }, UNHANDLED);
      capture({ kind: "message", context: CTX, message: "withheld" }, UNHANDLED);

      expect(beforeSend).toHaveBeenCalledOnce();
      expect(transport.events).toEqual([]);
    });
  });
});

describe("the rate limit", () => {
  it("runs the processors and beforeSend for an event it then drops, and still returns its id", () => {
    const processor = vi.fn((event: ErrorEvent) => event);
    const beforeSend = vi.fn((event: ErrorEvent) => event);
    const transport = createTestTransport();
    const reporter = createReporter((b) =>
      b.transport(transport).rateLimit({ burst: 1, perMinute: 1 }).addProcessor(processor).beforeSend(beforeSend),
    );

    reporter.captureMessage(CTX, "first");
    const id = reporter.captureMessage(CTX, "second");

    expect(id).toMatch(EVENT_ID);
    expect(processor).toHaveBeenCalledTimes(2);
    expect(beforeSend).toHaveBeenCalledTimes(2);
    expect(onlyEvent(transport.events).message).toBe("first");
  });

  it("takes no token for an event a processor or beforeSend drops", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) =>
      b
        .transport(transport)
        .rateLimit({ burst: 1, perMinute: 1 })
        .beforeSend((event) => (event.message === "withheld" ? null : event)),
    );

    reporter.captureMessage(CTX, "withheld");
    reporter.captureMessage(CTX, "sent");

    expect(onlyEvent(transport.events).message).toBe("sent");
  });

  it("takes no token for a duplicate", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).rateLimit({ burst: 2, perMinute: 1 }));

    reporter.captureMessage(CTX, "same");
    reporter.captureMessage(CTX, "same");
    reporter.captureMessage(CTX, "other");

    expect(transport.events.map((event) => event.message)).toEqual(["same", "other"]);
  });

  it("reads the clock once per event", () => {
    const clock = vi.fn(() => 1);
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).clock(clock));

    reporter.captureMessage(CTX, "first");
    reporter.captureMessage(CTX, "second");

    expect(clock).toHaveBeenCalledTimes(2);
  });
});

describe("the context's identity in an event", () => {
  /** A context holding every field a record can name, and a span. */
  function aFullContext(): ExecutionContext {
    aContext();
    const context = ExecutionContext.root().continueFrom(
      { correlationId: "op-1", upstreamId: "up-1", upstreamService: "cart" },
      "POST /orders",
    );
    context.set(requestIdKey, "req-1");
    context.authenticate(userPrincipal("ada"));
    return context.withSpan(SPAN);
  }

  function identityOf(event: ErrorEvent) {
    const { execution_context, correlation_id, request_id, upstream_id, upstream_service, security_context, trace } = event;
    return { execution_context, correlation_id, request_id, upstream_id, upstream_service, security_context, trace };
  }

  it("carries every field of the context and its span on an exception and a message", () => {
    const { transport, reporter } = aReporter();
    const context = aFullContext();

    reporter.captureException(context, new Error("boom"));
    reporter.captureMessage(context, "hello");

    const identity = {
      execution_context: { id: context.id, chain: context.chain.join(","), entry_point: "POST /orders" },
      correlation_id: "op-1",
      request_id: "req-1",
      upstream_id: "up-1",
      upstream_service: "cart",
      security_context: { id: context.security?.id, principal_kind: "user", principal_id: "ada" },
      trace: TRACE,
    };
    expect(transport.events.map(identityOf)).toEqual([identity, identity]);
  });

  it("leaves out each field the context lacks, and the trace of a span that is invalid or only active in OpenTelemetry", () => {
    const { transport, reporter } = aReporter();
    const slot = Symbol.for("opentelemetry.js.api.1");
    const registry = globalThis as unknown as Record<symbol, unknown>;
    registry[slot] = { context: { active: () => ({ getValue: () => SPAN }) } };
    try {
      reporter.captureMessage(CTX, "no span");
      reporter.captureMessage(
        CTX.withSpan({ spanContext: () => ({ traceId: "0".repeat(32), spanId: SPAN_ID, traceFlags: 1 }) }),
        "invalid span",
      );
    } finally {
      delete registry[slot];
    }

    expect(transport.events).toHaveLength(2);
    for (const event of transport.events) {
      expect(event.execution_context?.id).toBe(CTX.id);
      for (const key of ["correlation_id", "request_id", "upstream_id", "upstream_service", "security_context", "trace"]) {
        expect(event).not.toHaveProperty(key);
      }
    }
  });

  it("is not redacted, even by a policy matching its names", () => {
    const transport = createTestTransport();
    const keys = ["id", "chain", "correlation_id", "request_id", "principal_id", "security_context", "traceId", "trace"];
    const reporter = createReporter((b) => b.transport(transport).redaction({ keys }));
    const context = aFullContext();

    reporter.captureMessage(context, "hello");

    expect(onlyEvent(transport.events)).toMatchObject({ ...readContextFields(context), trace: TRACE });
  });

  it("is put back when a processor or beforeSend removes or replaces it, before the next one runs", () => {
    const context = aFullContext();
    const seen: unknown[] = [];
    const strip = ({ id, time, level, mechanism, attributes, message }: ErrorEvent): ErrorEvent =>
      // A processor whose types are bypassed returns an event with no context fields.
      ({ id, time, level, mechanism, attributes, message: `${message}!` }) as ErrorEvent;
    const forge = (event: ErrorEvent): ErrorEvent => {
      seen.push(identityOf(event));
      event.trace = { traceId: TRACE_ID.toUpperCase(), spanId: SPAN_ID, flags: 0 };
      return {
        ...event,
        execution_context: { id: "x", chain: "x", entry_point: "x" },
        correlation_id: "forged",
        security_context: { id: "x", principal_kind: "system", principal_id: "x" },
      };
    };
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).addProcessor(strip).beforeSend(forge));

    reporter.captureMessage(context, "hello");

    const event = onlyEvent(transport.events);
    const identity = { ...readContextFields(context), trace: TRACE };
    expect(event.message).toBe("hello!");
    expect(seen).toEqual([identity]);
    expect(identityOf(event)).toEqual(identity);
  });

  it("does not take from a processor a field or a trace the context lacks", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) =>
      b.transport(transport).addProcessor((event) => ({ ...event, correlation_id: "forged", request_id: "forged", trace: TRACE })),
    );

    reporter.captureMessage(CTX, "hello");

    const event = onlyEvent(transport.events);
    expect(event).not.toHaveProperty("correlation_id");
    expect(event).not.toHaveProperty("request_id");
    expect(event).not.toHaveProperty("trace");
  });
});

describe("a serialized exception", () => {
  const LOGGED = { handled: true, source: "logger" } as const;
  const FIELDS = readContextFields(CTX);
  const OTHER_TRACE = { traceId: "a".repeat(32), spanId: "b".repeat(16), flags: 0 };

  /** A capture function over a test transport, with `options` laid over a fixed clock and no processors. */
  function aCapture(options: Partial<Pipeline> = {}) {
    const transport = createTestTransport();
    return { transport, capture: createCapture({ clock: () => 1, processors: [], transport, ...options }) };
  }

  function serialized(error: SerializedError, extra: Partial<CaptureInput> = {}): CaptureInput {
    return { kind: "serialized-exception", error, level: "error", attributes: {}, fields: FIELDS, trail: CTX, ...extra } as CaptureInput;
  }

  /** An error with a `cause` whose own cause is an `AggregateError`, each link carrying data and a stack. */
  function aChain(): Error {
    const inner = new AggregateError(
      [new TypeError("first"), Object.assign(new RangeError("second"), { password: "hunter2" })],
      "both failed",
    );
    const cause = new Error("socket hang up", { cause: inner });
    return Object.assign(new Error("fetch failed", { cause }), { token: "abc", status: 503 });
  }

  /** `value` with every nested object frozen. */
  function deepFreeze<T>(value: T): T {
    if (typeof value === "object" && value !== null) {
      for (const nested of Object.values(value)) {
        deepFreeze(nested);
      }
      Object.freeze(value);
    }
    return value;
  }

  it("takes its attributes, context fields and trace from the input, and only the trail from the context it is handed", () => {
    const { transport, capture } = aCapture();
    const written = readContextFields(aContext());
    const trail = aContext({ contextOnly: "context", shared: "context" }).withSpan(SPAN);
    trail.addBreadcrumb({ message: "step", time: 1 });

    capture(serialized(serializeError(new Error("boom")), { attributes: { shared: "record", own: 1 }, fields: written, trail }), LOGGED);

    const event = onlyEvent(transport.events);
    expect(event.attributes).toEqual({ shared: "record", own: 1 });
    expect(event.execution_context).toEqual(written.execution_context);
    expect(event).not.toHaveProperty("trace");
    expect(event.breadcrumbs).toEqual([{ message: "step", time: 1 }]);
  });

  it("carries no breadcrumbs when its trail can only be recorded into", () => {
    const { transport, capture } = aCapture();

    capture(serialized(serializeError(new Error("boom")), { trail: { addBreadcrumb: () => {} } }), LOGGED);

    expect(onlyEvent(transport.events)).not.toHaveProperty("breadcrumbs");
  });

  it("produces the same exception record, frames included, as the thrown error it was serialized from", () => {
    const error = aChain();
    const { transport, capture } = aCapture({ dedupe: false });

    capture({ kind: "exception", context: CTX, error }, LOGGED);
    capture(serialized(serializeError(error)), LOGGED);

    const [thrown, logged] = transport.events as [ErrorEvent, ErrorEvent];
    expect(logged.exception).toEqual(thrown.exception);
    expect(logged.exception?.frames.length).toBeGreaterThan(0);
    expect(logged.exception?.cause?.cause?.errors?.map((link) => link.message)).toEqual(["first", "second"]);
    expect(logged.exception?.cause?.cause?.errors?.[0]?.frames.length).toBeGreaterThan(0);
    expect("message" in logged).toBe(false);
  });

  it("cuts each link's frames at maxBreadth, as for a thrown error", () => {
    const error = aChain();
    const { transport, capture } = aCapture({ limits: { maxBreadth: 1 } });

    capture(serialized(serializeError(error)), LOGGED);

    const exception = onlyEvent(transport.events).exception;
    expect(exception?.frames).toHaveLength(1);
    expect(exception?.cause?.frames).toHaveLength(1);
  });

  it("is matched by ignoreErrors as the thrown error it was serialized from is", () => {
    class TimeoutError extends Error {
      override name = "TimeoutError";
    }
    const { transport, capture } = aCapture({ ignoreErrors: [/^TimeoutError: request/, /^socket/], dedupe: false });

    capture(serialized(serializeError(new TimeoutError("request took too long"))), LOGGED);
    capture(serialized(serializeError(new Error("socket hang up"))), LOGGED);
    capture(serialized(serializeError(new Error("fetch failed", { cause: new Error("socket hang up") }))), LOGGED);

    expect(onlyEvent(transport.events).exception?.message).toBe("fetch failed");
  });

  it("is a duplicate of the thrown error it was serialized from, and of an identical serialized capture", () => {
    const error = aChain();
    const { transport, capture } = aCapture();

    capture({ kind: "exception", context: CTX, error }, LOGGED);
    capture(serialized(serializeError(error)), LOGGED);
    capture(serialized(serializeError(error)), LOGGED);

    expect(onlyEvent(transport.events).exception?.message).toBe("fetch failed");
  });

  it("is redacted as the thrown error it was serialized from is, its attributes included", () => {
    const error = aChain();
    const attributes = { apiKey: "sk-live", user: "ada" };
    const { transport, capture } = aCapture({ redaction: secretKeys, dedupe: false });

    capture({ kind: "exception", context: CTX, error, attributes }, LOGGED);
    capture(serialized(serializeError(error), { attributes }), LOGGED);

    const [thrown, logged] = transport.events as [ErrorEvent, ErrorEvent];
    expect(logged).toEqual({ ...thrown, id: logged.id });
    expect(logged.attributes.apiKey).not.toBe("sk-live");
    expect(logged.attributes.user).toBe("ada");
    expect(logged.exception?.data?.token).not.toBe("abc");
    expect(logged.exception?.cause?.cause?.errors?.[1]?.data?.password).not.toBe("hunter2");
  });

  it("redacts a synthetic link's JSON message as for the thrown value it was serialized from", () => {
    const thrownValue = { password: "hunter2", reason: "nope" };
    const { transport, capture } = aCapture({ redaction: secretKeys, dedupe: false });

    capture({ kind: "exception", context: CTX, error: thrownValue }, LOGGED);
    capture(serialized(serializeError(thrownValue)), LOGGED);

    const [thrown, logged] = transport.events as [ErrorEvent, ErrorEvent];
    expect(logged.exception).toEqual(thrown.exception);
    expect(logged.exception?.message).not.toContain("hunter2");
  });

  it("honours the level and attributes it is given", () => {
    const { transport, capture } = aCapture();

    capture(serialized(serializeError(new Error("boom")), { level: "fatal", attributes: { shared: "call", order: 7 } }), LOGGED);

    const event = onlyEvent(transport.events);
    expect(event.level).toBe("fatal");
    expect(event.attributes).toEqual({ shared: "call", order: 7 });
    expect(event.mechanism).toEqual(LOGGED);
  });

  it("carries its own trace", () => {
    const { transport, capture } = aCapture();

    capture(serialized(serializeError(new Error("boom")), { trace: OTHER_TRACE }), LOGGED);

    expect(onlyEvent(transport.events).trace).toEqual(OTHER_TRACE);
  });

  it("leaves a frozen input untouched, and hands processors an event that shares no object with it", () => {
    const error = deepFreeze(serializeError(aChain()));
    const snapshot = structuredClone(error);
    const input = deepFreeze(serialized(error, { attributes: { token: "abc" }, trace: OTHER_TRACE }));
    const { transport, capture } = aCapture({
      redaction: null,
      processors: [
        (event) => {
          (event.exception?.data as Record<string, unknown>).token = "changed";
          (event.exception?.cause as { message: string }).message = "changed";
          (event.exception?.cause?.cause?.errors?.[1]?.data as Record<string, unknown>).password = "changed";
          return event;
        },
      ],
    });

    capture(input, LOGGED);

    const event = onlyEvent(transport.events);
    expect(event.exception?.data?.token).toBe("changed");
    expect(error).toEqual(snapshot);
    expect(input).toEqual(serialized(snapshot, { attributes: { token: "abc" }, trace: OTHER_TRACE }));
  });
});

describe("the breadcrumb trail in an event", () => {
  /** A capture function over a test transport, with `options` laid over a fixed clock and no processors. */
  function aCapture(options: Partial<Pipeline> = {}) {
    const transport = createTestTransport();
    return { transport, capture: createCapture({ clock: () => 1, processors: [], transport, ...options }) };
  }

  /** Records one crumb per message into the trail of `context`, at times 1, 2, 3 and on. */
  function record(context: ExecutionContext, ...messages: string[]): void {
    for (const [index, message] of messages.entries()) {
      context.addBreadcrumb({ message, time: index + 1 });
    }
  }

  const messagesOf = (event: ErrorEvent | undefined) => event?.breadcrumbs?.map((crumb) => crumb.message);

  it("carries the Unit of Work's trail, oldest first, on a captured exception and a captured message", () => {
    const { transport, reporter } = aReporter();

    const context = aContext();
    context.addBreadcrumb({ message: "clicked", category: "ui", level: "info", data: { button: "save" }, time: 5 });
    context.addBreadcrumb({ message: "fetched", time: 6 });
    reporter.captureException(context, new Error("boom"));
    reporter.captureMessage(context, "hello");

    const trail = [
      { time: 5, message: "clicked", category: "ui", level: "info", data: { button: "save" } },
      { time: 6, message: "fetched" },
    ];
    expect(transport.events).toHaveLength(2);
    expect(transport.events[0]?.breadcrumbs).toEqual(trail);
    expect(transport.events[1]?.breadcrumbs).toEqual(trail);
  });

  it("carries the trail a child context shares with its parent", () => {
    const { transport, capture } = aCapture();
    const context = aContext();
    const step = context.child("step");
    record(context, "outer");
    record(step, "inner");

    capture({ kind: "message", context, message: "from the parent" }, { handled: true, source: "capture" });
    capture({ kind: "message", context: step, message: "from the child" }, { handled: true, source: "capture" });

    expect(transport.events.map(messagesOf)).toEqual([
      ["outer", "inner"],
      ["outer", "inner"],
    ]);
  });

  it("leaves the field out when the trail is empty", () => {
    const { transport, capture } = aCapture();

    const context = aContext();
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    expect("breadcrumbs" in onlyEvent(transport.events)).toBe(false);
  });

  it("leaves the field out, and runs no hook, when maxBreadcrumbs is 0", () => {
    const beforeBreadcrumb = vi.fn((crumb: Breadcrumb) => crumb);
    const { transport, capture } = aCapture({ maxBreadcrumbs: 0, beforeBreadcrumb });

    const context = aContext();
    record(context, "first");
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    expect("breadcrumbs" in onlyEvent(transport.events)).toBe(false);
    expect(beforeBreadcrumb).not.toHaveBeenCalled();
  });

  it("keeps the newest maxBreadcrumbs crumbs, oldest first", () => {
    const { transport, capture } = aCapture({ maxBreadcrumbs: 2 });

    const context = aContext();
    record(context, "a", "b", "c", "d");
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    expect(messagesOf(onlyEvent(transport.events))).toEqual(["c", "d"]);
  });

  it("keeps up to 100 crumbs when no maxBreadcrumbs is set", () => {
    const { transport, capture } = aCapture();

    const context = aContext();
    record(context, ...Array.from({ length: 120 }, (_, index) => `crumb${index}`));
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    const messages = messagesOf(onlyEvent(transport.events));
    expect(messages).toHaveLength(100);
    expect(messages?.[0]).toBe("crumb20");
    expect(messages?.[99]).toBe("crumb119");
  });

  it("runs beforeBreadcrumb on each crumb, oldest first, and attaches what it returns", () => {
    const seen: string[] = [];
    const { transport, capture } = aCapture({
      beforeBreadcrumb: (crumb) => {
        seen.push(crumb.message);
        return { ...crumb, message: crumb.message.toUpperCase() };
      },
    });

    const context = aContext();
    record(context, "a", "b", "c");
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    expect(seen).toEqual(["a", "b", "c"]);
    expect(messagesOf(onlyEvent(transport.events))).toEqual(["A", "B", "C"]);
  });

  it("hands beforeBreadcrumb a copy, so changing it leaves the buffer as it was", () => {
    const { transport, capture } = aCapture({
      beforeBreadcrumb: (crumb) => {
        const writable = crumb as { message: string; data?: Record<string, unknown> };
        writable.message = "changed";
        (writable.data as Record<string, unknown>).key = "changed";
        return crumb;
      },
    });

    const context = aContext();
    context.addBreadcrumb({ message: "original", data: { key: "original" }, time: 1 });
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    expect(contextBreadcrumbs(context)).toEqual([{ time: 1, message: "original", data: { key: "original" } }]);

    expect(onlyEvent(transport.events).breadcrumbs).toEqual([{ time: 1, message: "changed", data: { key: "changed" } }]);
  });

  it("drops only the crumb for which beforeBreadcrumb throws, returns null or returns a non-object", () => {
    const { transport, capture } = aCapture({
      beforeBreadcrumb: (crumb) => {
        switch (crumb.message) {
          case "throws":
            throw new Error("hook failed");
          case "null":
            return null;
          case "string":
            return "not a crumb" as unknown as Breadcrumb;
          default:
            return crumb;
        }
      },
    });

    const context = aContext();
    record(context, "kept1", "throws", "null", "string", "kept2");
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    expect(messagesOf(onlyEvent(transport.events))).toEqual(["kept1", "kept2"]);
  });

  it("runs beforeBreadcrumb before the newest maxBreadcrumbs are kept", () => {
    const { transport, capture } = aCapture({
      maxBreadcrumbs: 2,
      beforeBreadcrumb: (crumb) => (crumb.message === "d" ? null : crumb),
    });

    const context = aContext();
    record(context, "a", "b", "c", "d");
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    expect(messagesOf(onlyEvent(transport.events))).toEqual(["b", "c"]);
  });

  it("leaves out a data beforeBreadcrumb returns that is not an object", () => {
    const { transport, capture } = aCapture({
      beforeBreadcrumb: (crumb) => ({ ...crumb, data: "not data" }) as unknown as Breadcrumb,
    });

    const context = aContext();
    context.addBreadcrumb({ message: "a", data: { key: 1 }, time: 1 });
    capture({ kind: "message", context: context, message: "hello" }, { handled: true, source: "capture" });

    expect(onlyEvent(transport.events).breadcrumbs).toEqual([{ time: 1, message: "a" }]);
  });

  it("cuts each crumb's data to the Reporter's limits", () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).limits({ maxStringLength: 3 }));

    const context = aContext();
    context.addBreadcrumb({ message: "a long message stays whole", data: { note: "abcdefgh" }, time: 1 });
    reporter.captureMessage(context, "hi");

    expect(onlyEvent(transport.events).breadcrumbs).toEqual([
      { time: 1, message: "a long message stays whole", data: { note: `abc${CUT}` } },
    ]);
  });

  it("leaves the buffer as it was after attaching it", () => {
    const { transport, capture } = aCapture();

    const context = aContext();
    record(context, "a", "b");
    capture({ kind: "message", context: context, message: "one" }, { handled: true, source: "capture" });
    capture({ kind: "message", context: context, message: "two" }, { handled: true, source: "capture" });

    expect(contextBreadcrumbs(context).map((crumb) => crumb.message)).toEqual(["a", "b"]);

    expect(transport.events.map(messagesOf)).toEqual([
      ["a", "b"],
      ["a", "b"],
    ]);
  });

  it("is seen by every processor and by beforeSend", () => {
    const seen: (string[] | undefined)[] = [];
    const transport = createTestTransport();
    const reporter = createReporter((b) =>
      b
        .transport(transport)
        .addProcessor((event) => {
          seen.push(messagesOf(event));
          return { ...event, breadcrumbs: [...(event.breadcrumbs ?? []), { time: 9, message: "added" }] };
        })
        .beforeSend((event) => {
          seen.push(messagesOf(event));
          return event;
        }),
    );

    const context = aContext();
    record(context, "a");
    reporter.captureMessage(context, "hello");

    expect(seen).toEqual([["a"], ["a", "added"]]);
    expect(messagesOf(onlyEvent(transport.events))).toEqual(["a", "added"]);
  });

  it("does not stop deduplication: two events differing only in their trail are duplicates", () => {
    const { transport, capture } = aCapture();
    const sameSite = () => new Error("same");

    const context = aContext();
    for (const message of ["first", "second"]) {
      context.addBreadcrumb({ message, time: 1 });
      capture({ kind: "exception", context: context, error: sameSite() }, { handled: true, source: "capture" });
    }

    expect(messagesOf(onlyEvent(transport.events))).toEqual(["first"]);
  });
});
