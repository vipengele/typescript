import type { Level } from "@vipengele/ts-core-common";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { Scope } from "@vipengele/ts-core-common/scope";
import { afterEach, describe, expect, test, vi } from "vitest";
import { redactAttributes } from "../redaction";
import { entryFor } from "./levels";
import { createLogger, type Logger } from "./logger";
import { createLoggerProvider } from "./provider";
import type { EmitSettings, Sink } from "./record";

/** How many times anything of {@link CTX} has been read since the count was last set to 0. */
let contextReads = 0;

/** A context that counts every read of it. */
const CTX = new Proxy(ExecutionContext.root(), {
  get(target, key) {
    contextReads++;
    return Reflect.get(target, key);
  },
});

vi.mock("../redaction", { spy: true });

afterEach(() => {
  vi.restoreAllMocks();
});

/** Calls each of the six emit methods once, every one passing `thunk` as its attributes. */
function callEveryMethod(logger: Logger, thunk: () => Record<string, unknown>): void {
  const error = new Error("boom");
  logger.trace(CTX, "m", thunk);
  logger.debug(CTX, "m", thunk);
  logger.info(CTX, "m", thunk);
  logger.warn(CTX, "m", error, thunk);
  logger.error(CTX, "m", error, thunk);
  logger.fatal(CTX, "m", error, thunk);
}

describe("a disabled call", () => {
  test("never reads the emit settings, runs no thunk and never reads the context, for any of the six methods", () => {
    const emit = vi.fn((): EmitSettings => {
      throw new Error("a disabled call never reads the emit settings");
    });
    const thunk = vi.fn(() => ({ computed: 1 }));
    const bound = vi.fn(() => ({ bound: 1 }));
    const resource = vi.spyOn(Scope, "resource");
    const logger = createLogger("a.b", () => entryFor("off"), emit).with(bound);
    contextReads = 0;

    callEveryMethod(logger, thunk);

    expect(emit).not.toHaveBeenCalled();
    expect(contextReads).toBe(0);
    expect(thunk).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
  });

  test("never runs a thunk below the threshold while the levels above it are written", () => {
    const write = vi.fn();
    const sink: Sink = { write };
    const clock = vi.fn(() => 0);
    const provider = createLoggerProvider((b) => b.addLevels({ "*": "error" }).addSink(sink).clock(clock));
    const thunk = vi.fn(() => ({ computed: 1 }));
    const bound = vi.fn(() => ({ bound: 1 }));
    const logger = provider.logger("a.b").with(bound);
    contextReads = 0;

    for (const level of ["trace", "debug", "info"] as const satisfies readonly Level[]) {
      logger[level](CTX, "m", thunk);
    }
    logger.warn(CTX, "m", new Error("boom"), thunk);

    expect(thunk).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(contextReads).toBe(0);

    logger.error(CTX, "m", new Error("boom"), thunk);

    expect(thunk).toHaveBeenCalledTimes(1);
    expect(bound).toHaveBeenCalledTimes(1);
    expect(clock).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(contextReads).toBeGreaterThan(0);
  });

  test("with every category off, a provider's Logger runs nothing and never reads the context for any of the six methods", () => {
    const write = vi.fn();
    const clock = vi.fn(() => 0);
    const provider = createLoggerProvider((b) => b.addLevels({ "*": "off" }).addSink({ write }).clock(clock));
    const thunk = vi.fn(() => ({ computed: 1 }));
    const bound = vi.fn(() => ({ bound: 1 }));
    const resource = vi.spyOn(Scope, "resource");
    contextReads = 0;

    callEveryMethod(provider.logger("a.b").with(bound), thunk);

    expect(thunk).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(contextReads).toBe(0);
  });
});

describe("an enabled call with no sink", () => {
  test("runs no thunk and reads neither the clock nor the context, for any of the six methods", () => {
    const clock = vi.fn(() => 0);
    const provider = createLoggerProvider((b) => b.addLevels({ "*": "trace" }).clock(clock));
    const thunk = vi.fn(() => ({ computed: 1 }));
    const bound = vi.fn(() => ({ bound: 1 }));
    const resource = vi.spyOn(Scope, "resource");
    const logger = provider.logger("a.b").with(bound);

    expect(logger.enabled("trace")).toBe(true);
    contextReads = 0;
    callEveryMethod(logger, thunk);

    expect(thunk).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
    expect(contextReads).toBe(0);
  });
});

describe("a call the policy drops", () => {
  test("a sampled-out call runs no thunk and reads neither the clock nor the context, and redacts nothing, while one that is kept builds a record", () => {
    const write = vi.fn();
    const clock = vi.fn(() => 0);
    const draws = [0.9, 0.9, 0.9, 0.1];
    const random = vi.fn(() => draws.shift() as number);
    const provider = createLoggerProvider((b) =>
      b.addLevels({ "*": "trace" }).addSink({ write }).clock(clock).random(random).sample({ "a.b": 0.5 }),
    );
    const thunk = vi.fn(() => ({ computed: 1 }));
    const bound = vi.fn(() => ({ bound: 1 }));
    const resource = vi.spyOn(Scope, "resource");
    const logger = provider.logger("a.b").with(bound);
    expect(logger.enabled("trace")).toBe(true);
    vi.mocked(redactAttributes).mockClear();
    contextReads = 0;

    logger.trace(CTX, "m", thunk);
    logger.debug(CTX, "m", thunk);
    logger.info(CTX, "m", thunk);

    expect(random).toHaveBeenCalledTimes(3);
    expect(thunk).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
    expect(redactAttributes).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(contextReads).toBe(0);

    logger.info(CTX, "m", thunk);

    expect(thunk).toHaveBeenCalledTimes(1);
    expect(bound).toHaveBeenCalledTimes(1);
    expect(clock).toHaveBeenCalledTimes(1);
    expect(redactAttributes).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(contextReads).toBeGreaterThan(0);
  });

  test("a rate-limited call reads the clock once and runs no thunk, never reads the context, and redacts nothing", () => {
    const write = vi.fn();
    const clock = vi.fn(() => 0);
    const provider = createLoggerProvider((b) =>
      b
        .addLevels({ "*": "trace" })
        .addSink({ write })
        .clock(clock)
        .rateLimit({ "a.b": { burst: 1, perMinute: 1 } }),
    );
    const thunk = vi.fn(() => ({ computed: 1 }));
    const bound = vi.fn(() => ({ bound: 1 }));
    const logger = provider.logger("a.b").with(bound);
    logger.info(CTX, "first", thunk);
    expect(write).toHaveBeenCalledTimes(1);
    thunk.mockClear();
    bound.mockClear();
    clock.mockClear();
    vi.mocked(redactAttributes).mockClear();
    const resource = vi.spyOn(Scope, "resource");
    contextReads = 0;

    logger.trace(CTX, "m", thunk);
    logger.debug(CTX, "m", thunk);
    logger.info(CTX, "m", thunk);

    expect(clock).toHaveBeenCalledTimes(3);
    expect(thunk).not.toHaveBeenCalled();
    expect(bound).not.toHaveBeenCalled();
    expect(resource).not.toHaveBeenCalled();
    expect(redactAttributes).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(contextReads).toBe(0);
  });

  test("an enabled call with no sink draws no sample and reads no clock for the rate limit", () => {
    const clock = vi.fn(() => 0);
    const random = vi.fn(() => 0);
    const provider = createLoggerProvider((b) =>
      b
        .addLevels({ "*": "trace" })
        .clock(clock)
        .random(random)
        .sample({ "*": 0.5 })
        .rateLimit({ "*": { burst: 1, perMinute: 1 } }),
    );

    provider.logger("a.b").info(CTX, "m");

    expect(random).not.toHaveBeenCalled();
    expect(clock).not.toHaveBeenCalled();
  });
});
