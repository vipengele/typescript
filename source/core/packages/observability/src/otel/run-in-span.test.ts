// biome-ignore-all lint/security/noSecrets: the URL fixtures are flagged only for their entropy
import { context, createContextKey, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { StackContextManager } from "@opentelemetry/sdk-trace-web";
import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { composePolicies, secretKeys } from "@vipengele/ts-core-redaction";
import { beforeEach, describe, expect, test } from "vitest";
import { createTestSink, Logging } from "../logger";
import { runInSpan } from "./index";
import { registerTracing } from "./tracing.test-support";

const exporter = registerTracing(new StackContextManager());

const unit = () => ExecutionContext.root().newUnitOfWork("save document");
const ended = () => exporter.getFinishedSpans();
const redaction = composePolicies(secretKeys, { keys: ["email"] });

beforeEach(() => {
  exporter.reset();
});

describe("runInSpan", () => {
  test("logs written inside carry the span's IDs", () => {
    const sink = createTestSink();
    const provider = Logging.createProvider((logging) => logging.addSink(sink).addLevels({ "*": "info" }));
    const log = provider.logger("otel");

    runInSpan(unit(), "save", (ctx) => log.info(ctx, "inside"));

    const spanContext = ended()[0]?.spanContext();
    expect(sink.records[0]?.trace).toEqual({ traceId: spanContext?.traceId, spanId: spanContext?.spanId, flags: 1 });
  });

  test("hands fn the context holding the span that is active, and returns what fn returns", () => {
    const ctx = unit();

    const result = runInSpan(ctx, "save", (inner) => {
      expect(inner.id).toBe(ctx.id);
      expect(inner.span).toBe(trace.getActiveSpan());
      expect(ended()).toHaveLength(0);
      return 7;
    });

    expect(result).toBe(7);
    expect(ended().map((span) => span.name)).toEqual(["save"]);
  });

  test("starts a child of the span the context holds", () => {
    runInSpan(unit(), "outer", (ctx) => runInSpan(ctx, "inner", () => null));

    const [inner, outer] = ended();
    expect(inner?.parentSpanContext?.spanId).toBe(outer?.spanContext().spanId);
    expect(inner?.spanContext().traceId).toBe(outer?.spanContext().traceId);
  });

  test("starts a trace when the context holds no span, whatever span is active", () => {
    const key = createContextKey("ambient");
    const ambient = trace.getTracer("other").startSpan("ambient");

    context.with(trace.setSpan(ROOT_CONTEXT.setValue(key, "kept"), ambient), () => {
      runInSpan(unit(), "save", () => {
        expect(context.active().getValue(key)).toBe("kept");
      });
    });

    expect(ended()[0]?.parentSpanContext).toBeUndefined();
    expect(ended()[0]?.spanContext().traceId).not.toBe(ambient.spanContext().traceId);
  });

  test("sets the context's identity and primitive properties as attributes, secrets redacted", () => {
    const ctx = unit();
    ctx.set(contextKey("tenant"), "acme");
    ctx.set(contextKey("attempt"), 2);
    ctx.set(contextKey("dryRun"), false);
    ctx.set(contextKey("password"), "hunter2");
    ctx.set(contextKey("nested"), { a: 1 });
    ctx.set(contextKey("tags"), ["a"]);
    ctx.set(contextKey("nothing"), null);

    runInSpan(ctx, "save", () => null, {
      kind: SpanKind.CLIENT,
      attributes: { tenant: "given", extra: 1, "execution_context.id": "given" },
    });

    expect(ended()[0]?.kind).toBe(SpanKind.CLIENT);
    expect(ended()[0]?.attributes).toEqual({
      tenant: "given",
      extra: 1,
      attempt: 2,
      dryRun: false,
      password: "[REDACTED]",
      "execution_context.id": ctx.id,
      "execution_context.chain": ctx.chain.join(","),
      "execution_context.entry_point": "save document",
      correlation_id: ctx.correlationId,
    });
  });

  test("sets no correlation_id outside a Unit of Work", () => {
    runInSpan(ExecutionContext.root(), "boot", () => null);

    expect(ended()[0]?.attributes).not.toHaveProperty("correlation_id");
  });

  test("records what fn throws and rethrows it", () => {
    const failure = Object.assign(new TypeError("boom"), { code: "save.failed" });

    expect(() =>
      runInSpan(unit(), "save", () => {
        throw failure;
      }),
    ).toThrow(failure);

    expect(ended()[0]?.status).toEqual({ code: SpanStatusCode.ERROR, message: "boom" });
    expect(ended()[0]?.events[0]?.attributes).toMatchObject({
      "exception.type": "save.failed",
      "exception.message": "boom",
      "exception.stacktrace": expect.any(String),
    });
  });

  test("records a thrown value that is not an Error, secrets redacted", () => {
    const thrown = { password: "hunter2" };
    let caught: unknown;

    try {
      runInSpan(unit(), "save", () => {
        throw thrown;
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(thrown);
    expect(ended()[0]?.status.message).toContain("[REDACTED]");
    expect(JSON.stringify(ended()[0]?.events)).not.toContain("hunter2");
  });

  test("redacts the URLs in a thrown error's message and stack", () => {
    const failure = new TypeError("request to https://api/x?token=secret failed");
    failure.stack = `TypeError: ${failure.message}\n    at get (https://api/x?token=secret:1:2)`;

    expect(() =>
      runInSpan(unit(), "save", () => {
        throw failure;
      }),
    ).toThrow(failure);

    expect(ended()[0]?.status.message).toBe("request to https://api/x?token=[REDACTED] failed");
    expect(ended()[0]?.events[0]?.attributes?.["exception.stacktrace"]).toContain("at get (https://api/x?token=[REDACTED])");
    expect(JSON.stringify([ended()[0]?.events, ended()[0]?.status])).not.toContain("secret");
  });

  test("redacts a URL's password that the length limit falls inside", () => {
    expect(() =>
      runInSpan(unit(), "save", () => {
        throw new Error(`${"x".repeat(8170)} https://alice:hunter2@api.test/`);
      }),
    ).toThrow();

    expect(ended()[0]?.status.message).toMatch(/…\[truncated\]$/);
    expect(JSON.stringify([ended()[0]?.events, ended()[0]?.status])).not.toContain("alice");
  });

  test("records an error that has no stack", () => {
    const failure = new Error("boom");
    delete failure.stack;

    expect(() =>
      runInSpan(unit(), "save", () => {
        throw failure;
      }),
    ).toThrow(failure);

    expect(ended()[0]?.events[0]?.attributes).not.toHaveProperty("exception.stacktrace");
  });

  test("matches a URL's parameters with the given policy", () => {
    expect(() =>
      runInSpan(
        unit(),
        "save",
        () => {
          throw new Error("https://api/x?email=ada");
        },
        { redaction },
      ),
    ).toThrow();

    expect(ended()[0]?.status.message).toBe("https://api/x?email=[REDACTED]");
  });

  test("leaves the URLs in a thrown error as given when redaction is null", () => {
    const message = "https://api/x?token=secret";

    expect(() =>
      runInSpan(
        unit(),
        "save",
        () => {
          throw new Error(message);
        },
        { redaction: null },
      ),
    ).toThrow();

    expect(ended()[0]?.status.message).toBe(message);
    expect(ended()[0]?.events[0]?.attributes?.["exception.stacktrace"]).toContain(message);
  });

  test("redacts a context property with the given policy", () => {
    const ctx = unit();
    ctx.set(contextKey("email"), "a@example.com");

    runInSpan(ctx, "save", () => null, { redaction });

    expect(ended()[0]?.attributes.email).toBe("[REDACTED]");
  });

  test("redacts a thrown value's field with the given policy", () => {
    expect(() =>
      runInSpan(
        unit(),
        "save",
        () => {
          throw { email: "a@example.com" };
        },
        { redaction },
      ),
    ).toThrow();

    expect(ended()[0]?.status.message).toContain("[REDACTED]");
    expect(JSON.stringify(ended()[0]?.events)).not.toContain("a@example.com");
  });

  test("leaves properties and a thrown value as given when redaction is null", () => {
    const ctx = unit();
    ctx.set(contextKey("password"), "hunter2");

    expect(() =>
      runInSpan(
        ctx,
        "save",
        () => {
          throw { password: "swordfish" };
        },
        { redaction: null },
      ),
    ).toThrow();

    expect(ended()[0]?.attributes.password).toBe("hunter2");
    expect(ended()[0]?.status.message).toContain("swordfish");
  });

  test("ends the span when the promise fn returns resolves", async () => {
    let release: (value: string) => void = () => {};
    const result = runInSpan(unit(), "save", () => new Promise<string>((resolve) => (release = resolve)));

    expect(ended()).toHaveLength(0);
    release("saved");

    await expect(result).resolves.toBe("saved");
    expect(ended()).toHaveLength(1);
    expect(ended()[0]?.status.code).toBe(SpanStatusCode.UNSET);
  });

  test("records a rejection and rejects with it", async () => {
    const failure = new Error("late");

    await expect(runInSpan(unit(), "save", () => Promise.reject(failure))).rejects.toBe(failure);

    expect(ended()).toHaveLength(1);
    expect(ended()[0]?.status).toEqual({ code: SpanStatusCode.ERROR, message: "late" });
  });
});
