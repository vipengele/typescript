import type { Scheduler } from "@vipengele/ts-core-common";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthCheck, RegisteredHealthCheck } from "../builder";
import { createHealthStage, type HealthOptions, type HealthRequest } from "./health";

const sink = createTestSink();
const logger = Logging.createProvider((b) => b.ignoreEnvironment().addSink(sink).redaction(null)).logger("test");

const pass: HealthCheck = () => {};
const fail: HealthCheck = async () => {
  throw new Error("no connection");
};
const hang: HealthCheck = () => new Promise<void>(() => {});

type Checks = Readonly<Record<string, HealthCheck | RegisteredHealthCheck>>;
type Time = Pick<HealthOptions, "clock" | "scheduler">;

const registered = (checks: Checks) =>
  new Map(Object.entries(checks).map(([name, check]) => [name, typeof check === "function" ? { check, reuseMs: 1000 } : check]));

/** The health stage of one server, asked for `/readyz` by a GET unless told otherwise. */
function stageOf(liveness: Checks, readiness: Checks, time: Time = {}) {
  const stage = createHealthStage({ liveness: registered(liveness), readiness: registered(readiness), logger, ...time });
  return (overrides: Partial<HealthRequest> = {}) =>
    stage({ context: ExecutionContext.root(), path: "/readyz", method: "GET", ...overrides });
}

/** Asks a server of its own, so no request before it has run a check. */
const ask = ({ clock, scheduler, ...request }: Partial<HealthRequest> & Time, liveness: Checks = {}, readiness: Checks = {}) =>
  stageOf(liveness, readiness, { ...(clock && { clock }), ...(scheduler && { scheduler }) })(request);

const failures = () => sink.records.map(({ level, message, attributes, error }) => [level, message, attributes.check, error?.message]);

describe("createHealthStage", () => {
  beforeEach(() => {
    sink.clear();
  });

  it.each([
    ["/livez", {}, {}, 200, "ok\n"],
    ["/readyz", {}, {}, 200, "ok\n"],
    ["/livez", { a: pass }, { b: fail }, 200, "ok\n"],
    ["/readyz", { a: pass }, { b: fail }, 503, "unready\n"],
    ["/livez", { a: fail }, { b: pass }, 503, "down\n"],
    ["/readyz", { a: fail }, { b: pass }, 503, "down\n"],
    ["/readyz", { a: fail }, { b: fail }, 503, "down\n"],
  ])("answers %s with the word for %o and %o", async (path, liveness, readiness, status, body) => {
    const response = await ask({ path }, liveness, readiness);

    expect([response.status, await response.text()]).toEqual([status, body]);
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "no-store",
      "content-length": String(body.length),
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
    });
  });

  it("answers HEAD as GET", async () => {
    const response = await ask({ method: "HEAD" });

    expect([response.status, response.headers.get("Content-Length")]).toEqual([200, "3"]);
  });

  it.each(["POST", "OPTIONS", "DELETE"])("refuses %s with a plain 405 and runs no check", async (method) => {
    const response = await ask({ method }, { a: fail });

    expect([response.status, await response.text()]).toEqual([405, "Method Not Allowed\n"]);
    expect(Object.fromEntries(response.headers)).toEqual({
      allow: "GET, HEAD",
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "x-content-type-options": "nosniff",
    });
    expect(sink.records).toEqual([]);
  });

  it("logs the name and error of a check that throws or rejects, and neither in the response", async () => {
    const throws: HealthCheck = () => {
      throw new Error("broken");
    };

    const response = await ask({}, {}, { db: fail, queue: throws });

    expect(await response.text()).toBe("unready\n");
    expect(failures()).toEqual(
      expect.arrayContaining([
        ["warn", "health check failed", "db", "no connection"],
        ["warn", "health check failed", "queue", "broken"],
      ]),
    );
    expect(sink.records).toHaveLength(2);
  });

  it("gives each check the context of the request, and runs them in parallel", async () => {
    const context = ExecutionContext.root().continueFrom({}, "http.health");
    const seen: ExecutionContext[] = [];
    let release = () => {};
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const meet: HealthCheck = async (ctx) => {
      seen.push(ctx);
      if (seen.length === 2) {
        release();
      }
      await both;
    };

    const response = await ask({ context }, { a: meet }, { b: meet });

    expect(response.status).toBe(200);
    expect(seen).toEqual([context, context]);
  });

  it("fails a check that has not settled after 2 seconds", async () => {
    const time = createManualTime();
    let answered = false;
    const answer = ask(time, { stuck: hang }).then((response) => {
      answered = true;
      return response;
    });

    await time.advance(1999);
    expect(answered).toBe(false);
    await time.advance(1);

    expect(await (await answer).text()).toBe("down\n");
    expect(failures()).toEqual([["warn", "health check failed", "stuck", "the health check timed out after 2000 ms"]]);
  });

  it("ignores a rejection that comes after the limit", async () => {
    const time = createManualTime();
    let reject = (_: Error) => {};
    const late: HealthCheck = () =>
      new Promise<void>((_, rejected) => {
        reject = rejected;
      });
    const answer = ask(time, {}, { late });

    await time.advance(2000);
    reject(new Error("too late"));

    expect((await answer).status).toBe(503);
    expect(sink.records).toHaveLength(1);
  });

  it("clears the timer of a check that settles", async () => {
    const time = createManualTime();

    await ask(time, { a: pass }, { b: fail });

    expect(time.pendingSleeps).toBe(0);
  });

  it("aborts the signal of a check that times out, and not before", async () => {
    const time = createManualTime();
    let signal: AbortSignal | undefined;
    const answer = ask(
      time,
      {},
      {
        stuck: (_: ExecutionContext, given: AbortSignal) => {
          signal = given;
          return hang(_, given);
        },
      },
    );

    await time.advance(1999);
    expect(signal?.aborted).toBe(false);
    await time.advance(1);
    await answer;

    expect(signal?.aborted).toBe(true);
  });

  it("runs a check once for overlapping probes, which all get its outcome", async () => {
    const time = createManualTime();
    const db = vi.fn(async () => {
      await time.scheduler.sleep(120);
      throw new Error("no connection");
    });
    const probe = stageOf({}, { db }, time);
    const first = ExecutionContext.root().continueFrom({}, "http.health");

    const answers = [probe({ context: first }), ...Array.from({ length: 19 }, () => probe())];
    await time.advance(150);
    const bodies = await Promise.all((await Promise.all(answers)).map((response) => response.text()));

    expect(bodies).toEqual(Array(20).fill("unready\n"));
    expect(db).toHaveBeenCalledTimes(1);
    expect(failures()).toEqual([["warn", "health check failed", "db", "no connection"]]);
    expect(sink.records[0]?.execution_context.id).toBe(first.id);
  });

  it("runs a liveness check once for /livez and /readyz together", async () => {
    const time = createManualTime();
    const disk = vi.fn(() => time.scheduler.sleep(10));
    const probe = stageOf({ disk }, {}, time);

    const answers = [probe({ path: "/livez" }), probe({ path: "/readyz" })];
    await time.advance(50);

    expect((await Promise.all(answers)).map(({ status }) => status)).toEqual([200, 200]);
    expect(disk).toHaveBeenCalledTimes(1);
  });

  it("runs a check once when it asks for the health of its own server", async () => {
    const time = createManualTime();
    let nested: Promise<Response> | undefined;
    const curious = vi.fn(() => {
      nested = probe();
    });
    const probe = stageOf({}, { curious }, time);

    expect((await probe()).status).toBe(200);
    await time.advance(50);

    expect((await nested)?.status).toBe(200);
    expect(curious).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["pass", pass, 200],
    ["failure", fail, 503],
  ])("reuses a %s until the reuse time has passed since it settled", async (_, outcome, status) => {
    const time = createManualTime();
    const check = vi.fn(async (ctx: ExecutionContext, signal: AbortSignal) => {
      await time.scheduler.sleep(300);
      await outcome(ctx, signal);
    });
    const probe = stageOf({}, { db: { check, reuseMs: 500 } }, time);

    const first = probe();
    await time.advance(300);
    expect((await first).status).toBe(status);

    await time.advance(499);
    expect((await probe()).status).toBe(status);
    expect(check).toHaveBeenCalledTimes(1);

    await time.advance(1);
    const second = probe();
    expect(check).toHaveBeenCalledTimes(2);
    await time.advance(300);
    expect((await second).status).toBe(status);
  });

  it("runs each check at the rate of its own reuse time", async () => {
    const time = createManualTime();
    const often = vi.fn(pass);
    const seldom = vi.fn(pass);
    const probe = stageOf({ often: { check: often, reuseMs: 100 } }, { seldom: { check: seldom, reuseMs: 1000 } }, time);

    for (let i = 0; i < 11; i += 1) {
      await probe();
      await time.advance(100);
    }

    expect([often.mock.calls.length, seldom.mock.calls.length]).toEqual([11, 2]);
  });

  it("gives a probe that waited the outcome of that run, however short the reuse time", async () => {
    const time = createManualTime();
    const check = vi.fn(() => time.scheduler.sleep(10));
    const probe = stageOf({}, { db: { check, reuseMs: 1 } }, time);

    const answers = [probe(), probe()];
    await time.advance(50);

    expect((await Promise.all(answers)).map(({ status }) => status)).toEqual([200, 200]);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("polls every check a probe waits for on one timer, and shares it with no other probe", async () => {
    const time = createManualTime();
    const after = (ms: number, outcome: HealthCheck): HealthCheck => {
      return async (ctx, signal) => {
        await time.scheduler.sleep(ms);
        await outcome(ctx, signal);
      };
    };
    const probe = stageOf({ a: after(60, pass), b: after(120, pass) }, { c: after(180, fail), d: after(240, pass) }, time);

    const answers = [probe()];
    const running = time.pendingSleeps;
    answers.push(probe());
    expect(time.pendingSleeps).toBe(running + 1);
    answers.push(probe({ path: "/livez" }));
    expect(time.pendingSleeps).toBe(running + 2);
    await time.advance(50);
    expect(time.pendingSleeps).toBe(running + 2);
    await time.advance(200);

    const bodies = await Promise.all((await Promise.all(answers)).map((response) => response.text()));
    expect(bodies).toEqual(["unready\n", "unready\n", "ok\n"]);
    expect(time.pendingSleeps).toBe(0);
  });

  it("replaces a run that never settles by one run after 3 seconds, and ignores its late outcome", async () => {
    const time = createManualTime();
    // Stands for a host that stopped the first run: neither its check nor its time limit ends.
    let limits = 0;
    const scheduler: Scheduler = {
      sleep: (ms, signal) => {
        if (ms === 2000) {
          limits += 1;
          if (limits === 1) {
            return new Promise(() => {});
          }
        }
        return time.scheduler.sleep(ms, signal);
      },
    };
    let failLate = (_: Error) => {};
    const db = vi
      .fn(() => time.scheduler.sleep(120))
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            failLate = reject;
          }),
      );
    const probe = stageOf({}, { db }, { clock: time.clock, scheduler });

    const abandoned = probe();
    const waiting = Array.from({ length: 5 }, () => probe());
    await time.advance(2999);
    expect(db).toHaveBeenCalledTimes(1);
    await time.advance(1);
    expect(db).toHaveBeenCalledTimes(2);

    failLate(new Error("too late"));
    expect((await abandoned).status).toBe(503);
    await time.advance(150);

    expect((await Promise.all(waiting)).map(({ status }) => status)).toEqual(Array(5).fill(200));
    expect((await probe()).status).toBe(200);
    expect(db).toHaveBeenCalledTimes(2);
  });

  it("starts the next run once the outcome of one that timed out is out of use, though its check still works", async () => {
    const time = createManualTime();
    const db = vi.fn(pass).mockImplementationOnce(hang);
    const probe = stageOf({}, { db }, time);

    const first = probe();
    await time.advance(2000);
    expect((await first).status).toBe(503);
    await time.advance(999);
    expect((await probe()).status).toBe(503);
    await time.advance(1);

    expect((await probe()).status).toBe(200);
    expect(db).toHaveBeenCalledTimes(2);
  });

  it("gives each run to the waitUntil of the request that started it, and never one that rejects", async () => {
    const time = createManualTime();
    const probe = stageOf({ a: () => time.scheduler.sleep(10) }, { b: fail }, time);
    const starter = vi.fn();
    const waiter = vi.fn();

    const answers = [probe({ waitUntil: starter }), probe({ waitUntil: waiter })];
    await time.advance(50);
    await Promise.all(answers);
    await probe({ waitUntil: waiter });

    expect(starter).toHaveBeenCalledTimes(2);
    expect(await Promise.all(starter.mock.calls.map(([work]) => work))).toEqual([undefined, undefined]);
    expect(waiter).not.toHaveBeenCalled();
  });

  it("does not catch what waitUntil throws, and keeps the run", async () => {
    const check = vi.fn(pass);
    const probe = stageOf({}, { check });
    const waitUntil = () => {
      throw new Error("no more work");
    };

    await expect(probe({ waitUntil })).rejects.toThrow("no more work");

    expect((await probe()).status).toBe(200);
    expect(check).toHaveBeenCalledTimes(1);
  });
});
