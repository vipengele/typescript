import { contextBreadcrumbs, ExecutionContext, userPrincipal } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, it } from "vitest";
import { readContextFields } from "../context-fields";
import { createBatchingSink } from "../logger/batching-sink";
import type { Logger } from "../logger/logger";
import { createLoggerProvider } from "../logger/provider";
import { aContext, SPAN, TRACE } from "./context.test-support";
import type { ErrorEvent } from "./event";
import type { LoggerSinkOptions } from "./logger-sink";
import { createReporter, type Reporter } from "./reporter";
import { isReporterConfigError } from "./reporter-config-error";
import type { Transport } from "./transport";
import { createTestTransport, type TestTransport } from "./transports/test-transport";

const CTX = ExecutionContext.root();
const SECRET = "s3cret-value";
const TIME = 1_700_000_000_123.5;
const REDACTED = "[REDACTED]";

function onlyEvent(events: readonly ErrorEvent[]): ErrorEvent {
  expect(events).toHaveLength(1);
  return events[0] as ErrorEvent;
}

/**
 * A reporter over `transport` and a Logger from a provider of its own, every level enabled, whose
 * one sink is the reporter's logger sink. The provider is never the realm's default one.
 */
function wire(transport: Transport, options?: LoggerSinkOptions): { reporter: Reporter; logger: Logger } {
  const reporter = createReporter((b) => b.transport(transport).dedupe(false));
  const provider = createLoggerProvider((b) =>
    b
      .addLevels({ "*": "trace" })
      .clock(() => TIME)
      .addSink(reporter.loggerSink(options)),
  );
  return { reporter, logger: provider.logger("app.checkout") };
}

describe("Reporter.loggerSink", () => {
  it("reports an error-level record carrying an error with its level, category, message, attributes, context fields and trace", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);
    const context = aContext({ requestId: "r-1" }).withSpan(SPAN);
    context.authenticate(userPrincipal("ada"));

    logger.error(context, "payment failed", new Error("card declined"), { orderId: 7 });

    const event = onlyEvent(transport.events);
    expect(event.mechanism).toEqual({ handled: true, source: "logger" });
    expect(event.level).toBe("error");
    expect(event.exception?.message).toBe("card declined");
    expect(event.attributes).toEqual({
      requestId: "r-1",
      orderId: 7,
      "logger.category": "app.checkout",
      "logger.message": "payment failed",
    });
    expect(event).toMatchObject({ ...readContextFields(context), trace: TRACE });
  });

  it("leaves a record's downstream_request_id off the Error Event", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    logger.error(CTX, "request failed", new Error("bad gateway"), { downstream_request_id: "d-1" });

    const event = onlyEvent(transport.events);
    expect(event).not.toHaveProperty("downstream_request_id");
    expect(event.attributes).not.toHaveProperty("downstream_request_id");
  });

  it("reports a fatal record carrying an error at its own level", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    logger.fatal(CTX, "going down", new Error("disk full"));

    expect(onlyEvent(transport.events).level).toBe("fatal");
  });

  it("ignores an error-level record without an error", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    logger.error(CTX, "payment failed");

    expect(transport.events).toEqual([]);
  });

  it("ignores a record carrying an error below the minimum level", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    logger.warn(CTX, "retrying", new Error("timeout"));

    expect(transport.events).toEqual([]);
  });

  it("reports a warn record carrying an error when the minimum level is warn", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport, { minLevel: "warn" });

    logger.warn(CTX, "retrying", new Error("timeout"));
    logger.info(CTX, "still going", undefined);

    expect(onlyEvent(transport.events).level).toBe("warn");
  });

  it.each(["loud", "off", null, 5])("throws a ReporterConfigError for the minimum level %s", (value) => {
    const reporter = createReporter();

    expect(() => reporter.loggerSink({ minLevel: value as never })).toThrow(expect.toSatisfy(isReporterConfigError));
  });

  it("names the invalid minimum level in the error message", () => {
    const reporter = createReporter();

    expect(() => reporter.loggerSink({ minLevel: "loud" as never })).toThrow(
      'Invalid reporter logger sink minimum level "loud": expected a level.',
    );
    expect(() => reporter.loggerSink({ minLevel: null as never })).toThrow(
      "Invalid reporter logger sink minimum level of type null: expected a level.",
    );
    expect(() => reporter.loggerSink({ minLevel: 5 as never })).toThrow(
      "Invalid reporter logger sink minimum level of type number: expected a level.",
    );
  });

  it("drops a record its own transport logs back through the same logger, sending exactly one event", () => {
    const inner = createTestTransport();
    let logger: Logger | undefined;
    const transport: Transport = {
      send(event, resource) {
        logger?.error(CTX, "delivery failed", new Error("socket closed"));
        inner.send(event, resource);
      },
      flush: (timeoutMs) => inner.flush(timeoutMs),
      close: (timeoutMs) => inner.close(timeoutMs),
    };
    logger = wire(transport).logger;

    logger.error(CTX, "payment failed", new Error("card declined"));

    expect(onlyEvent(inner.events).exception?.message).toBe("card declined");
  });

  it("reports again once its own capture has returned", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    logger.error(CTX, "first", new Error("one"));
    logger.error(CTX, "second", new Error("two"));

    expect(transport.events.map((event) => event.exception?.message)).toEqual(["one", "two"]);
  });

  it("matches captureException after the reporter is closed", async () => {
    const transport: TestTransport = createTestTransport();
    const { reporter, logger } = wire(transport);
    await reporter.close();

    const id = reporter.captureException(CTX, new Error("captured"));
    const afterCapture = [...transport.events];
    expect(() => logger.error(CTX, "logged", new Error("logged"))).not.toThrow();

    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(transport.events).toEqual(afterCapture);
    expect(transport.events).toEqual([]);
  });

  it("keeps a secret attribute and a secret error field redacted all the way to the transport", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    logger.error(CTX, "login failed", Object.assign(new Error("denied"), { password: SECRET }), { password: SECRET, user: "ada" });

    const event = onlyEvent(transport.events);
    expect(event.attributes.password).toBe(REDACTED);
    expect(event.attributes.user).toBe("ada");
    expect(event.exception?.data).toEqual({ password: REDACTED });
    expect(JSON.stringify(event)).not.toContain(SECRET);
  });
});

describe("Reporter.loggerSink breadcrumbs", () => {
  it("records a record without an error into the writer's Unit of Work as its time, message, category and level, without data", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    const context = aContext({ requestId: "r-1" });
    logger.info(context, "cart loaded", { items: 3 });
    const trail = contextBreadcrumbs(context);

    expect(trail).toEqual([{ time: TIME, message: "cart loaded", category: "app.checkout", level: "info" }]);
    expect(transport.events).toEqual([]);
  });

  it("records into the trail a child context shares with its parent", () => {
    const { logger } = wire(createTestTransport());
    const context = aContext();

    logger.warn(context.child("step"), "slow step");

    expect(contextBreadcrumbs(context).map((crumb) => crumb.message)).toEqual(["slow step"]);
  });

  it("captures and records at flush, under the writing context, behind a batching sink", async () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport));
    const batching = createBatchingSink(reporter.loggerSink(), { lifecycle: {} });
    const logger = createLoggerProvider((b) => b.addLevels({ "*": "info" }).addSink(batching)).logger("app");
    const context = aContext({ request: "a" });

    logger.info(context, "charging card");
    logger.error(context, "payment failed", new Error("card declined"));
    expect(contextBreadcrumbs(context)).toEqual([]);
    await batching.close();

    const event = onlyEvent(transport.events);
    expect(event).toMatchObject(readContextFields(context));
    expect(event.breadcrumbs?.map((crumb) => crumb.message)).toEqual(["charging card"]);
    expect(contextBreadcrumbs(context).map((crumb) => crumb.message)).toEqual(["charging card", "payment failed"]);
  });

  it("records a record below the minimum level that carries an error, without reporting it", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    const context = aContext();
    logger.warn(context, "retrying", new Error("timeout"));
    const trail = contextBreadcrumbs(context);

    expect(trail).toEqual([{ time: TIME, message: "retrying", category: "app.checkout", level: "warn" }]);
    expect(transport.events).toEqual([]);
  });

  it("captures an error record before recording it, so its event leaves its own record out of the trail", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport);

    const context = aContext();
    logger.info(context, "charging card");
    logger.error(context, "payment failed", new Error("card declined"));
    const trail = contextBreadcrumbs(context);

    expect(onlyEvent(transport.events).breadcrumbs).toEqual([
      { time: TIME, message: "charging card", category: "app.checkout", level: "info" },
    ]);
    expect(trail).toEqual([
      { time: TIME, message: "charging card", category: "app.checkout", level: "info" },
      { time: TIME, message: "payment failed", category: "app.checkout", level: "error" },
    ]);
  });

  it("records, without reporting, a record its own transport logs back while the capture runs", () => {
    const context = aContext();
    const inner = createTestTransport();
    let logger: Logger | undefined;
    const transport: Transport = {
      send(event, resource) {
        logger?.error(context, "delivery failed", new Error("socket closed"));
        inner.send(event, resource);
      },
      flush: (timeoutMs) => inner.flush(timeoutMs),
      close: (timeoutMs) => inner.close(timeoutMs),
    };
    logger = wire(transport).logger;

    logger?.error(context, "payment failed", new Error("card declined"));
    const trail = contextBreadcrumbs(context);

    const event = onlyEvent(inner.events);
    expect(event.exception?.message).toBe("card declined");
    expect(event.breadcrumbs).toBeUndefined();
    expect(trail.map((crumb) => crumb.message)).toEqual(["delivery failed", "payment failed"]);
  });

  it("records nothing when breadcrumbs is false, and still reports an error record", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport, { breadcrumbs: false });

    const context = aContext();
    logger.info(context, "charging card");
    logger.error(context, "payment failed", new Error("card declined"));
    logger.error(context, "payment failed again", new Error("card declined"));
    const trail = contextBreadcrumbs(context);

    expect(trail).toEqual([]);
    expect(transport.events.map((event) => event.breadcrumbs)).toEqual([undefined, undefined]);
  });

  it("records a record when breadcrumbs is true", () => {
    const transport = createTestTransport();
    const { logger } = wire(transport, { breadcrumbs: true });

    const context = aContext();
    logger.debug(context, "cache miss");
    const trail = contextBreadcrumbs(context);

    expect(trail).toEqual([{ time: TIME, message: "cache miss", category: "app.checkout", level: "debug" }]);
  });
});
