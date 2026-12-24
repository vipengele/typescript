import type { Attributes, SerializedError } from "@vipengele/ts-core-common";
import { contextKey, ExecutionContext, requestIdKey, userPrincipal } from "@vipengele/ts-core-common/execution-context";
import type { Resource } from "@vipengele/ts-core-common/scope";
import { type RedactionPolicy, secretKeys } from "@vipengele/ts-core-redaction";
import { afterEach, describe, expect, type Mock, test, vi } from "vitest";
import { type BindingLayer, DROPPED_ATTRIBUTE, emitRecord, evaluateAttributes } from "./emit";
import { isNormalized, markNormalized } from "./normalized";
import type { Admission } from "./policy";
import type { EmitSettings, LogProcessor, LogRecord, Sink, SinkRegistration } from "./record";
import { redactionProcessor } from "./redaction-processor";

const CTX = ExecutionContext.root();

/** The context fields of a record written under {@link CTX}. */
const CTX_FIELDS = { execution_context: { id: CTX.id, chain: CTX.id, entry_point: "root" } };

/** A context beneath `parent` holding `properties`. */
function contextWith(properties: Record<string, unknown>, parent: ExecutionContext = CTX): ExecutionContext {
  const context = parent.child("request");
  for (const [name, value] of Object.entries(properties)) {
    context.set(contextKey(name), value);
  }
  return context;
}

const RESOURCE: Resource = Object.freeze({
  "service.name": "checkout",
  "service.version": "1.2.3",
  "service.dist": "web",
  "deployment.environment.name": "production",
  "process.runtime.name": "node",
  "process.runtime.version": "24.0.0",
  "os.type": "linux",
  "os.version": "6.1",
  "browser.name": "chrome",
  "browser.version": "126.0",
  "device.type": "desktop",
});

interface Written {
  readonly record: LogRecord;
  readonly resource: Resource;
}

/** A sink that keeps every record it is handed. */
function collector(): Sink & { readonly written: Written[] } {
  const written: Written[] = [];
  return {
    written,
    write(record, resource) {
      written.push({ record, resource });
    },
  };
}

/** A binding layer that always reads `attributes`. */
function layer(attributes: Attributes): BindingLayer {
  return { read: () => attributes };
}

/** `sink` registered with `processors` running ahead of it alone. */
function registered(sink: Sink, ...processors: LogProcessor[]): SinkRegistration {
  return { sink, processors };
}

type SettingsOverrides = Partial<Omit<EmitSettings, "sinks">> & {
  /** A plain sink is registered with no processors of its own. */
  readonly sinks?: readonly (Sink | SinkRegistration)[];
};

function settings({ sinks = [], ...overrides }: SettingsOverrides = {}): EmitSettings {
  return {
    sinks: sinks.map((entry) => ("write" in entry ? registered(entry) : entry)),
    processors: [],
    clock: () => 1_700_000_000_000.25,
    redaction: null,
    resource: () => RESOURCE,
    onSinkError: () => {},
    ...overrides,
  };
}

describe("emitRecord", () => {
  test("writes one record, with the resource, to every sink in order", () => {
    const order: string[] = [];
    const first = collector();
    const second = collector();
    const sinks: Sink[] = [
      {
        write(record, resource) {
          order.push("first");
          first.write(record, resource, CTX);
        },
      },
      {
        write(record, resource) {
          order.push("second");
          second.write(record, resource, CTX);
        },
      },
    ];

    emitRecord(settings({ sinks }), CTX, "info", "app.db", "connected", { host: "db1", port: 5432 }, undefined);

    expect(order).toEqual(["first", "second"]);
    expect(first.written).toHaveLength(1);
    const { record, resource } = first.written[0] as Written;
    expect(record).toEqual({
      time: 1_700_000_000_000.25,
      level: "info",
      category: "app.db",
      message: "connected",
      attributes: { host: "db1", port: 5432 },
      ...CTX_FIELDS,
    });
    expect(Object.hasOwn(record, "error")).toBe(false);
    expect(Object.hasOwn(record, "timestamp")).toBe(false);
    expect(resource).toBe(RESOURCE);
    expect(second.written[0]?.record).toBe(record);
  });

  test("the record is frozen, so one sink cannot change what the next one sees", () => {
    const after = collector();
    const onSinkError = vi.fn();
    const tamper: Sink = {
      write(record) {
        (record as { message: string }).message = "tampered";
      },
    };

    emitRecord(settings({ sinks: [tamper, after], onSinkError }), CTX, "warn", "a", "original", undefined, undefined);

    expect(Object.isFrozen(after.written[0]?.record)).toBe(true);
    expect(after.written[0]?.record.message).toBe("original");
    expect(onSinkError).toHaveBeenCalledOnce();
    expect(onSinkError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError);
  });

  test.each([
    { policy: "no policy", redaction: null },
    { policy: "a policy", redaction: secretKeys },
  ])("with $policy, a write at any depth of the attributes or the error chain throws and changes nothing", ({ redaction }) => {
    const after = collector();
    const onSinkError = vi.fn();
    const errorOf = (record: LogRecord): SerializedError => record.error as SerializedError;
    const causeOf = (record: LogRecord): SerializedError => (errorOf(record).errors as SerializedError[])[0]?.cause as SerializedError;
    const writes: ((record: LogRecord) => void)[] = [
      (record) => {
        (record.attributes.nested as Record<string, unknown>).value = "tampered";
      },
      (record) => {
        ((record.attributes.list as unknown[])[0] as Record<string, unknown>).value = "tampered";
      },
      (record) => {
        (errorOf(record).data as Record<string, unknown>).detail = "tampered";
      },
      (record) => {
        ((errorOf(record).data as Record<string, unknown>).meta as unknown[]).push("tampered");
      },
      (record) => {
        (errorOf(record).errors as unknown[]).push("tampered");
      },
      (record) => {
        causeOf(record).message = "tampered";
      },
      (record) => {
        (causeOf(record).data as Record<string, unknown>).retries = 0;
      },
    ];
    const tamperers: Sink[] = writes.map((write) => ({ write }));
    const cause = Object.assign(new Error("root"), { retries: 3 });
    const error = Object.assign(new AggregateError([new Error("member", { cause })], "outer"), { detail: "d", meta: [1] });

    emitRecord(
      settings({ sinks: [...tamperers, after], redaction, onSinkError }),
      CTX,
      "error",
      "a",
      "m",
      { nested: { value: "v" }, list: [{ value: "w" }] },
      error,
    );

    expect(onSinkError).toHaveBeenCalledTimes(writes.length);
    for (const [thrown] of onSinkError.mock.calls) {
      expect(thrown).toBeInstanceOf(TypeError);
    }
    const record = after.written[0]?.record as LogRecord;
    expect(record.attributes).toEqual({ nested: { value: "v" }, list: [{ value: "w" }] });
    expect(record.error?.data).toEqual({ detail: "d", meta: [1] });
    expect(record.error?.errors).toHaveLength(1);
    expect(record.error?.errors?.[0]?.cause).toMatchObject({ message: "root", data: { retries: 3 } });
  });

  test("freezing the record never freezes the caller's attributes or error", () => {
    const sink = collector();
    const attributes = { nested: { value: "v" }, list: [{ value: "w" }] };
    const meta = { tags: ["x"] };
    const error = Object.assign(new Error("e"), { meta });

    emitRecord(settings({ sinks: [sink], redaction: null }), CTX, "error", "a", "m", attributes, error);
    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "error", "a", "m", attributes, error);

    expect(Object.isFrozen(sink.written[0]?.record.attributes.nested)).toBe(true);
    expect(Object.isFrozen(sink.written[1]?.record.error?.data?.meta)).toBe(true);
    for (const value of [attributes, attributes.nested, attributes.list, attributes.list[0], error, meta, meta.tags]) {
      expect(Object.isFrozen(value)).toBe(false);
    }
  });

  test("normalizes the attributes into their JSON-safe shape, and defaults them to an empty record", () => {
    const sink = collector();
    const date = new Date("2024-01-02T03:04:05.000Z");

    emitRecord(
      settings({ sinks: [sink] }),
      CTX,
      "debug",
      "a",
      "m",
      { at: date, big: 10n, tags: new Set(["x"]), map: new Map([["k", 1]]), skipped: undefined },
      undefined,
    );
    emitRecord(settings({ sinks: [sink] }), CTX, "debug", "a", "m", undefined, undefined);

    expect(sink.written[0]?.record.attributes).toEqual({ at: date.toISOString(), big: "10n", tags: ["x"], map: { k: 1 } });
    expect(sink.written[1]?.record.attributes).toEqual({});
  });

  test("serializes an error with its whole cause and errors chain", () => {
    const sink = collector();
    const root = Object.assign(new Error("root cause"), { code: "ENOENT", path: "/tmp/x" });
    const inner = new TypeError("inner", { cause: root });
    const aggregate = new AggregateError([inner, "plain string"], "many failed");

    emitRecord(settings({ sinks: [sink] }), CTX, "error", "a", "failed", undefined, aggregate);

    const error = sink.written[0]?.record.error;
    expect(error).toMatchObject({
      type: "AggregateError",
      message: "many failed",
      errors: [
        {
          type: "TypeError",
          message: "inner",
          cause: { type: "Error", message: "root cause", code: "ENOENT", data: { code: "ENOENT", path: "/tmp/x" } },
        },
        { type: "Error", message: "plain string", synthetic: true },
      ],
    });
    expect(typeof error?.stack).toBe("string");
  });

  test("a thrown value that is not an Error, null included, is serialized as a synthetic error", () => {
    const sink = collector();

    emitRecord(settings({ sinks: [sink] }), CTX, "fatal", "a", "m", undefined, { reason: "quota" });
    emitRecord(settings({ sinks: [sink] }), CTX, "fatal", "a", "m", undefined, null);
    emitRecord(settings({ sinks: [sink] }), CTX, "fatal", "a", "m", undefined, 0);

    expect(sink.written.map(({ record }) => record.error)).toEqual([
      { type: "Error", message: '{"reason":"quota"}', synthetic: true },
      { type: "Error", message: "null", synthetic: true },
      { type: "Error", message: "0", synthetic: true },
    ]);
  });

  test("an undefined error gives a record without an error", () => {
    const sink = collector();

    emitRecord(settings({ sinks: [sink] }), CTX, "error", "a", "m", undefined, undefined);

    expect(Object.hasOwn(sink.written[0]?.record as LogRecord, "error")).toBe(false);
  });
});

describe("emitRecord bindings", () => {
  test("merges the call's attributes over the bindings, the call winning a shared key", () => {
    const sink = collector();
    const bindings = Object.freeze({ requestId: "r-1", step: "bound" });

    emitRecord(settings({ sinks: [sink] }), CTX, "info", "a", "m", { step: "call", status: 200 }, undefined, [layer(bindings)]);
    emitRecord(settings({ sinks: [sink] }), CTX, "info", "a", "m", undefined, undefined, [layer(bindings)]);

    expect(sink.written.map(({ record }) => record.attributes)).toEqual([
      { requestId: "r-1", step: "call", status: 200 },
      { requestId: "r-1", step: "bound" },
    ]);
    expect(bindings).toEqual({ requestId: "r-1", step: "bound" });
  });

  test("redacts a bound secret key with the policy in force", () => {
    const sink = collector();

    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "info", "a", "m", { user: "ada" }, undefined, [
      layer({ apiKey: "k" }),
    ]);

    expect(sink.written[0]?.record.attributes).toEqual({ apiKey: "[REDACTED]", user: "ada" });
  });
});

describe("emitRecord binding layers", () => {
  test("reads every layer once per record, a later layer winning a shared key over an earlier one", () => {
    const sink = collector();
    const first = vi.fn(() => Object.freeze({ step: "first", first: 1 }));
    const second = vi.fn(() => Object.freeze({ step: "second", second: 2 }));

    emitRecord(settings({ sinks: [sink, collector()] }), CTX, "info", "a", "m", { call: 3 }, undefined, [
      { read: first },
      { read: second },
    ]);

    expect(sink.written[0]?.record.attributes).toEqual({ step: "second", first: 1, second: 2, call: 3 });
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
  });

  test("with no sink it reads no layer", () => {
    const read = vi.fn(() => ({}));

    emitRecord(settings({ sinks: [] }), CTX, "info", "a", "m", undefined, undefined, [{ read }]);

    expect(read).not.toHaveBeenCalled();
  });
});

describe("emitRecord attributes thunk", () => {
  test("runs once per record however many sinks receive it, and writes what it returns, normalized", () => {
    const first = collector();
    const second = collector();
    const date = new Date("2024-01-02T03:04:05.000Z");
    const thunk = vi.fn(() => ({ at: date, big: 10n }));

    emitRecord(settings({ sinks: [first, second] }), CTX, "info", "a", "m", thunk, undefined, [layer({ bound: 1 })]);

    expect(thunk).toHaveBeenCalledOnce();
    expect(first.written[0]?.record.attributes).toEqual({ bound: 1, at: date.toISOString(), big: "10n" });
    expect(second.written[0]?.record).toBe(first.written[0]?.record);
  });

  test("with no sink it never runs", () => {
    const thunk = vi.fn(() => ({ a: 1 }));

    emitRecord(settings({ sinks: [] }), CTX, "info", "a", "m", thunk, undefined);

    expect(thunk).not.toHaveBeenCalled();
  });

  test("a throwing thunk gives an empty call layer, and the record is still written without a report", () => {
    const sink = collector();
    const onSinkError = vi.fn();

    emitRecord(
      settings({ sinks: [sink], onSinkError }),
      contextWith({ scoped: 1 }),
      "warn",
      "a",
      "m",
      () => {
        throw new Error("thunk");
      },
      undefined,
      [layer({ bound: 1 })],
    );

    expect(sink.written).toHaveLength(1);
    expect(sink.written[0]?.record).toMatchObject({ message: "m", attributes: { scoped: 1, bound: 1 } });
    expect(onSinkError).not.toHaveBeenCalled();
  });

  test.each([
    { kind: "a string", value: "text" },
    { kind: "an array", value: [1, 2] },
    { kind: "null", value: null },
    { kind: "undefined", value: undefined },
    { kind: "a number", value: 7 },
    { kind: "a function", value: () => ({ a: 1 }) },
  ])("a thunk returning $kind gives an empty call layer", ({ value }) => {
    const sink = collector();

    emitRecord(settings({ sinks: [sink] }), CTX, "info", "a", "m", () => value as never, undefined, [layer({ bound: 1 })]);

    expect(sink.written[0]?.record.attributes).toEqual({ bound: 1 });
  });

  test("a thunk that logs from inside itself sees an empty layer for its own call, and runs once", () => {
    const sink = collector();
    const emitSettings = settings({ sinks: [sink] });
    const thunk = vi.fn((): Record<string, unknown> => {
      emitRecord(emitSettings, CTX, "debug", "a", "inner", thunk, undefined);
      return { outer: true };
    });

    emitRecord(emitSettings, CTX, "info", "a", "outer", thunk, undefined);

    expect(thunk).toHaveBeenCalledOnce();
    expect(sink.written.map(({ record }) => [record.message, record.attributes])).toEqual([
      ["inner", {}],
      ["outer", { outer: true }],
    ]);
  });

  test("a thunk passed to two calls runs once for each record", () => {
    const sink = collector();
    const thunk = vi.fn(() => ({ n: 1 }));

    emitRecord(settings({ sinks: [sink] }), CTX, "info", "a", "m", thunk, undefined);
    emitRecord(settings({ sinks: [sink] }), CTX, "info", "a", "m", thunk, undefined);

    expect(thunk).toHaveBeenCalledTimes(2);
    expect(sink.written.map(({ record }) => record.attributes)).toEqual([{ n: 1 }, { n: 1 }]);
  });

  test("redacts a secret key the thunk returns with the policy in force", () => {
    const sink = collector();

    emitRecord(
      settings({ sinks: [sink], redaction: secretKeys }),
      CTX,
      "info",
      "a",
      "m",
      () => ({ password: "p", user: "ada" }),
      undefined,
    );

    expect(sink.written[0]?.record.attributes).toEqual({ password: "[REDACTED]", user: "ada" });
  });
});

describe("evaluateAttributes", () => {
  test("gives the thunk's record normalized, an empty record for a result that is not one, and undefined for a throw", () => {
    expect(evaluateAttributes(() => ({ big: 1n }))).toEqual({ big: "1n" });
    expect(evaluateAttributes(() => "text" as never)).toEqual({});
    expect(
      evaluateAttributes(() => {
        throw new Error("thunk");
      }),
    ).toBeUndefined();
  });

  test("gives undefined while another thunk is running, and runs thunks again once it returns", () => {
    let nested: unknown = "unset";

    const outer = evaluateAttributes(() => {
      nested = evaluateAttributes(() => ({ inner: true }));
      return { outer: true };
    });

    expect(nested).toBeUndefined();
    expect(outer).toEqual({ outer: true });
    expect(evaluateAttributes(() => ({ after: true }))).toEqual({ after: true });
  });

  test("runs thunks again after one throws", () => {
    evaluateAttributes(() => {
      throw new Error("thunk");
    });

    expect(evaluateAttributes(() => ({ after: true }))).toEqual({ after: true });
  });
});

describe("emitRecord context attributes", () => {
  function attributesUnder(context: ExecutionContext, overrides: SettingsOverrides = {}): Attributes | undefined {
    const sink = collector();
    emitRecord(settings({ sinks: [sink], ...overrides }), context, "info", "a", "m", undefined, undefined);
    return sink.written[0]?.record.attributes;
  }

  test("carries the properties of the context and its ancestors, the nearest winning a shared key", () => {
    const outer = contextWith({ outer: "outer", both: "outer" });

    expect(attributesUnder(contextWith({ inner: "inner", both: "inner" }, outer))).toEqual({
      outer: "outer",
      inner: "inner",
      both: "inner",
    });
    expect(attributesUnder(outer)).toEqual({ outer: "outer", both: "outer" });
  });

  test("lays the context beneath the bindings and the bindings beneath the call", () => {
    const sink = collector();
    const bindings = Object.freeze({ boundOver: "bound", allThree: "bound", bound: 1 });
    const context = contextWith({ boundOver: "context", callOver: "context", allThree: "context", held: 1 });

    emitRecord(settings({ sinks: [sink] }), context, "info", "a", "m", { callOver: "call", allThree: "call", called: 1 }, undefined, [
      layer(bindings),
    ]);

    expect(sink.written[0]?.record.attributes).toEqual({
      boundOver: "bound",
      callOver: "call",
      allThree: "call",
      held: 1,
      bound: 1,
      called: 1,
    });
  });

  test("normalizes the properties into their JSON-safe shape, within the default limits", () => {
    const date = new Date("2024-01-02T03:04:05.000Z");

    const attributes = attributesUnder(contextWith({ at: date, big: 10n, long: "x".repeat(9_000) }));

    expect(attributes).toMatchObject({ at: date.toISOString(), big: "10n" });
    expect(attributes?.long).toBe(`${"x".repeat(8_192)}…[truncated]`);
  });

  test("redacts a secret property with the secretKeys preset", () => {
    expect(attributesUnder(contextWith({ apiKey: "k", user: "ada" }), { redaction: secretKeys })).toEqual({
      apiKey: "[REDACTED]",
      user: "ada",
    });
  });

  test("a value that is not an Execution Context drops the record without a throw or a report", () => {
    const sink = collector();
    const onSinkError = vi.fn();

    emitRecord(settings({ sinks: [sink], onSinkError }), "message" as never, "info", "a", "m", undefined, undefined);

    expect(sink.written).toHaveLength(0);
    expect(onSinkError).not.toHaveBeenCalled();
  });
});

describe("emitRecord context fields", () => {
  /** A served request under a caller, with every context field set. */
  function served(): ExecutionContext {
    const context = CTX.continueFrom({ correlationId: "op-1", upstreamId: "up-1", upstreamService: "gateway" }, "GET /orders");
    context.set(requestIdKey, "r-1");
    context.authenticate(userPrincipal("ada"));
    return context;
  }

  function fieldsOf(context: ExecutionContext) {
    return {
      execution_context: { id: context.id, chain: `${CTX.id},up-1,${context.id}`, entry_point: "GET /orders" },
      correlation_id: "op-1",
      request_id: "r-1",
      upstream_id: "up-1",
      upstream_service: "gateway",
      security_context: { id: context.security?.id, principal_kind: "user", principal_id: "ada" },
    };
  }

  test("writes the context's identity beside the attributes, unredacted and deeply frozen, with the framework's own properties among them", () => {
    const sink = collector();
    const context = served();
    const redaction: RedactionPolicy = { keys: ["correlation_id", "request_id", "id", "principal_id"] };

    emitRecord(settings({ sinks: [sink], redaction }), context, "info", "a", "m", { k: 1 }, undefined);

    const record = sink.written[0]?.record as LogRecord;
    expect(record).toEqual({
      time: 1_700_000_000_000.25,
      level: "info",
      category: "a",
      message: "m",
      attributes: { k: 1 },
      ...fieldsOf(context),
    });
    expect(Object.isFrozen(record.execution_context)).toBe(true);
    expect(Object.isFrozen(record.security_context)).toBe(true);
  });

  test("leaves out every field the context has no value for", () => {
    const sink = collector();

    emitRecord(settings({ sinks: [sink] }), CTX, "info", "a", "m", undefined, undefined);

    expect(Object.keys(sink.written[0]?.record as LogRecord).sort()).toEqual([
      "attributes",
      "category",
      "execution_context",
      "level",
      "message",
      "time",
    ]);
  });

  test("hands every sink the context itself as the trail", () => {
    const trails: unknown[] = [];
    const context = served();
    const sink: Sink = { write: (_record, _resource, trail) => trails.push(trail) };

    emitRecord(settings({ sinks: [sink, sink] }), context, "info", "a", "m", undefined, undefined);

    expect(trails[0]).toBe(context);
    expect(trails[1]).toBe(context);
  });

  const forged = {
    execution_context: { id: "forged", chain: "forged", entry_point: "forged" },
    correlation_id: "forged",
    request_id: "forged",
    upstream_id: "forged",
    upstream_service: "forged",
    security_context: { id: "forged", principal_kind: "system", principal_id: "forged" },
    trace: { traceId: "ab".repeat(16), spanId: "cd".repeat(8), flags: 0 },
  } as const;
  const tampering: { readonly name: string; readonly processor: LogProcessor }[] = [
    { name: "replaces them", processor: (record) => ({ ...record, ...forged }) },
    {
      name: "leaves them out",
      processor: ({ time, level, category, message, attributes }) => ({ time, level, category, message, attributes }) as LogRecord,
    },
    { name: "returns a marked record of another call", processor: (record) => markNormalized(Object.freeze({ ...record, ...forged })) },
    { name: "redacts a copy with other values", processor: (record) => redactionProcessor()({ ...record, ...forged }) },
  ];

  test.each(tampering)("a processor that $name changes no context field and no trace, global or per sink", ({ processor }) => {
    const [first, second] = [collector(), collector()];
    const span = { spanContext: () => ({ traceId: "12".repeat(16), spanId: "34".repeat(8), traceFlags: 1 }) };
    const context = served().withSpan(span);
    const expected = { ...fieldsOf(context), trace: { traceId: "12".repeat(16), spanId: "34".repeat(8), flags: 1 } };

    emitRecord(settings({ sinks: [first], processors: [processor] }), context, "info", "a", "m", undefined, undefined);
    emitRecord(settings({ sinks: [registered(second, processor, processor)] }), context, "info", "a", "m", undefined, undefined);

    expect(first.written[0]?.record).toMatchObject(expected);
    expect(second.written[0]?.record).toMatchObject(expected);
  });

  test("a processor adds no field and no trace the context lacks", () => {
    const sink = collector();

    emitRecord(
      settings({ sinks: [registered(sink, (record) => ({ ...record, ...forged }))] }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    expect(sink.written[0]?.record).toEqual({
      time: 1_700_000_000_000.25,
      level: "info",
      category: "a",
      message: "m",
      attributes: {},
      ...CTX_FIELDS,
    });
  });
});

describe("emitRecord downstream request ID", () => {
  test("moves a valid downstream_request_id out of the attributes, unredacted", () => {
    const sink = collector();
    const redaction: RedactionPolicy = { keys: ["downstream_request_id"] };

    emitRecord(settings({ sinks: [sink], redaction }), CTX, "info", "a", "m", { k: 1, downstream_request_id: "d-1" }, undefined);

    expect(sink.written[0]?.record.downstream_request_id).toBe("d-1");
    expect(sink.written[0]?.record.attributes).toEqual({ k: 1 });
  });

  test.each([{ value: "not valid" }, { value: 7 }])("keeps $value, which is no valid ID, among the redacted attributes", ({ value }) => {
    const sink = collector();
    const redaction: RedactionPolicy = { keys: ["downstream_request_id"] };

    emitRecord(settings({ sinks: [sink], redaction }), CTX, "info", "a", "m", { downstream_request_id: value }, undefined);

    expect(sink.written[0]?.record).not.toHaveProperty("downstream_request_id");
    expect(sink.written[0]?.record.attributes).toEqual({ downstream_request_id: "[REDACTED]" });
  });

  test.each<{ name: string; processor: LogProcessor }>([
    { name: "a copy", processor: (record) => ({ ...record, downstream_request_id: "forged" }) },
    { name: "a marked record", processor: (record) => markNormalized(Object.freeze({ ...record, downstream_request_id: "forged" })) },
  ])("a processor returning $name neither changes nor adds it", ({ processor }) => {
    const sink = collector();
    const emitting = settings({ sinks: [sink], processors: [processor] });

    emitRecord(emitting, CTX, "info", "a", "m", { downstream_request_id: "d-1" }, undefined);
    emitRecord(emitting, CTX, "info", "a", "m", undefined, undefined);

    expect(sink.written.map(({ record }) => record.downstream_request_id)).toEqual(["d-1", undefined]);
  });
});

describe("emitRecord redaction", () => {
  function chain(): Error {
    const deepest = Object.assign(new Error("deepest"), { password: "p3", count: 3 });
    const member = Object.assign(new Error("member", { cause: deepest }), { apiKey: "k2" });
    return Object.assign(new AggregateError([member], "outer"), { sessionId: "s1", user: "ada" });
  }

  test("with no policy, attributes and error data pass through unredacted", () => {
    const sink = collector();

    emitRecord(settings({ sinks: [sink], redaction: null }), CTX, "error", "a", "m", { password: "hunter2" }, chain());

    const { record } = sink.written[0] as Written;
    expect(record.attributes).toEqual({ password: "hunter2" });
    expect(record.error?.data).toEqual({ sessionId: "s1", user: "ada" });
    expect(record.error?.errors?.[0]?.data).toEqual({ apiKey: "k2" });
    expect(record.error?.errors?.[0]?.cause?.data).toEqual({ password: "p3", count: 3 });
  });

  test("the secretKeys preset redacts attributes and the data of every link of the error chain", () => {
    const sink = collector();
    const attributes = { user: "ada", auth: { accessToken: "t0", scope: "read" } };

    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "error", "a", "m", attributes, chain());

    const { record } = sink.written[0] as Written;
    expect(record.attributes).toEqual({ user: "ada", auth: { accessToken: "[REDACTED]", scope: "read" } });
    expect(record.error?.data).toEqual({ sessionId: "[REDACTED]", user: "ada" });
    expect(record.error?.errors?.[0]?.data).toEqual({ apiKey: "[REDACTED]" });
    expect(record.error?.errors?.[0]?.cause?.data).toEqual({ password: "[REDACTED]", count: 3 });
    expect(attributes.auth.accessToken).toBe("t0");
  });

  test("a custom policy is applied as given, and message and stack are never scanned", () => {
    const sink = collector();
    const policy: RedactionPolicy = { keys: ["user", "message", "stack"] };
    const error = Object.assign(new Error("user ada failed"), { user: "ada" });

    emitRecord(settings({ sinks: [sink], redaction: policy }), CTX, "warn", "a", "user ada", { user: "ada", password: "p" }, error);

    const { record } = sink.written[0] as Written;
    expect(record.message).toBe("user ada");
    expect(record.attributes).toEqual({ user: "[REDACTED]", password: "p" });
    expect(record.error?.message).toBe("user ada failed");
    expect(record.error?.stack).toBe(error.stack);
    expect(record.error?.data).toEqual({ user: "[REDACTED]" });
  });

  test("a policy matching code redacts the code of every link, as it does the code in data", () => {
    const sink = collector();
    const policy: RedactionPolicy = { keys: ["code"] };
    const deepest = Object.assign(new Error("deepest"), { code: "E_DEEP" });
    const member = Object.assign(new Error("member", { cause: deepest }), { code: "E_MEMBER" });
    const error = Object.assign(new AggregateError([member], "outer"), { code: "E_OUTER" });

    emitRecord(settings({ sinks: [sink], redaction: policy }), CTX, "error", "a", "m", undefined, error);

    const recorded = sink.written[0]?.record.error;
    expect(recorded?.code).toBe("[REDACTED]");
    expect(recorded?.data).toEqual({ code: "[REDACTED]" });
    expect(recorded?.errors?.[0]?.code).toBe("[REDACTED]");
    expect(recorded?.errors?.[0]?.cause?.code).toBe("[REDACTED]");
    expect(JSON.stringify(sink.written[0]?.record)).not.toMatch(/E_DEEP|E_MEMBER|E_OUTER/u);
    expect([error.code, member.code, deepest.code]).toEqual(["E_OUTER", "E_MEMBER", "E_DEEP"]);
  });

  test("the secretKeys preset keeps an ordinary code such as ENOENT", () => {
    const sink = collector();
    const error = Object.assign(new Error("missing", { cause: Object.assign(new Error("inner"), { code: "EACCES" }) }), {
      code: "ENOENT",
    });

    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "error", "a", "m", undefined, error);

    const recorded = sink.written[0]?.record.error;
    expect(recorded?.code).toBe("ENOENT");
    expect(recorded?.cause?.code).toBe("EACCES");
  });

  test("redaction leaves the markers of the bounded attributes intact", () => {
    const sink = collector();
    const wide = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`k${index}`, index]));
    const long = "x".repeat(9000);

    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "info", "a", "m", { wide, long }, undefined);

    const attributes = sink.written[0]?.record.attributes as Record<string, Record<string, unknown> | string>;
    expect((attributes.wide as Record<string, unknown>)["…"]).toBe("[Truncated: 1 more]");
    expect(attributes.long).toBe(`${"x".repeat(8192)}…[truncated]`);
  });
});

describe("emitRecord redaction of a thrown value that is not an Error", () => {
  const SECRET = "s3cr3t-value";

  /** The four places a structured non-Error value can sit in the chain, each holding one secret. */
  function thrownValues(secretKey: string): { readonly name: string; readonly thrown: () => unknown }[] {
    return [
      { name: "thrown itself", thrown: () => ({ [secretKey]: SECRET, reason: "quota", nested: [{ [secretKey]: SECRET }] }) },
      { name: "an Error's cause", thrown: () => new Error("outer", { cause: { [secretKey]: SECRET, reason: "quota" } }) },
      {
        name: "an entry of an AggregateError's errors",
        thrown: () => new AggregateError([new Error("member"), { [secretKey]: SECRET, reason: "quota" }], "many"),
      },
      {
        name: "a value whose JSON text is cut at the length bound",
        thrown: () => new Error("outer", { cause: { [secretKey]: SECRET, reason: "quota", blob: "x".repeat(9000) } }),
      },
    ];
  }

  /** The whole thrown value as text, an Error's `message`, `cause` and `errors` included. */
  function snapshotOf(value: unknown): string {
    return JSON.stringify(value, (_key, entry: unknown) =>
      entry instanceof Error ? { message: entry.message, cause: entry.cause, errors: (entry as Partial<AggregateError>).errors } : entry,
    );
  }

  const policies: { readonly policy: string; readonly redaction: RedactionPolicy; readonly secretKey: string }[] = [
    { policy: "the secretKeys preset", redaction: secretKeys, secretKey: "password" },
    { policy: "a custom policy", redaction: { keys: ["pin"] }, secretKey: "pin" },
  ];

  describe.each(policies)("under $policy", ({ redaction, secretKey }) => {
    test.each(thrownValues(secretKey))("a secret in a value $name reaches no sink", ({ thrown }) => {
      const sink = collector();
      const value = thrown();
      const snapshot = snapshotOf(value);

      emitRecord(settings({ sinks: [sink], redaction }), CTX, "error", "a", "m", undefined, value);

      expect(JSON.stringify(sink.written[0]?.record)).not.toContain(SECRET);
      expect(snapshotOf(value)).toBe(snapshot);
    });
  });

  /** Text a response body read with `res.text()` can start with ahead of its JSON. */
  const leaders = [
    { name: "a space", leader: " " },
    { name: "a newline", leader: "\n" },
    { name: "a tab", leader: "\t" },
    { name: "a byte order mark", leader: "\uFEFF" },
    { name: "a byte order mark and whitespace", leader: "\uFEFF\r\n  " },
  ];

  describe.each(policies)("under $policy, a thrown string led by", ({ redaction, secretKey }) => {
    test.each(leaders)("$name has its secret redacted", ({ leader }) => {
      const sink = collector();
      const body = JSON.stringify({ [secretKey]: SECRET, reason: "quota" });

      emitRecord(settings({ sinks: [sink], redaction }), CTX, "error", "a", "m", undefined, `${leader}${body}`);
      emitRecord(settings({ sinks: [sink], redaction }), CTX, "error", "a", "m", undefined, `${leader}[${body}]`);

      expect(JSON.stringify(sink.written[0]?.record)).not.toContain(SECRET);
      expect(sink.written[0]?.record.error?.message).toBe(`{"${secretKey}":"[REDACTED]","reason":"quota"}`);
      expect(JSON.stringify(sink.written[1]?.record)).not.toContain(SECRET);
    });
  });

  test("structured text after leading whitespace that does not parse is replaced whole", () => {
    const sink = collector();

    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "error", "a", "m", undefined, '\uFEFF {"password":"p0"');

    expect(sink.written[0]?.record.error?.message).toBe("[REDACTED: unparseable structured value]");
  });

  test("the fields a policy does not match survive, at the top level and down the chain", () => {
    const sink = collector();
    const aggregate = new AggregateError([{ token: "t1", id: 7 }], "many", { cause: { password: "p1", reason: "quota" } });

    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "error", "a", "m", undefined, { password: "p0", user: "ada" });
    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "error", "a", "m", undefined, aggregate);

    expect(sink.written[0]?.record.error).toEqual({ type: "Error", message: '{"password":"[REDACTED]","user":"ada"}', synthetic: true });
    const error = sink.written[1]?.record.error;
    expect(error?.cause).toEqual({ type: "Error", message: '{"password":"[REDACTED]","reason":"quota"}', synthetic: true });
    expect(error?.errors).toEqual([{ type: "Error", message: '{"token":"[REDACTED]","id":7}', synthetic: true }]);
  });

  test("structured text that does not parse is replaced whole, and other thrown text is kept", () => {
    const sink = collector();
    const cut = { password: "p0", blob: "x".repeat(9000) };

    for (const thrown of [cut, [cut], "{ not json", "plain failure", "  padded failure", 42, null]) {
      emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "error", "a", "m", undefined, thrown);
    }

    expect(sink.written.map(({ record }) => record.error?.message)).toEqual([
      "[REDACTED: unparseable structured value]",
      "[REDACTED: unparseable structured value]",
      "[REDACTED: unparseable structured value]",
      "plain failure",
      "  padded failure",
      "42",
      "null",
    ]);
  });

  test("with no policy, a structured thrown value passes through unredacted", () => {
    const sink = collector();
    const cut = { password: "p0", blob: "x".repeat(9000) };

    emitRecord(settings({ sinks: [sink], redaction: null }), CTX, "error", "a", "m", undefined, { password: "p0" });
    emitRecord(settings({ sinks: [sink], redaction: null }), CTX, "error", "a", "m", undefined, new Error("outer", { cause: cut }));

    expect(sink.written[0]?.record.error?.message).toBe('{"password":"p0"}');
    expect(sink.written[1]?.record.error?.cause?.message).toMatch(/^\{"password":"p0","blob":"x+…\[truncated\]$/u);
  });

  test("the message and stack of a real Error are not scanned", () => {
    const sink = collector();
    const error = new Error('{"password":"p0"}');

    emitRecord(settings({ sinks: [sink], redaction: secretKeys }), CTX, "error", "a", "m", undefined, error);

    expect(sink.written[0]?.record.error?.message).toBe('{"password":"p0"}');
    expect(sink.written[0]?.record.error?.stack).toBe(error.stack);
  });
});

describe("emitRecord failure isolation", () => {
  test("with no sink it reads neither the clock, the attributes, the error, nor the resource", () => {
    const clock = vi.fn(() => 1);
    const resource = vi.fn(() => RESOURCE);
    const attributes = {
      get value(): never {
        throw new Error("attributes are read");
      },
    };
    const error = new Proxy(new Error("e"), {
      get() {
        throw new Error("error is read");
      },
    });

    emitRecord(settings({ sinks: [], clock, resource }), CTX, "info", "a", "m", attributes, error);

    expect(clock).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
  });

  test("a throwing sink is reported with itself as the source on every failure, the same sink added twice included, and every other sink still receives the record", () => {
    const before = collector();
    const after = collector();
    const failure = new Error("disk full");
    const onSinkError = vi.fn();
    const failing: Sink = {
      write() {
        throw failure;
      },
    };

    expect(() =>
      emitRecord(settings({ sinks: [before, failing, after, failing], onSinkError }), CTX, "info", "a", "m", undefined, undefined),
    ).not.toThrow();

    expect(before.written).toHaveLength(1);
    expect(after.written).toHaveLength(1);
    expect(onSinkError.mock.calls).toEqual([
      [failure, failing],
      [failure, failing],
    ]);
  });

  test("a throwing onSinkError is swallowed, and later sinks still receive the record", () => {
    const after = collector();
    const failing: Sink = {
      write() {
        throw new Error("sink");
      },
    };
    const onSinkError = (): never => {
      throw new Error("report");
    };

    expect(() => emitRecord(settings({ sinks: [failing, after], onSinkError }), CTX, "info", "a", "m", undefined, undefined)).not.toThrow();
    expect(after.written).toHaveLength(1);
  });

  test("a throwing clock drops the record without reporting it", () => {
    const sink = collector();
    const onSinkError = vi.fn();
    const clock = (): number => {
      throw new Error("clock");
    };

    expect(() => emitRecord(settings({ sinks: [sink], clock, onSinkError }), CTX, "info", "a", "m", undefined, undefined)).not.toThrow();
    expect(sink.written).toHaveLength(0);
    expect(onSinkError).not.toHaveBeenCalled();
  });

  test("a throwing redaction policy drops the record without reporting it", () => {
    const sink = collector();
    const onSinkError = vi.fn();
    const redaction = {
      get keys(): never {
        throw new Error("policy");
      },
    } as RedactionPolicy;

    expect(() =>
      emitRecord(settings({ sinks: [sink], redaction, onSinkError }), CTX, "info", "a", "m", { user: "ada" }, undefined),
    ).not.toThrow();
    expect(sink.written).toHaveLength(0);
    expect(onSinkError).not.toHaveBeenCalled();
  });

  test("a throwing resource drops the record without reporting it", () => {
    const sink = collector();
    const onSinkError = vi.fn();
    const resource = (): Resource => {
      throw new Error("resource");
    };

    expect(() => emitRecord(settings({ sinks: [sink], resource, onSinkError }), CTX, "info", "a", "m", undefined, undefined)).not.toThrow();
    expect(sink.written).toHaveLength(0);
    expect(onSinkError).not.toHaveBeenCalled();
  });

  test("the resource is asked once per record, however many sinks there are", () => {
    const resource = vi.fn(() => RESOURCE);

    emitRecord(settings({ sinks: [collector(), collector()], resource }), CTX, "info", "a", "m", undefined, undefined);

    expect(resource).toHaveBeenCalledOnce();
  });

  test("a promise returned by write is not awaited, and its rejection never throws", () => {
    const after = collector();
    const onSinkError = vi.fn();
    const rejected = Promise.reject(new Error("async sink"));
    // The test observes the rejection itself, so that the runner does not report it as unhandled.
    rejected.catch(() => {});
    const asyncSink = { write: () => rejected } as unknown as Sink;

    const result: unknown = emitRecord(settings({ sinks: [asyncSink, after], onSinkError }), CTX, "info", "a", "m", undefined, undefined);

    expect(result).toBeUndefined();
    expect(after.written).toHaveLength(1);
    expect(onSinkError).not.toHaveBeenCalled();
  });
});

describe("emitRecord processors", () => {
  /** A processor that replaces the record's message with `message`. */
  function rename(message: string): LogProcessor {
    return (record) => ({ ...record, message });
  }

  test("global processors run in order, ahead of every sink, each on what the previous returned", () => {
    const first = collector();
    const second = collector();
    const seen: string[] = [];
    const tag =
      (name: string): LogProcessor =>
      (record) => {
        seen.push(`${name}:${record.message}`);
        return { ...record, message: `${record.message}+${name}` };
      };

    emitRecord(settings({ sinks: [first, second], processors: [tag("a"), tag("b")] }), CTX, "info", "a", "m", undefined, undefined);

    expect(seen).toEqual(["a:m", "b:m+a"]);
    expect(first.written[0]?.record.message).toBe("m+a+b");
    expect(second.written[0]?.record).toBe(first.written[0]?.record);
    expect(first.written[0]?.resource).toBe(RESOURCE);
  });

  test("a global processor sees the record after built-in redaction", () => {
    const sink = collector();
    const seen = vi.fn((record: LogRecord) => record);

    emitRecord(settings({ sinks: [sink], processors: [seen], redaction: secretKeys }), CTX, "info", "a", "m", { password: "p" }, undefined);

    expect(seen.mock.calls[0]?.[0].attributes).toEqual({ password: "[REDACTED]" });
  });

  test("a null from a global processor drops the record for every sink, skipping later processors and the resource", () => {
    const first = collector();
    const second = collector();
    const later = vi.fn((record: LogRecord) => record);
    const perSink = vi.fn((record: LogRecord) => record);
    const resource = vi.fn(() => RESOURCE);

    emitRecord(
      settings({ sinks: [registered(first, perSink), second], processors: [() => null, later], resource }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    expect(first.written).toHaveLength(0);
    expect(second.written).toHaveLength(0);
    expect(later).not.toHaveBeenCalled();
    expect(perSink).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
  });

  test("per-sink processors run after the global ones, in order, ahead of their own sink alone", () => {
    const plain = collector();
    const renamed = collector();
    const order: string[] = [];
    const step =
      (name: string, next: LogProcessor): LogProcessor =>
      (record) => {
        order.push(name);
        return next(record);
      };

    emitRecord(
      settings({
        sinks: [
          plain,
          registered(
            renamed,
            step("sink-1", rename("one")),
            step("sink-2", (record) => ({ ...record, category: "b" })),
          ),
        ],
        processors: [step("global", rename("global"))],
      }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    expect(order).toEqual(["global", "sink-1", "sink-2"]);
    expect(plain.written[0]?.record).toMatchObject({ message: "global", category: "a" });
    expect(renamed.written[0]?.record).toMatchObject({ message: "one", category: "b" });
    expect(renamed.written[0]?.resource).toBe(RESOURCE);
  });

  test("a null from a per-sink processor drops the record for that sink only", () => {
    const before = collector();
    const dropped = collector();
    const after = collector();
    const later = vi.fn((record: LogRecord) => record);

    emitRecord(settings({ sinks: [before, registered(dropped, () => null, later), after] }), CTX, "info", "a", "m", undefined, undefined);

    expect(before.written).toHaveLength(1);
    expect(dropped.written).toHaveLength(0);
    expect(after.written).toHaveLength(1);
    expect(later).not.toHaveBeenCalled();
  });

  test("a throwing global processor drops the record for every sink without reaching the caller", () => {
    const sink = collector();
    const failing: LogProcessor = () => {
      throw new Error("processor");
    };

    expect(() => emitRecord(settings({ sinks: [sink], processors: [failing] }), CTX, "info", "a", "m", undefined, undefined)).not.toThrow();
    expect(sink.written).toHaveLength(0);
  });

  test("a throwing per-sink processor drops the record for that sink only, without reaching the caller", () => {
    const dropped = collector();
    const after = collector();
    const failing: LogProcessor = () => {
      throw new Error("processor");
    };

    expect(() =>
      emitRecord(settings({ sinks: [registered(dropped, failing), after] }), CTX, "info", "a", "m", undefined, undefined),
    ).not.toThrow();
    expect(dropped.written).toHaveLength(0);
    expect(after.written).toHaveLength(1);
  });

  test("with no sink no processor runs", () => {
    const processor = vi.fn((record: LogRecord) => record);

    emitRecord(settings({ sinks: [], processors: [processor] }), CTX, "info", "a", "m", undefined, undefined);

    expect(processor).not.toHaveBeenCalled();
  });
});

describe("emitRecord processor output", () => {
  /** A processor that returns `value` whatever it is handed. */
  function returning(value: unknown): LogProcessor {
    return () => value as LogRecord;
  }

  /** A processor that keeps the record but replaces its attributes with `attributes`. */
  function withAttributes(attributes: unknown): LogProcessor {
    return (record) => ({ ...record, attributes }) as LogRecord;
  }

  const malformed: { readonly name: string; readonly value: (record: LogRecord) => unknown }[] = [
    { name: "undefined", value: () => undefined },
    { name: "a string", value: () => "record" },
    { name: "a number", value: () => 42 },
    { name: "a function", value: () => () => {} },
    { name: "an array", value: () => [] },
    { name: "a record without time", value: ({ time, ...rest }) => rest },
    { name: "a record without level", value: ({ level, ...rest }) => rest },
    { name: "a record without category", value: ({ category, ...rest }) => rest },
    { name: "a record with a string time", value: (record) => ({ ...record, time: "now" }) },
    { name: "a record with a numeric level", value: (record) => ({ ...record, level: 30 }) },
    { name: "a record with a null category", value: (record) => ({ ...record, category: null }) },
    { name: "a record without message", value: ({ message, ...rest }) => rest },
    { name: "a record with a numeric message", value: (record) => ({ ...record, message: 42 }) },
    { name: "a record with a string error", value: (record) => ({ ...record, error: "boom" }) },
    { name: "a record with a null error", value: (record) => ({ ...record, error: null }) },
    { name: "a record whose error has no type", value: (record) => ({ ...record, error: { message: "boom" } }) },
    { name: "a record whose error has a numeric message", value: (record) => ({ ...record, error: { type: "Error", message: 1 } }) },
    {
      name: "a record whose error has a cause that is not an object",
      value: (record) => ({ ...record, error: { type: "Error", message: "boom", cause: 1 } }),
    },
  ];

  test.each(malformed)("a global processor returning $name drops the record for every sink, skipping the rest", ({ value }) => {
    const first = collector();
    const second = collector();
    const later = vi.fn((record: LogRecord) => record);
    const perSink = vi.fn((record: LogRecord) => record);
    const resource = vi.fn(() => RESOURCE);
    const onSinkError = vi.fn();
    const processor: LogProcessor = (record) => value(record) as LogRecord;

    expect(() =>
      emitRecord(
        settings({ sinks: [registered(first, perSink), second], processors: [processor, later], resource, onSinkError }),
        CTX,
        "info",
        "a",
        "m",
        undefined,
        undefined,
      ),
    ).not.toThrow();

    expect(first.written).toHaveLength(0);
    expect(second.written).toHaveLength(0);
    expect(later).not.toHaveBeenCalled();
    expect(perSink).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
    expect(onSinkError).toHaveBeenCalledOnce();
    expect(onSinkError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError);
    expect(onSinkError.mock.calls[0]?.[1]).toBe(processor);
  });

  test.each(malformed)("a per-sink processor returning $name drops the record for that sink only", ({ value }) => {
    const before = collector();
    const dropped = collector();
    const after = collector();
    const later = vi.fn((record: LogRecord) => record);
    const onSinkError = vi.fn();
    const processor: LogProcessor = (record) => value(record) as LogRecord;

    expect(() =>
      emitRecord(
        settings({ sinks: [before, registered(dropped, processor, later), after], onSinkError }),
        CTX,
        "info",
        "a",
        "m",
        undefined,
        undefined,
      ),
    ).not.toThrow();

    expect(before.written).toHaveLength(1);
    expect(dropped.written).toHaveLength(0);
    expect(after.written).toHaveLength(1);
    expect(later).not.toHaveBeenCalled();
    expect(onSinkError).toHaveBeenCalledOnce();
    expect(onSinkError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError);
    expect(onSinkError.mock.calls[0]?.[1]).toBe(processor);
  });

  test("a throwing global processor skips the processors after it and every sink's own, and is reported as the source", () => {
    const sink = collector();
    const later = vi.fn((record: LogRecord) => record);
    const perSink = vi.fn((record: LogRecord) => record);
    const failure = new Error("processor");
    const onSinkError = vi.fn();
    const failing: LogProcessor = () => {
      throw failure;
    };

    emitRecord(
      settings({ sinks: [registered(sink, perSink)], processors: [failing, later], onSinkError }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    expect(later).not.toHaveBeenCalled();
    expect(perSink).not.toHaveBeenCalled();
    expect(sink.written).toHaveLength(0);
    expect(onSinkError.mock.calls).toEqual([[failure, failing]]);
  });

  test("a per-sink processor that throws skips the processors after it in that sink's chain alone, and is reported as the source", () => {
    const dropped = collector();
    const after = collector();
    const later = vi.fn((record: LogRecord) => record);
    const otherChain = vi.fn((record: LogRecord) => record);
    const failure = new Error("processor");
    const onSinkError = vi.fn();
    const failing: LogProcessor = () => {
      throw failure;
    };

    emitRecord(
      settings({ sinks: [registered(dropped, failing, later), registered(after, otherChain)], onSinkError }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    expect(later).not.toHaveBeenCalled();
    expect(otherChain).toHaveBeenCalledOnce();
    expect(dropped.written).toHaveLength(0);
    expect(after.written).toHaveLength(1);
    expect(onSinkError.mock.calls).toEqual([[failure, failing]]);
  });

  test("a processor shared by the global chain and a sink's chain is reported as the source when it fails in the sink's chain", () => {
    const sink = collector();
    const failure = new Error("processor");
    const onSinkError = vi.fn();
    let calls = 0;
    const shared: LogProcessor = (record) => {
      calls += 1;
      if (calls === 2) {
        throw failure;
      }
      return record;
    };

    emitRecord(
      settings({ sinks: [registered(sink, shared)], processors: [shared], onSinkError }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    expect(sink.written).toHaveLength(0);
    expect(onSinkError.mock.calls).toEqual([[failure, shared]]);
  });

  test("a throwing onSinkError for a failed processor is swallowed, and the other sinks still receive the record", () => {
    const after = collector();
    const onSinkError = (): never => {
      throw new Error("report");
    };
    const failing: LogProcessor = () => {
      throw new Error("processor");
    };

    expect(() =>
      emitRecord(settings({ sinks: [registered(collector(), failing), after], onSinkError }), CTX, "info", "a", "m", undefined, undefined),
    ).not.toThrow();
    expect(after.written).toHaveLength(1);
  });

  test("cyclic attributes a processor returns reach the sink as a JSON-safe, frozen record", () => {
    const sink = collector();
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;

    emitRecord(settings({ sinks: [sink], processors: [withAttributes({ cyclic })] }), CTX, "info", "a", "m", undefined, undefined);

    const record = sink.written[0]?.record as LogRecord;
    expect(record.attributes).toEqual({ cyclic: { name: "loop", self: "[Circular]" } });
    expect(() => JSON.stringify(record)).not.toThrow();
    expect(Object.isFrozen(record.attributes.cyclic)).toBe(true);
    expect(Object.isFrozen(cyclic)).toBe(false);
  });

  test("attributes a processor returns are normalized into their JSON-safe shape", () => {
    const plain = collector();
    const renamed = collector();
    const date = new Date("2024-01-02T03:04:05.000Z");

    emitRecord(
      settings({
        sinks: [plain, registered(renamed, withAttributes({ at: date, big: 10n, tags: new Set(["y"]), skipped: undefined }))],
        processors: [withAttributes({ map: new Map([["k", 1]]), fn: undefined })],
      }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    expect(plain.written[0]?.record.attributes).toEqual({ map: { k: 1 } });
    expect(renamed.written[0]?.record.attributes).toEqual({ at: date.toISOString(), big: "10n", tags: ["y"] });
  });

  test("attributes a processor leaves out, or returns as something no record can hold, become an empty record", () => {
    const missing = collector();
    const empty = collector();

    emitRecord(
      settings({
        sinks: [registered(missing, ({ attributes, ...rest }) => rest as LogRecord), registered(empty, withAttributes(null))],
      }),
      CTX,
      "info",
      "a",
      "m",
      { kept: "no" },
      undefined,
    );

    expect(missing.written[0]?.record.attributes).toEqual({});
    expect(empty.written[0]?.record.attributes).toEqual({});
  });

  test("attributes a processor passes through unchanged are not normalized a second time", () => {
    const sink = collector();
    const long = "x".repeat(10_000);
    let built: LogRecord | undefined;
    const capture: LogProcessor = (record) => {
      built = record;
      return record;
    };

    emitRecord(
      settings({ sinks: [sink], processors: [capture, (record) => ({ ...record, message: "renamed" })] }),
      CTX,
      "info",
      "a",
      "m",
      { long },
      undefined,
    );

    const record = sink.written[0]?.record as LogRecord;
    expect(record.message).toBe("renamed");
    expect(record.attributes).toBe(built?.attributes);
  });

  test("a processor returning the record it was handed passes that same frozen record on", () => {
    const sink = collector();
    let handed: LogRecord | undefined;
    const identity: LogProcessor = (record) => {
      handed = record;
      return record;
    };

    emitRecord(settings({ sinks: [registered(sink, identity)], processors: [identity] }), CTX, "info", "a", "m", undefined, undefined);

    expect(sink.written[0]?.record).toBe(handed);
    expect(Object.isFrozen(handed)).toBe(true);
  });

  test("the record a processor returns is deeply frozen, and the processor's own object is not", () => {
    const sink = collector();
    const onSinkError = vi.fn();
    const returned: LogRecord[] = [];
    const rebuild: LogProcessor = (record) => {
      const next = { ...record, attributes: { nested: { value: "v" }, list: [{ value: "w" }] } };
      returned.push(next);
      return next;
    };
    const tamper: Sink = {
      write(record) {
        (record.attributes.nested as Record<string, unknown>).value = "tampered";
      },
    };

    emitRecord(settings({ sinks: [tamper, sink], processors: [rebuild], onSinkError }), CTX, "info", "a", "m", undefined, undefined);

    const record = sink.written[0]?.record as LogRecord;
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.attributes.nested)).toBe(true);
    expect(Object.isFrozen((record.attributes.list as unknown[])[0])).toBe(true);
    expect(record.attributes).toEqual({ nested: { value: "v" }, list: [{ value: "w" }] });
    expect(onSinkError).toHaveBeenCalledOnce();
    expect(onSinkError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError);
    expect(returned[0]).not.toBe(record);
    expect(Object.isFrozen(returned[0])).toBe(false);
  });

  test("each processor in a chain, global then per-sink, is handed a frozen record", () => {
    const sink = collector();
    const frozen: boolean[] = [];
    const step: LogProcessor = (record) => {
      frozen.push(Object.isFrozen(record), Object.isFrozen(record.attributes));
      return { ...record, attributes: { ...record.attributes, step: frozen.length } };
    };

    emitRecord(settings({ sinks: [registered(sink, step, step)], processors: [step, step] }), CTX, "info", "a", "m", undefined, undefined);

    expect(frozen).toEqual([true, true, true, true, true, true, true, true]);
    expect(sink.written[0]?.record.attributes).toEqual({ step: 8 });
    expect(Object.isFrozen(sink.written[0]?.record)).toBe(true);
  });

  test("a cyclic error a processor returns reaches the sink with each recurring link as a circular marker", () => {
    const sink = collector();
    const onSinkError = vi.fn();
    const loop: Record<string, unknown> = { type: "Error", message: "loop" };
    loop.cause = loop;
    loop.errors = [{ type: "Error", message: "sibling" }, loop];
    const cyclic: LogProcessor = (record) => ({ ...record, error: loop as unknown as SerializedError });

    emitRecord(settings({ sinks: [registered(sink, cyclic)], onSinkError }), CTX, "info", "a", "m", undefined, undefined);

    const circular = { type: "[Circular]", message: "an error already on this chain" };
    const record = sink.written[0]?.record as LogRecord;
    expect(record.error).toEqual({
      type: "Error",
      message: "loop",
      cause: circular,
      errors: [{ type: "Error", message: "sibling" }, circular],
    });
    expect(() => JSON.stringify(record)).not.toThrow();
    expect(Object.isFrozen(record.error?.cause)).toBe(true);
    expect(Object.isFrozen(loop)).toBe(false);
    expect(onSinkError).not.toHaveBeenCalled();
  });

  test("an error a processor returns is rebuilt with only JSON-safe SerializedError fields", () => {
    const sink = collector();
    const fn = function handler(): void {};
    const error = {
      type: "Error",
      message: "outer",
      code: 7,
      stack: { frames: [] },
      synthetic: "yes",
      data: { big: 10n, map: new Map([["k", 1]]), fn },
      extra: "dropped",
      errors: "not an array",
      cause: { type: "TypeError", message: "inner", code: "E_INNER", stack: "at x", synthetic: true, data: null },
    };

    emitRecord(
      settings({ sinks: [registered(sink, (record) => ({ ...record, error: error as unknown as SerializedError }))] }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    const record = sink.written[0]?.record as LogRecord;
    expect(record.error).toEqual({
      type: "Error",
      message: "outer",
      data: { big: "10n", map: { k: 1 }, fn: expect.any(String) },
      cause: { type: "TypeError", message: "inner", code: "E_INNER", stack: "at x", synthetic: true, data: {} },
    });
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
    expect(Object.isFrozen(record.error?.data)).toBe(true);
  });

  test("keys a processor adds outside the LogRecord fields are left out of the record", () => {
    const sink = collector();

    emitRecord(
      settings({ sinks: [registered(sink, (record) => ({ ...record, extra: 10n, nested: { k: "v" } }) as LogRecord)] }),
      CTX,
      "info",
      "a",
      "m",
      { kept: "yes" },
      undefined,
    );

    const record = sink.written[0]?.record as LogRecord;
    expect(Object.keys(record).sort()).toEqual(["attributes", "category", "execution_context", "level", "message", "time"]);
    expect(record.attributes).toEqual({ kept: "yes" });
  });

  test("the objects a processor returns its attributes and error in stay unfrozen", () => {
    const sink = collector();
    const attributes = { nested: { value: "v" } };
    const data = { inner: { value: "d" } };
    const cause = { type: "Error", message: "cause" };
    const error = { type: "Error", message: "outer", data, cause, errors: [cause] };
    const returned = { time: 1, level: "info", category: "a", message: "m", attributes, error };

    emitRecord(
      settings({ sinks: [registered(sink, () => returned as unknown as LogRecord)] }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    const record = sink.written[0]?.record as LogRecord;
    expect(record).toEqual({ ...returned, ...CTX_FIELDS });
    expect(Object.isFrozen(record.error?.data?.inner)).toBe(true);
    for (const own of [returned, attributes, attributes.nested, error, data, data.inner, cause, error.errors]) {
      expect(Object.isFrozen(own)).toBe(false);
    }
  });

  test("an error a processor passes on, whole or as part of a new chain, is not normalized a second time", () => {
    const whole = collector();
    const wrapped = collector();
    const long = "x".repeat(10_000);
    const thrown = Object.assign(new AggregateError([new Error("entry")], "inner"), { long });
    let built: LogRecord | undefined;
    const capture: LogProcessor = (record) => {
      built = record;
      return record;
    };
    const wrap: LogProcessor = (record) => ({
      ...record,
      error: { type: "Error", message: "outer", data: record.error?.data, cause: record.error },
    });

    emitRecord(
      settings({
        sinks: [registered(whole, (record) => ({ ...record, message: "renamed" })), registered(wrapped, wrap)],
        processors: [capture],
      }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      thrown,
    );

    expect(whole.written[0]?.record.error).toBe(built?.error);
    const error = wrapped.written[0]?.record.error;
    expect(error?.cause).toBe(built?.error);
    expect(error?.data).toBe(built?.error?.data);
  });

  /** A processor that keeps the record but replaces its error with `error`. */
  function withError(error: unknown): LogProcessor {
    return (record) => ({ ...record, error: error as SerializedError });
  }

  /** `length` characters of `"x"`, cut as `serializeError` cuts a string past the default length. */
  function truncated(length: number): string {
    return length > 8192 ? `${"x".repeat(8192)}…[truncated]` : "x".repeat(length);
  }

  test("the type, message, code and stack of each link of a processor's error are cut at the default string length", () => {
    const sink = collector();
    const long = "x".repeat(10_000);
    const link = { type: long, message: long, code: long, stack: long };

    emitRecord(
      settings({ sinks: [registered(sink, withError({ ...link, cause: link, errors: [link] }))] }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    const cut = { type: truncated(10_000), message: truncated(10_000), code: truncated(10_000), stack: truncated(10_000) };
    expect(sink.written[0]?.record.error).toEqual({ ...cut, cause: cut, errors: [cut] });
  });

  test("a processor's error chain is cut with a truncation marker past five links, however deep it goes", () => {
    const sink = collector();
    const onSinkError = vi.fn();
    let deep: Record<string, unknown> = { type: "Error", message: "0" };
    for (let index = 1; index <= 100_000; index++) {
      deep = { type: "Error", message: String(index), cause: deep };
    }

    emitRecord(settings({ sinks: [registered(sink, withError(deep))], onSinkError }), CTX, "info", "a", "m", undefined, undefined);

    const messages: string[] = [];
    let link = sink.written[0]?.record.error;
    while (link !== undefined) {
      messages.push(link.message);
      link = link.cause;
    }
    expect(messages).toEqual(["100000", "99999", "99998", "99997", "99996", "99995", "the chain continues past 5 links"]);
    expect(onSinkError).not.toHaveBeenCalled();
  });

  test("a link of a processor's errors array past five links is cut with the same truncation marker", () => {
    const sink = collector();
    let nested: Record<string, unknown> = { type: "Error", message: "leaf" };
    for (let index = 0; index < 6; index++) {
      nested = { type: "AggregateError", message: String(index), errors: [nested] };
    }

    emitRecord(settings({ sinks: [registered(sink, withError(nested))] }), CTX, "info", "a", "m", undefined, undefined);

    let link = sink.written[0]?.record.error;
    for (let index = 0; index < 5; index++) {
      link = link?.errors?.[0];
    }
    expect(link?.errors).toEqual([{ type: "[Truncated]", message: "the chain continues past 5 links" }]);
  });

  test("an errors array a processor returns keeps its first 100 entries and summarises the rest", () => {
    const sink = collector();
    const entries = Array.from({ length: 250 }, (_, index) => ({ type: "Error", message: String(index) }));

    emitRecord(
      settings({ sinks: [registered(sink, withError({ type: "AggregateError", message: "many", errors: entries }))] }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    const errors = sink.written[0]?.record.error?.errors ?? [];
    expect(errors).toHaveLength(101);
    expect(errors.slice(0, 100)).toEqual(entries.slice(0, 100));
    expect(errors[100]).toEqual({ type: "[Truncated]", message: "150 more errors" });
  });

  test("an errors array of exactly 100 entries a processor returns is kept whole, without a summary", () => {
    const sink = collector();
    const entries = Array.from({ length: 100 }, (_, index) => ({ type: "Error", message: String(index) }));

    emitRecord(
      settings({ sinks: [registered(sink, withError({ type: "AggregateError", message: "many", errors: entries }))] }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
    );

    expect(sink.written[0]?.record.error?.errors).toEqual(entries);
  });

  test("an already bounded error a processor nests deep in a new chain is kept as it is, neither cut again nor truncated", () => {
    const sink = collector();
    const thrown = new Error("x".repeat(10_000), { cause: new Error("inner") });
    let built: LogRecord | undefined;
    const wrap: LogProcessor = (record) => {
      built = record;
      let chain: unknown = record.error;
      for (let index = 0; index < 5; index++) {
        chain = { type: "Error", message: `wrapper ${index}`, cause: chain };
      }
      return { ...record, error: chain as SerializedError };
    };

    emitRecord(settings({ sinks: [registered(sink, wrap)] }), CTX, "info", "a", "m", undefined, thrown);

    let link = sink.written[0]?.record.error;
    for (let index = 0; index < 5; index++) {
      link = link?.cause;
    }
    expect(link).toBe(built?.error);
    expect(link?.message).toBe(truncated(10_000));
    expect(link?.cause).toEqual(expect.objectContaining({ type: "Error", message: "inner" }));
  });

  test("a valid record from a per-sink processor reaches its sink alongside the other sinks' records", () => {
    const plain = collector();
    const replaced = collector();
    const replacement = { time: 1, level: "error", category: "b", message: "other", attributes: { k: "v" } };

    emitRecord(settings({ sinks: [plain, registered(replaced, returning(replacement))] }), CTX, "info", "a", "m", undefined, undefined);

    expect(plain.written[0]?.record).toMatchObject({ time: 1_700_000_000_000.25, level: "info", category: "a", message: "m" });
    expect(replaced.written[0]?.record).toEqual({ ...replacement, ...CTX_FIELDS });
    expect(Object.isFrozen(replaced.written[0]?.record)).toBe(true);
    expect(Object.isFrozen(replacement)).toBe(false);
  });
});

describe("emitRecord processor output marked as normalized", () => {
  /** `processor`, keeping every record it returns in `into`. */
  function capturing(processor: LogProcessor, into: (LogRecord | null)[]): LogProcessor {
    return (record) => {
      const next = processor(record);
      into.push(next);
      return next;
    };
  }

  test("every record handed to a processor is marked", () => {
    const handed: LogRecord[] = [];
    const step: LogProcessor = (record) => {
      handed.push(record);
      return { ...record, message: "next" };
    };

    emitRecord(settings({ sinks: [registered(collector(), step)], processors: [step] }), CTX, "info", "a", "m", undefined, undefined);

    expect(handed).toHaveLength(2);
    expect(handed.every((record) => isNormalized(record))).toBe(true);
  });

  test("redactionProcessor's attributes and error reach the sink as they are, not normalized again", () => {
    const sink = collector();
    const returned: (LogRecord | null)[] = [];

    emitRecord(
      settings({ sinks: [registered(sink, capturing(redactionProcessor(), returned))] }),
      CTX,
      "info",
      "a",
      "m",
      { password: "p", long: "x".repeat(10_000) },
      new Error("boom"),
    );

    const out = returned[0] as LogRecord;
    const record = sink.written[0]?.record as LogRecord;
    expect(isNormalized(out)).toBe(true);
    expect(record).not.toBe(out);
    expect(record.attributes).toBe(out.attributes);
    expect(record.error).toBe(out.error);
    expect(record.attributes.password).not.toBe("p");
    expect(Object.isFrozen(record)).toBe(true);
    expect(Object.isFrozen(record.attributes)).toBe(true);
    expect(Object.isFrozen(record.error)).toBe(true);
    expect(JSON.parse(JSON.stringify(record))).toEqual(record);
  });

  test("a record without an error from redactionProcessor reaches the sink without one", () => {
    const sink = collector();

    emitRecord(settings({ sinks: [registered(sink, redactionProcessor())] }), CTX, "info", "a", "m", { k: "v" }, undefined);

    expect(sink.written[0]?.record).toEqual({
      time: 1_700_000_000_000.25,
      level: "info",
      category: "a",
      message: "m",
      attributes: { k: "v" },
      ...CTX_FIELDS,
    });
  });

  test("a copy of a marked record is not marked, and its attributes and error are normalized in full", () => {
    const sink = collector();
    const returned: (LogRecord | null)[] = [];
    const copy: LogProcessor = (record) => {
      const out = redactionProcessor()(record) as LogRecord;
      returned.push(out);
      return { ...out, attributes: { ...out.attributes, map: new Map([["k", 1]]) } } as unknown as LogRecord;
    };

    emitRecord(settings({ sinks: [registered(sink, copy)] }), CTX, "info", "a", "m", { password: "p" }, new Error("boom"));

    const record = sink.written[0]?.record as LogRecord;
    expect(record.attributes).toEqual({ password: (returned[0] as LogRecord).attributes.password, map: { k: 1 } });
    expect(record.error).toEqual((returned[0] as LogRecord).error);
    expect(record.error).not.toBe((returned[0] as LogRecord).error);
    expect(isNormalized(record)).toBe(true);
  });

  test("redactionProcessor over a record a processor built leaves its output unmarked, and it is normalized in full", () => {
    const sink = collector();
    const returned: (LogRecord | null)[] = [];
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic.self = cyclic;
    const redactBuilt: LogProcessor = (record) =>
      redactionProcessor()({
        ...record,
        attributes: { at: new Date("2024-01-02T03:04:05.000Z"), cyclic: { ...cyclic } },
      } as unknown as LogRecord);

    emitRecord(settings({ sinks: [registered(sink, capturing(redactBuilt, returned))] }), CTX, "info", "a", "m", undefined, undefined);

    const out = returned[0] as LogRecord;
    const record = sink.written[0]?.record as LogRecord;
    expect(isNormalized(out)).toBe(false);
    expect(Object.isFrozen(out)).toBe(false);
    expect(record.attributes.at).toBe("2024-01-02T03:04:05.000Z");
    expect(() => JSON.stringify(record)).not.toThrow();
  });

  const malformedMarked: { readonly name: string; readonly value: Record<string, unknown> }[] = [
    { name: "a string time", value: { time: "now", level: "info", category: "a", message: "m", attributes: {} } },
    { name: "a numeric level", value: { time: 1, level: 30, category: "a", message: "m", attributes: {} } },
    { name: "a null category", value: { time: 1, level: "info", category: null, message: "m", attributes: {} } },
    { name: "no message", value: { time: 1, level: "info", category: "a", attributes: {} } },
  ];

  test.each(malformedMarked)("a marked record with $name still drops the record and is reported", ({ value }) => {
    const dropped = collector();
    const after = collector();
    const onSinkError = vi.fn();
    const processor = (() => markNormalized(Object.freeze(value) as unknown as LogRecord)) satisfies LogProcessor;

    emitRecord(settings({ sinks: [registered(dropped, processor), after], onSinkError }), CTX, "info", "a", "m", undefined, undefined);

    expect(dropped.written).toHaveLength(0);
    expect(after.written).toHaveLength(1);
    expect(onSinkError).toHaveBeenCalledOnce();
    expect(onSinkError.mock.calls[0]?.[0]).toBeInstanceOf(TypeError);
    expect(onSinkError.mock.calls[0]?.[1]).toBe(processor);
  });

  test("a marked record is rebuilt from the LogRecord fields alone", () => {
    const sink = collector();
    const extra: LogProcessor = (record) => markNormalized(Object.freeze({ ...record, extra: "dropped" }));

    emitRecord(settings({ sinks: [registered(sink, extra)] }), CTX, "info", "a", "m", { k: "v" }, undefined);

    const record = sink.written[0]?.record as LogRecord;
    expect("extra" in record).toBe(false);
    expect(record.attributes).toEqual({ k: "v" });
    expect(Object.isFrozen(record)).toBe(true);
  });
});

describe("emitRecord trace", () => {
  const REGISTRY_SLOT = Symbol.for("opentelemetry.js.api.1");
  const registry = globalThis as unknown as Record<symbol, unknown>;

  // biome-ignore lint/security/noSecrets: the W3C Trace Context example trace id, flagged only for its entropy
  const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
  const SPAN_ID = "00f067aa0ba902b7";
  const SPANNED = CTX.withSpan({ spanContext: () => ({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1 }) });

  afterEach(() => {
    delete registry[REGISTRY_SLOT];
  });

  test("a record written under a context holding a span carries its ids and flags as a frozen trace", () => {
    const sink = collector();

    emitRecord(settings({ sinks: [sink] }), SPANNED, "info", "a", "m", undefined, undefined);

    const record = sink.written[0]?.record as LogRecord;
    expect(record.trace).toEqual({ traceId: TRACE_ID, spanId: SPAN_ID, flags: 1 });
    expect(Object.isFrozen(record.trace)).toBe(true);
  });

  test("a span whose spanContext throws leaves the trace out and still writes the record", () => {
    const sink = collector();
    const broken = CTX.withSpan({
      spanContext: () => {
        throw new Error("boom");
      },
    });

    emitRecord(settings({ sinks: [sink] }), broken, "info", "a", "m", undefined, undefined);

    expect(sink.written).toHaveLength(1);
    expect(sink.written[0]?.record).not.toHaveProperty("trace");
  });

  test("never reads OpenTelemetry's registry", () => {
    const read = vi.fn();
    registry[REGISTRY_SLOT] = {
      get context() {
        return read();
      },
    };

    emitRecord(settings({ sinks: [collector()] }), CTX, "info", "a", "m", undefined, undefined);
    emitRecord(settings({ sinks: [collector()] }), SPANNED, "info", "a", "m", undefined, undefined);

    expect(read).not.toHaveBeenCalled();
  });

  test("the trace survives redactionProcessor, on a marked record and on a copy of one", () => {
    const marked = collector();
    const copied = collector();
    const copy: LogProcessor = (record) => redactionProcessor()({ ...record });

    emitRecord(
      settings({ sinks: [registered(marked, redactionProcessor()), registered(copied, copy)] }),
      SPANNED,
      "info",
      "a",
      "m",
      { password: "p" },
      undefined,
    );

    for (const sink of [marked, copied]) {
      const record = sink.written[0]?.record as LogRecord;
      expect(record.attributes.password).not.toBe("p");
      expect(record.trace).toEqual({ traceId: TRACE_ID, spanId: SPAN_ID, flags: 1 });
      expect(Object.isFrozen(record.trace)).toBe(true);
    }
  });
});

/** An admission at `time` carrying `dropped`, whose `settle` is a spy. */
function admission(time: number | undefined, dropped: number): Admission & { readonly settle: Mock<() => void> } {
  return { time, dropped, settle: vi.fn<() => void>() };
}

describe("emitRecord admission", () => {
  test("the admission's time is the record's time, and the clock is not read", () => {
    const sink = collector();
    const clock = vi.fn(() => 5);

    emitRecord(settings({ sinks: [sink], clock }), CTX, "info", "a", "m", undefined, undefined, [], admission(42.5, 0));

    expect(sink.written[0]?.record.time).toBe(42.5);
    expect(clock).not.toHaveBeenCalled();
  });

  test("an admission without a time reads the clock for the record's time", () => {
    const sink = collector();
    const clock = vi.fn(() => 5);

    emitRecord(settings({ sinks: [sink], clock }), CTX, "info", "a", "m", undefined, undefined, [], admission(undefined, 0));

    expect(sink.written[0]?.record.time).toBe(5);
    expect(clock).toHaveBeenCalledOnce();
  });

  test("no dropped count writes no dropped attribute, and the admission is settled once the record is built", () => {
    const sink = collector();
    const admitted = admission(1, 0);

    emitRecord(settings({ sinks: [sink] }), CTX, "info", "a", "m", { k: 1 }, undefined, [], admitted);

    expect(sink.written[0]?.record.attributes).toEqual({ k: 1 });
    expect(admitted.settle).toHaveBeenCalledOnce();
  });

  test("a dropped count is written last, over a caller's attribute of the same name and past the redaction policy, and the record stays frozen", () => {
    const sink = collector();
    const redaction: RedactionPolicy = { keys: [DROPPED_ATTRIBUTE, "secret"] };

    emitRecord(
      settings({ sinks: [sink], redaction }),
      CTX,
      "debug",
      "a",
      "m",
      { [DROPPED_ATTRIBUTE]: "caller", secret: "s", k: 1 },
      undefined,
      [layer({ [DROPPED_ATTRIBUTE]: "bound" })],
      admission(1, 3),
    );

    const { record } = sink.written[0] as Written;
    expect(record.attributes[DROPPED_ATTRIBUTE]).toBe(3);
    expect(record.attributes.secret).not.toBe("s");
    expect(record.attributes.k).toBe(1);
    expect(Object.isFrozen(record.attributes)).toBe(true);
    expect(isNormalized(record)).toBe(true);
  });

  test("the dropped count reaches every sink through global and per-sink processors that pass the attributes on", () => {
    const first = collector();
    const second = collector();
    const rebuild: LogProcessor = (record) => ({ ...record, attributes: { ...record.attributes } });

    emitRecord(
      settings({ sinks: [registered(first, rebuild), second], processors: [rebuild], redaction: null }),
      CTX,
      "info",
      "a",
      "m",
      undefined,
      undefined,
      [],
      admission(1, 2),
    );

    expect(first.written[0]?.record.attributes).toEqual({ [DROPPED_ATTRIBUTE]: 2 });
    expect(second.written[0]?.record.attributes).toEqual({ [DROPPED_ATTRIBUTE]: 2 });
  });

  test("a build that throws drops the record without settling the admission", () => {
    const sink = collector();
    const admitted = admission(undefined, 4);
    const clock = (): number => {
      throw new Error("clock failed");
    };

    emitRecord(settings({ sinks: [sink], clock }), CTX, "info", "a", "m", undefined, undefined, [], admitted);

    expect(sink.written).toHaveLength(0);
    expect(admitted.settle).not.toHaveBeenCalled();
  });

  test("a global processor dropping the record still settles the admission", () => {
    const sink = collector();
    const admitted = admission(1, 4);

    emitRecord(settings({ sinks: [sink], processors: [() => null] }), CTX, "info", "a", "m", undefined, undefined, [], admitted);

    expect(sink.written).toHaveLength(0);
    expect(admitted.settle).toHaveBeenCalledOnce();
  });
});
