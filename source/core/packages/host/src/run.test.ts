import { contextKey, type ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime, type ManualTime } from "@vipengele/ts-core-common/testing";
import { createBatchingSink, createTestSink, redactionProcessor, type Sink, type TestSink } from "@vipengele/ts-core-observability/logger";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createHost } from "./host";
import { Host, type HostOptions, isHostError, type NodeHost } from "./index";
import { captureErrors, recordingSink, resetRealm, thrownBy } from "./realm.test-support";
import { deferred, obedientService, settle, type TestSignals, testService, testSignals } from "./service.test-support";

// Vitest fails the run on an unhandled rejection in either runtime, so each test here also checks
// that its order of events leaves none.

/** For how long after the first signal another one counts as its repeat. */
const REPEAT_WINDOW_MS = 500;

let time: ManualTime;
let signals: TestSignals;
let sink: TestSink;
let calls: string[];

beforeEach(() => {
  resetRealm();
  time = createManualTime();
  signals = testSignals();
  sink = createTestSink();
  calls = [];
});
afterEach(resetRealm);

type Settings = Record<string, never>;

function hostWith(options: Partial<HostOptions<Settings>> = {}): NodeHost<unknown> {
  const base = { envPrefix: "APP", env: {}, args: [], defaults: {}, signals };
  return createHost({ ...base, logging: (builder) => builder.addSink(sink), ...options } as HostOptions<Settings>, time.scheduler);
}

/** Runs the host, and tells whether and how the run has settled. */
function running(host: NodeHost<unknown>): { outcome: string; error?: unknown } {
  const state: { outcome: string; error?: unknown } = { outcome: "pending" };
  host.run().then(
    () => {
      state.outcome = "resolved";
    },
    (error: unknown) => {
      state.outcome = "rejected";
      state.error = error;
    },
  );
  return state;
}

/** Checks that a settled run left neither a listener nor a timer. */
function expectNothingLeft(): void {
  expect(signals.listening).toEqual([]);
  expect(time.pendingSleeps).toBe(0);
}

const codeOf = (error: unknown) => (isHostError(error) ? error.code : error);
const logged = () =>
  sink.records.map(({ level, category, message, error, attributes }) => [level, category, message, error?.message, attributes]);
const later = (message: string, service?: string) => [
  "error",
  "vipengele.host",
  "host failure after the first",
  message,
  service === undefined ? {} : { service },
];

describe("starting and finishing", () => {
  test("starts each service with the Root Context once the one before is ready", async () => {
    const host = hostWith();
    const first = testService("first", calls);
    const second = testService("second", calls);
    const start = vi.spyOn(first, "start");
    host.add(first);
    host.add(second);

    const run = running(host);
    await settle();
    expect(calls).toEqual(["start first"]);
    expect(start).toHaveBeenCalledWith(host.executionContext());
    expect(signals.listening).toEqual(["SIGINT", "SIGTERM"]);

    first.ready();
    await settle();
    expect(calls).toEqual(["start first", "start second"]);

    second.ready();
    first.finishing.resolve();
    await settle();
    expect(run.outcome).toBe("pending");

    second.finishing.resolve();
    await settle();
    expect(run.outcome).toBe("resolved");
    expect(calls).toEqual(["start first", "start second"]);
    expectNothingLeft();
  });

  test("starts a service whose done resolved early, and waits for that start", async () => {
    const host = hostWith();
    const early = testService("early", calls);
    early.finishing.resolve();
    host.add(early);
    host.add(obedientService("next", calls));

    const run = running(host);
    await settle();
    expect(calls).toEqual(["start early"]);

    early.ready();
    await settle();
    expect(calls).toEqual(["start early", "start next"]);
    expect(run.outcome).toBe("pending");
    signals.send("SIGTERM");
    await settle();
    expect(calls.slice(2)).toEqual(["stop next"]);
    expect(run.outcome).toBe("resolved");
  });

  test("rejects without a service, and runs once one is added", async () => {
    const host = hostWith();

    await expect(host.run()).rejects.toMatchObject({ code: "host.no-service" });
    expect(signals.listening).toEqual([]);

    const service = obedientService("only");
    host.add(service);
    const run = running(host);
    service.finishing.resolve();
    await settle();
    expect(run.outcome).toBe("resolved");
  });

  test("refuses a second run and an add after run, during the run and after it", async () => {
    const host = hostWith();
    const service = obedientService("only", calls);
    host.add(service);
    const run = running(host);

    await expect(host.run()).rejects.toMatchObject({ code: "host.already-running" });
    expect(codeOf(thrownBy(() => host.add(testService("late"))))).toBe("host.already-running");

    service.finishing.resolve();
    await settle();
    expect(run.outcome).toBe("resolved");
    await expect(host.run()).rejects.toMatchObject({ code: "host.already-running" });
    expect(codeOf(thrownBy(() => host.add(testService("late"))))).toBe("host.already-running");
    expect(calls).toEqual(["start only"]);
  });
});

describe("shutdown", () => {
  test.each(["SIGINT", "SIGTERM"] as const)("on %s stops in reverse order, each after the one before, and resolves", async (signal) => {
    const host = hostWith();
    const services = ["a", "b", "c"].map((name) => testService(name, calls));
    for (const service of services) {
      service.ready();
      host.add(service);
    }
    const [a, b, c] = services;
    const run = running(host);
    await settle();
    calls.length = 0;

    signals.send(signal);
    await settle();
    expect(calls).toEqual(["stop c"]);
    expect(c?.forced?.aborted).toBe(false);

    c?.stopping.resolve();
    await settle();
    expect(calls).toEqual(["stop c"]);
    c?.finishing.resolve();
    await settle();
    expect(calls).toEqual(["stop c", "stop b"]);

    b?.finishing.resolve();
    await settle();
    expect(calls).toEqual(["stop c", "stop b"]);
    b?.stopping.resolve();
    await settle();
    expect(calls).toEqual(["stop c", "stop b", "stop a"]);

    expect(run.outcome).toBe("pending");
    a?.drain();
    await settle();
    expect(run.outcome).toBe("resolved");
    expect(sink.records).toEqual([]);
    expectNothingLeft();
  });

  test("does not stop a finished service, one that finishes before its turn included", async () => {
    const host = hostWith();
    const finished = obedientService("finished", calls);
    const finishing = obedientService("finishing", calls);
    const last = testService("last", calls);
    last.ready();
    for (const service of [finished, finishing, last]) {
      host.add(service);
    }
    const run = running(host);
    finished.finishing.resolve();
    await settle();

    signals.send("SIGTERM");
    await settle();
    finishing.finishing.resolve();
    last.drain();
    await settle();

    expect(calls.slice(3)).toEqual(["stop last"]);
    expect(run.outcome).toBe("resolved");
  });

  test("on a failed service stops every other and the failed one, and rejects with its error", async () => {
    const host = hostWith();
    const broken = new Error("broken");
    const failing = obedientService("failing", calls);
    host.add(obedientService("first", calls));
    host.add(failing);
    host.add(obedientService("last", calls));
    const run = running(host);
    await settle();

    failing.finishing.reject(broken);
    await settle();

    expect(calls.slice(3)).toEqual(["stop last", "stop failing", "stop first"]);
    expect(run).toEqual({ outcome: "rejected", error: broken });
    expect(sink.records).toEqual([]);
    expectNothingLeft();
  });

  test("does not log the error of a failed service again when its stop returns its done", async () => {
    const host = hostWith();
    const broken = new Error("broken");
    const failing = testService("failing", calls);
    failing.ready();
    failing.stop = () => {
      calls.push("stop failing");
      return failing.done;
    };
    host.add(failing);
    const run = running(host);
    await settle();

    failing.finishing.reject(broken);
    await settle();

    expect(calls).toEqual(["start failing", "stop failing"]);
    expect(run).toEqual({ outcome: "rejected", error: broken });
    expect(sink.records).toEqual([]);
  });

  test("logs the error of a second service that fails with the error of the first", async () => {
    const host = hostWith();
    const broken = new Error("pool closed");
    const first = obedientService("first");
    const second = obedientService("second");
    host.add(first);
    host.add(second);
    const run = running(host);
    await settle();

    first.finishing.reject(broken);
    second.finishing.reject(broken);
    await settle();

    expect(run).toEqual({ outcome: "rejected", error: broken });
    expect(logged()).toEqual([later("pool closed", "second")]);
  });

  test("logs once the error of a later service whose stop returns its done", async () => {
    const host = hostWith();
    const broken = new Error("broken");
    const first = obedientService("first");
    const second = testService("second");
    second.ready();
    second.stop = () => {
      second.finishing.reject(new Error("stuck"));
      return second.done;
    };
    host.add(first);
    host.add(second);
    const run = running(host);
    await settle();

    first.finishing.reject(broken);
    await settle();

    expect(run).toEqual({ outcome: "rejected", error: broken });
    expect(logged()).toEqual([later("stuck", "second")]);
  });

  test("on a rejected start neither stops that service nor waits for it, and starts no other", async () => {
    const host = hostWith();
    const broken = new Error("port taken");
    const refused = testService("refused", calls);
    host.add(obedientService("first", calls));
    host.add(refused);
    host.add(obedientService("never", calls));
    const run = running(host);
    await settle();

    refused.starting.reject(broken);
    await settle();

    expect(calls).toEqual(["start first", "start refused", "stop first"]);
    expect(run).toEqual({ outcome: "rejected", error: broken });
    expectNothingLeft();
  });

  test("reports a done that rejected before run, and starts nothing", async () => {
    const host = hostWith();
    const broken = new Error("early");
    const failed = testService("failed", calls);
    host.add(obedientService("first", calls));
    host.add(failed);
    failed.finishing.reject(broken);
    await settle();

    const run = running(host);
    await settle();

    expect(run).toEqual({ outcome: "rejected", error: broken });
    expect(calls).toEqual([]);
    expectNothingLeft();
  });

  test("on a done that rejects before its service's turn stops the pending start before it", async () => {
    const host = hostWith();
    const broken = new Error("early");
    const pending = testService("pending", calls);
    const failed = testService("failed", calls);
    host.add(pending);
    host.add(failed);
    const run = running(host);
    await settle();

    failed.finishing.reject(broken);
    await settle();
    expect(calls).toEqual(["start pending", "stop pending"]);
    pending.drain();
    await settle();

    expect(run).toEqual({ outcome: "rejected", error: broken });
  });

  test("turns a start and a stop that throw into failures", async () => {
    const host = hostWith();
    const startError = new Error("start threw");
    const stopError = new Error("stop threw");
    const first = obedientService("first");
    first.stop = () => {
      first.finishing.resolve();
      throw stopError;
    };
    const second = obedientService("second");
    second.start = () => {
      throw startError;
    };
    host.add(first);
    host.add(second);

    const run = running(host);
    await settle();

    expect(run).toEqual({ outcome: "rejected", error: startError });
    expect(logged()).toEqual([later("stop threw", "first")]);
  });

  test("goes on after a stop that rejects, once its service is done, and rejects with that error", async () => {
    const host = hostWith();
    const broken = new Error("stuck");
    const stubborn = testService("stubborn", calls);
    stubborn.ready();
    host.add(obedientService("first", calls));
    host.add(stubborn);
    const run = running(host);
    await settle();

    signals.send("SIGTERM");
    stubborn.stopping.reject(broken);
    await settle();
    expect(calls.slice(2)).toEqual(["stop stubborn"]);
    stubborn.finishing.resolve();
    await settle();

    expect(calls.slice(2)).toEqual(["stop stubborn", "stop first"]);
    expect(run).toEqual({ outcome: "rejected", error: broken });
  });

  test("rejects when a service fails after a signal, and logs each later failure before the flush", async () => {
    const seen: number[] = [];
    const flushing: Sink = Object.assign(createTestSink(), {
      write: sink.write,
      flush: async () => void seen.push(sink.records.length),
    });
    const host = hostWith({ logging: (builder) => builder.addSink(flushing) });
    const first = testService("first");
    const second = testService("second");
    for (const service of [first, second]) {
      service.ready();
      host.add(service);
    }
    const run = running(host);
    await settle();

    signals.send("SIGTERM");
    second.finishing.reject(new Error("one"));
    second.stopping.reject(new Error("two"));
    await settle();
    first.finishing.reject(new Error("three"));
    first.stopping.resolve();
    await settle();

    expect(run).toMatchObject({ outcome: "rejected", error: { message: "one" } });
    expect(logged()).toEqual([later("two", "second"), later("three", "first")]);
    expect(sink.records[0]?.execution_context.id).toBe(host.executionContext().id);
    expect(seen).toEqual([2]);
  });
});

describe("a pending start", () => {
  test("is stopped on a signal without waiting for it, and its rejection is then no failure", async () => {
    const host = hostWith();
    const pending = testService("pending", calls);
    host.add(obedientService("first", calls));
    host.add(pending);
    host.add(obedientService("never", calls));
    const run = running(host);
    await settle();

    signals.send("SIGTERM");
    await settle();
    expect(calls).toEqual(["start first", "start pending", "stop pending"]);

    pending.starting.reject(new Error("aborted"));
    pending.drain();
    await settle();

    expect(calls.slice(3)).toEqual(["stop first"]);
    expect(run.outcome).toBe("resolved");
    expect(sink.records).toEqual([]);
    expectNothingLeft();
  });

  test("may stay pending, or resolve after the stop", async () => {
    for (const resolves of [true, false]) {
      resetRealm();
      const host = hostWith();
      const pending = testService("pending");
      host.add(pending);
      host.add(obedientService("never", calls));
      const run = running(host);
      await settle();

      signals.send("SIGTERM");
      await settle();
      if (resolves) {
        pending.ready();
      }
      pending.drain();
      await settle();

      expect(run.outcome).toBe("resolved");
      expect(calls).toEqual([]);
    }
  });

  test("is stopped when its own done rejects", async () => {
    const host = hostWith();
    const broken = new Error("broken");
    const pending = testService("pending", calls);
    host.add(pending);
    const run = running(host);
    await settle();

    pending.finishing.reject(broken);
    await settle();
    expect(calls).toEqual(["start pending", "stop pending"]);
    expect(run.outcome).toBe("pending");
    pending.stopping.resolve();
    await settle();

    expect(run).toEqual({ outcome: "rejected", error: broken });
  });

  test("is stopped and waited for though its done has resolved", async () => {
    const host = hostWith();
    const pending = testService("pending", calls);
    host.add(pending);
    const run = running(host);
    pending.finishing.resolve();
    await settle();
    expect(run.outcome).toBe("pending");

    signals.send("SIGTERM");
    await settle();
    expect(calls).toEqual(["start pending", "stop pending"]);
    expect(run.outcome).toBe("pending");
    pending.stopping.resolve();
    await settle();

    expect(run.outcome).toBe("resolved");
  });
});

describe("a forced stop", () => {
  test("follows the end of one grace period, 10 seconds from the start of the shutdown", async () => {
    const host = hostWith();
    const first = testService("first", calls);
    const second = testService("second", calls);
    const third = testService("third", calls);
    for (const service of [first, second, third]) {
      service.ready();
      host.add(service);
    }
    const run = running(host);
    await settle();
    await time.advance(60_000);
    calls.length = 0;

    signals.send("SIGTERM");
    await settle();
    await time.advance(6_000);
    third.drain();
    await settle();
    expect(calls).toEqual(["stop third", "stop second"]);
    await time.advance(3_999);
    expect(second.forced?.aborted).toBe(false);
    expect(run.outcome).toBe("pending");

    const abortedAtCall: (boolean | undefined)[] = [];
    vi.spyOn(first, "stop").mockImplementation(async (forced) => void abortedAtCall.push(forced.aborted));
    await time.advance(1);
    await settle();

    expect(second.forced?.aborted).toBe(true);
    expect(abortedAtCall).toEqual([true]);
    expect(run.outcome).toBe("rejected");
    expect(codeOf(run.error)).toBe("host.grace-expired");
    expectNothingLeft();
  });

  test("uses the grace period given", async () => {
    const host = hostWith({ gracePeriodMs: 50 });
    const stuck = testService("stuck");
    stuck.ready();
    host.add(stuck);
    const run = running(host);
    await settle();
    signals.send("SIGINT");
    signals.send("SIGINT");
    await settle();
    stuck.stopping.resolve();
    await time.advance(49);
    expect(run.outcome).toBe("pending");

    await time.advance(1);
    await settle();

    expect(codeOf(run.error)).toBe("host.grace-expired");
    expectNothingLeft();
  });

  test.each([
    ["SIGINT", "SIGINT"],
    ["SIGINT", "SIGTERM"],
    ["SIGTERM", "SIGINT"],
  ] as const)("does not follow a %s repeated as %s within half a second", async (first, repeat) => {
    const host = hostWith();
    const draining = testService("draining", calls);
    draining.ready();
    host.add(draining);
    const run = running(host);
    await settle();

    signals.send(first);
    signals.send(repeat);
    await time.advance(REPEAT_WINDOW_MS - 1);
    signals.send(repeat);
    await settle();
    expect(calls).toEqual(["start draining", "stop draining"]);
    expect(draining.forced?.aborted).toBe(false);

    draining.drain();
    await settle();
    expect(run.outcome).toBe("resolved");
    expect(draining.forced?.aborted).toBe(false);
    expect(sink.records).toEqual([]);
    expectNothingLeft();
  });

  test("follows a signal half a second after the first, whatever was repeated in between", async () => {
    const host = hostWith();
    const stuck = testService("stuck");
    stuck.ready();
    host.add(stuck);
    const run = running(host);
    await settle();

    signals.send("SIGINT");
    await time.advance(REPEAT_WINDOW_MS - 1);
    signals.send("SIGINT");
    await time.advance(1);
    expect(stuck.forced?.aborted).toBe(false);
    signals.send("SIGINT");
    await settle();

    expect(stuck.forced?.aborted).toBe(true);
    expect(codeOf(run.error)).toBe("host.interrupted");
    expectNothingLeft();
  });

  test("follows a second signal of either kind, and logs what the services reject with afterwards", async () => {
    const host = hostWith();
    const first = testService("first", calls);
    const pending = testService("pending", calls);
    first.ready();
    host.add(first);
    host.add(pending);
    const run = running(host);
    await settle();

    signals.send("SIGTERM");
    await settle();
    pending.forced?.addEventListener("abort", () => pending.stopping.reject(new Error("cut off")));
    await time.advance(REPEAT_WINDOW_MS);
    signals.send("SIGINT");
    await settle();

    expect(calls.slice(2)).toEqual(["stop pending", "stop first"]);
    expect(first.forced?.aborted).toBe(true);
    expect(codeOf(run.error)).toBe("host.interrupted");
    expectNothingLeft();

    pending.starting.reject(new Error("aborted"));
    pending.finishing.reject(new Error("late done"));
    first.stopping.reject(new Error("late stop"));
    await settle();
    expect(logged()).toEqual([later("cut off", "pending"), later("late done", "pending"), later("late stop", "first")]);
  });

  test("rejects with the failure that came first, and logs how it was forced", async () => {
    const host = hostWith();
    const broken = new Error("broken");
    const stuck = testService("stuck");
    stuck.ready();
    host.add(stuck);
    const run = running(host);
    await settle();
    stuck.finishing.reject(broken);
    await settle();

    await time.advance(10_000);
    await settle();

    expect(run).toEqual({ outcome: "rejected", error: broken });
    expect(logged()).toEqual([later("Not every service had stopped within 10000 ms.")]);
  });

  test("takes the second signal, not the first, of a shutdown that a failure began", async () => {
    const host = hostWith();
    const broken = new Error("broken");
    const stuck = testService("stuck");
    stuck.ready();
    host.add(stuck);
    const run = running(host);
    await settle();
    stuck.finishing.reject(broken);
    await time.advance(REPEAT_WINDOW_MS);

    signals.send("SIGTERM");
    signals.send("SIGTERM");
    await settle();
    expect(run.outcome).toBe("pending");
    expect(stuck.forced?.aborted).toBe(false);

    await time.advance(REPEAT_WINDOW_MS);
    signals.send("SIGTERM");
    await settle();
    expect(stuck.forced?.aborted).toBe(true);
    expect(run).toEqual({ outcome: "rejected", error: broken });
  });

  test("happens once, however many signals follow", async () => {
    const flushed = deferred();
    const host = hostWith({ logging: (builder) => builder.addSink(Object.assign(sink, { flush: () => flushed.promise })) });
    const stuck = testService("stuck");
    stuck.ready();
    host.add(stuck);
    const run = running(host);
    await settle();

    signals.send("SIGINT");
    await time.advance(REPEAT_WINDOW_MS);
    for (let sent = 0; sent < 3; sent += 1) {
      signals.send("SIGINT");
      await settle();
    }
    flushed.resolve();
    await settle();

    expect(codeOf(run.error)).toBe("host.interrupted");
    expect(sink.records).toEqual([]);
  });
});

describe("the flush", () => {
  /** A host with one service that has finished, whose sinks flush with `flushes`. */
  function finishedHost(...flushes: (() => Promise<unknown>)[]) {
    const service = obedientService("only");
    service.finishing.resolve();
    const host = hostWith({
      args: ["--log-format=json"],
      logging: (builder) => {
        for (const flush of flushes) {
          builder.addSink(Object.assign(recordingSink(), { flush }));
        }
      },
    });
    host.add(service);
    return host;
  }

  test("reaches a sink added in a chained call, which stays open", async () => {
    const inner = createTestSink();
    const batching = createBatchingSink(inner, { scheduler: time.scheduler });
    const host = hostWith({ logging: (builder) => builder.addLevels({ app: "debug" }).addSink(recordingSink()).addSink(batching) });
    const service = obedientService("only");
    host.add(service);
    const run = running(host);
    host.logger("app").debug(host.executionContext(), "last words");
    expect(inner.records).toEqual([]);
    service.finishing.resolve();
    await settle();

    expect(run.outcome).toBe("resolved");
    expect(inner.records.map(({ message }) => message)).toEqual(["last words"]);

    host.logger("app").info(host.executionContext(), "afterwards");
    await batching.flush();
    expect(inner.records).toHaveLength(2);
    expect(time.pendingSleeps).toBe(0);
  });

  test("comes before the run settles, with the listeners in place and signals ignored", async () => {
    const flushed = deferred();
    const run = running(finishedHost(() => flushed.promise));
    await settle();
    expect(signals.listening).toEqual(["SIGINT", "SIGTERM"]);

    signals.send("SIGTERM");
    signals.send("SIGTERM");
    await settle();
    expect(run.outcome).toBe("pending");

    flushed.resolve();
    await settle();
    expect(run.outcome).toBe("resolved");
    expectNothingLeft();
  });

  test("is reported on the console as a log record when it fails, and changes nothing", async () => {
    const calls = captureErrors();
    const cause = Object.assign(new Error("refused"), { headers: { authorization: "Bearer inner" }, attempt: 3 });
    const broken = Object.assign(new Error("offline", { cause }), { code: "ECONNRESET", token: "Bearer outer", host: "collector" });
    const other = vi.fn(async () => true);
    const run = running(
      finishedHost(
        () => Promise.reject(broken),
        () => {
          throw new Error("threw");
        },
        async () => false,
        other,
      ),
    );
    await settle();

    expect(run.outcome).toBe("resolved");
    expect(other).toHaveBeenCalledTimes(1);
    const records = calls.map((call) => JSON.parse(call[1] as string));
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(record).toMatchObject({ level: "error", category: "vipengele.host" });
    }
    expect(records.find(({ error }) => error?.message === "offline")).toMatchObject({
      message: "A log sink failed to flush.",
      error: {
        type: "Error",
        code: "ECONNRESET",
        stack: expect.any(String),
        cause: { type: "Error", message: "refused", stack: expect.any(String) },
      },
    });
    expect(records.find(({ error }) => error?.message === "threw")).toMatchObject({ message: "A log sink failed to flush." });
    expect(records.find(({ error }) => error === undefined)).toMatchObject({
      message: "A log sink did not flush every record within 2000 ms.",
    });
    for (const kept of ["Bearer", "collector", "attempt"]) {
      expect(JSON.stringify(calls)).not.toContain(kept);
    }
  });

  /** Runs a host whose one flushable sink rejects with `thrown`, and gives what the console was sent. */
  async function printedFor(thrown: unknown, { logging, ...options }: Partial<HostOptions<Settings>> = {}): Promise<string[]> {
    const calls = captureErrors();
    const failing = Object.assign(recordingSink(), { flush: () => Promise.reject(thrown) });
    const service = obedientService("only");
    service.finishing.resolve();
    const host = hostWith({
      args: ["--log-format=json"],
      logging: (builder, input) => {
        logging?.(builder, input);
        builder.addSink(failing);
      },
      ...options,
    });
    host.add(service);
    const run = running(host);
    await settle();

    expect(run).toEqual({ outcome: "resolved" });
    expect(failing.messages).toEqual([]);
    expectNothingLeft();
    return calls.map((call) => call[1] as string);
  }

  test("is reported whatever level the application logs at", async () => {
    expect(await printedFor(new Error("offline"), { env: { VPG_LOG: "*:off" } })).toHaveLength(1);
  });

  const customerRef = contextKey<string>("customerRef");
  const initialise = (root: ExecutionContext) => root.set(customerRef, "root-ref");
  const customer = () =>
    Object.assign(
      new AggregateError([Object.assign(new Error("first"), { customerRef: "entry-ref" }), { customerRef: "plain-ref" }], "offline", {
        cause: Object.assign(new Error("refused"), { customerRef: "inner-ref" }),
      }),
      { code: "E_FLUSH", customerRef: "outer-ref" },
    );

  test("is reported without the values under the application's keys when it wraps the console sink", async () => {
    const calls = captureErrors();
    const service = obedientService("only");
    service.finishing.resolve();
    const host = hostWith({
      args: ["--log-format=json"],
      initialise,
      logging: (builder, { consoleSink }) => {
        builder
          .addSink(createBatchingSink(consoleSink, { scheduler: time.scheduler }), {
            processors: [redactionProcessor({ keys: ["customerRef"] })],
          })
          .addSink(Object.assign(recordingSink(), { flush: async () => false }))
          .addSink(Object.assign(recordingSink(), { flush: () => Promise.reject(customer()) }));
      },
    });
    host.add(service);
    const run = running(host);
    await settle();

    expect(run.outcome).toBe("resolved");
    expect(calls.map((call) => JSON.parse(call[1] as string).message).sort()).toEqual([
      "A log sink did not flush every record within 2000 ms.",
      "A log sink failed to flush.",
    ]);
    expect(JSON.stringify(calls)).not.toMatch(/customerRef|-ref/);
  });

  test.each<[string, HostOptions<Settings>["logging"]]>([
    ["registers no console sink", (builder) => builder.addSink(recordingSink())],
    [
      "masks the key for its own sink alone",
      (b) => b.addSink(recordingSink(), { processors: [redactionProcessor({ keys: ["customerRef"] })] }),
    ],
    ["switched redaction off", (builder) => builder.redaction(null)],
    ["drops every record in a processor", (builder) => builder.addProcessor(() => null)],
    [
      "has a processor that throws",
      (builder, { consoleSink }) =>
        builder.addSink(consoleSink, {
          processors: [
            () => {
              throw new Error("broken processor");
            },
          ],
        }),
    ],
  ])("is reported with the chain's messages and no property when the application %s", async (_what, logging) => {
    const [line = "", ...others] = await printedFor(customer(), { logging, initialise });

    expect(others).toEqual([]);
    expect(JSON.parse(line)).toMatchObject({
      message: "A log sink failed to flush.",
      attributes: {},
      error: {
        type: "AggregateError",
        message: "offline",
        code: "E_FLUSH",
        cause: { message: "refused" },
        errors: [{ message: "first" }, { message: "a thrown value whose content is not shown" }],
      },
    });
    expect(line).not.toMatch(/customerRef|-ref/);
  });

  test.each<[string, unknown]>([
    ["an object", { status: 503, customerRef: "plain-ref" }],
    ["an array", ["plain-ref"]],
    ["a string", "plain-ref"],
    ["a URL", new URL("https://collector.example/v1/logs?token=abc")],
    ["an object whose toJSON returns a string", { toJSON: () => "plain-ref" }],
    ["JSON text after a byte order mark", '\ufeff {"customerRef":"plain-ref"}'],
    ["JSON text nested too deep to redact", "[".repeat(4_000) + "]".repeat(4_000)],
    ["JSON text too long to be read whole", "[".repeat(100_000) + "]".repeat(100_000)],
  ])("is reported without the content of a rejection that is %s", async (_what, thrown) => {
    const [line = ""] = await printedFor(thrown);

    expect(JSON.parse(line).error).toEqual({ type: "Error", message: "a thrown value whose content is not shown", synthetic: true });
  });

  test("is reported without the content of a URL that is the cause of an error", async () => {
    const cause = new URL("https://collector.example/v1/logs?token=abc");

    const [line = ""] = await printedFor(new Error("collector refused", { cause }));

    expect(JSON.parse(line).error).toMatchObject({
      message: "collector refused",
      cause: { message: "a thrown value whose content is not shown" },
    });
    expect(line).not.toContain("collector.example");
  });

  test("shows a backslash before an n as it is", async () => {
    const [text = ""] = await printedFor(new Error("cannot load C:\\node_modules\\new"), { args: ["--log-format=text"] });

    expect(text).toContain("C:\\node_modules\\new");
  });

  test("shows control characters escaped and later lines indented as text", async () => {
    const forged = "2026-01-01T00:00:00.000Z INFO  app all is well";
    const error = Object.assign(new Error(`offline\u001b[2J\r\n${forged}`), { stack: `Error: offline\u001b[2J\r\n${forged}\n    at run` });

    const [text = ""] = await printedFor(error, { args: ["--log-format=text"] });

    expect(text).toContain("\\u001b[2J");
    expect(text).toContain("\\u000d");
    expect(text).not.toContain("\u001b[2J");
    expect(text).not.toContain("\r");
    expect(text).toContain(forged);
    for (const line of text.split("\n").slice(1)) {
      expect(line).toMatch(/^ {2}/);
    }
  });

  test("ends after 2 seconds for all sinks together, a rejection after that being handled", async () => {
    const calls = captureErrors();
    const never = deferred();
    const run = running(
      finishedHost(
        () => never.promise,
        () => never.promise,
      ),
    );
    await settle();
    await time.advance(1_999);
    expect(run.outcome).toBe("pending");

    await time.advance(1);
    await settle();

    expect(run.outcome).toBe("resolved");
    expect(calls).toHaveLength(2);
    never.reject(new Error("late"));
    await settle();
    expect(calls).toHaveLength(2);
    expectNothingLeft();
  });

  test("comes before a rejection too, and a first failure during it is the outcome", async () => {
    const flushed = deferred();
    const host = hostWith({ logging: (builder) => builder.addSink(Object.assign(sink, { flush: () => flushed.promise })) });
    const pending = testService("pending");
    const never = testService("never");
    host.add(pending);
    host.add(never);
    const run = running(host);
    await settle();
    signals.send("SIGTERM");
    pending.drain();
    await settle();

    const broken = new Error("during the flush");
    never.finishing.reject(broken);
    await settle();
    expect(run.outcome).toBe("pending");
    flushed.resolve();
    await settle();

    expect(run).toEqual({ outcome: "rejected", error: broken });
  });
});

describe("the grace period", () => {
  test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31])("refuses %s before anything is set up", (gracePeriodMs) => {
    const create = () => Host.create({ envPrefix: "APP", env: {}, args: [], defaults: {}, gracePeriodMs });

    expect(thrownBy(create)).toBeInstanceOf(RangeError);
    expect(hostWith().executionContext()).toBeDefined();
  });
});

describe("in any order of events", () => {
  type Event = "start" | "done" | "signal" | "second signal" | "grace";

  function ordersOf(events: readonly Event[]): Event[][] {
    if (events.length === 0) {
      return [[]];
    }
    return events.flatMap((event) => ordersOf(events.filter((other) => other !== event)).map((rest) => [event, ...rest]));
  }

  // The first signal sent is the first one, whatever its name. It arrives twice, as under `npm run`.
  const orders = ordersOf(["start", "done", "signal", "second signal", "grace"]).filter(
    (order) => order.indexOf("signal") < order.indexOf("second signal"),
  );
  const settlements = ["resolve", "reject"] as const;
  const startError = new Error("start");
  const doneError = new Error("done");

  test.each(
    settlements.flatMap((start) =>
      settlements.flatMap((done) => (["resolves", "rejects", "hangs"] as const).map((stop) => ({ start, done, stop }))),
    ),
  )(
    "a run settles and leaves nothing: start $start, done $done, stop $stop",
    async ({ start, done, stop }) => {
      for (const order of orders) {
        resetRealm();
        time = createManualTime();
        signals = testSignals();
        calls = [];
        const host = hostWith();
        const subject = testService("subject", calls);
        if (stop === "resolves") {
          subject.stopping.resolve();
        } else if (stop === "rejects") {
          subject.stopping.promise.catch(() => {});
          subject.stopping.reject(new Error("stop"));
        }
        host.add(obedientService("before", calls));
        host.add(subject);
        host.add(obedientService("after", calls));
        const run = running(host);
        await settle();

        const send: Record<Event, () => unknown> = {
          start: () => subject.starting[start](startError),
          done: () => subject.finishing[done](doneError),
          signal() {
            signals.send("SIGINT");
            signals.send("SIGTERM");
          },
          async "second signal"() {
            await time.advance(REPEAT_WINDOW_MS);
            signals.send("SIGTERM");
          },
          grace: () => time.advance(10_000),
        };
        for (const event of order) {
          await send[event]();
          await settle();
        }

        const label = order.join(", ");
        const began = order.find(
          (event) => event === "signal" || (event === "start" && start === "reject") || (event === "done" && done === "reject"),
        );
        const startedAfter = start === "resolve" && order.indexOf("start") < order.indexOf(began as Event);
        expect(run.outcome, label).not.toBe("pending");
        expect(calls.includes("start after"), label).toBe(startedAfter);
        expect(calls.includes("stop after"), label).toBe(startedAfter);
        expect(
          calls.filter((call) => call === "stop before"),
          label,
        ).toHaveLength(1);
        if (began !== "signal") {
          expect(run.error, label).toBe(began === "start" ? startError : doneError);
        }
        expect(signals.listening, label).toEqual([]);
        expect(time.pendingSleeps, label).toBe(0);
      }
    },
    30_000,
  );
});
