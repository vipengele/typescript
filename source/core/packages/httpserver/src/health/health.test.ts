import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HealthCheck } from "../builder";
import { createHealth, type HealthOptions, type HealthRequest } from "./health";

const sink = createTestSink();
const logger = Logging.createProvider((b) => b.ignoreEnvironment().addSink(sink).redaction(null)).logger("test");

const pass: HealthCheck = () => {};
const fail: HealthCheck = async () => {
  throw new Error("no connection");
};
const hang: HealthCheck = () => new Promise<void>(() => {});

type Overrides = Partial<HealthRequest & Pick<HealthOptions, "clock" | "scheduler">>;

/** The health answers of a new server; every call asks that server. */
function serverOf({ clock, scheduler }: Overrides, liveness = {}, readiness = {}) {
  const health = createHealth({
    logger,
    clock,
    scheduler,
    liveness: new Map<string, HealthCheck>(Object.entries(liveness)),
    readiness: new Map<string, HealthCheck>(Object.entries(readiness)),
  });
  return ({ context = ExecutionContext.root(), path = "/readyz", method = "GET" }: Overrides = {}) => health({ context, path, method });
}

const ask = (overrides: Overrides, liveness = {}, readiness = {}) => serverOf(overrides, liveness, readiness)(overrides);

const failures = () => sink.records.map(({ level, message, attributes, error }) => [level, message, attributes.check, error?.message]);

describe("createHealth", () => {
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
    const answer = ask({ scheduler: time.scheduler }, { stuck: hang }).then((response) => {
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
    const answer = ask({ scheduler: time.scheduler }, {}, { late });

    await time.advance(2000);
    reject(new Error("too late"));

    expect((await answer).status).toBe(503);
    expect(sink.records).toHaveLength(1);
  });

  it("clears the timer of a check that settles", async () => {
    const time = createManualTime();

    await ask({ scheduler: time.scheduler }, { a: pass }, { b: fail });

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

  it("answers from a settled outcome for a second, then runs the check again", async () => {
    const time = createManualTime();
    const live = vi.fn(pass);
    const db = vi.fn(fail);
    const probe = serverOf(time, { live }, { db });
    await probe();

    await time.advance(999);
    const repeated = await probe();

    expect([repeated.status, await repeated.text()]).toEqual([503, "unready\n"]);
    expect((await probe({ path: "/livez" })).status).toBe(200);
    expect([live.mock.calls.length, db.mock.calls.length, sink.records.length]).toEqual([1, 1, 1]);

    await time.advance(1);
    await probe();

    expect([live.mock.calls.length, db.mock.calls.length, sink.records.length]).toEqual([2, 2, 2]);
  });

  it("keeps a timeout for a second from when it settled", async () => {
    const time = createManualTime();
    const stuck = vi.fn(hang);
    const probe = serverOf(time, {}, { stuck });
    const first = probe();
    await time.advance(2000);
    await first;

    await time.advance(999);

    expect((await probe()).status).toBe(503);
    expect(stuck).toHaveBeenCalledTimes(1);
    expect(sink.records).toHaveLength(1);
  });

  it("runs the check again when the clock has gone back", async () => {
    let now = 5000;
    const live = vi.fn(pass);
    const probe = serverOf({ clock: () => now }, { live });
    await probe();

    now = 4000;
    await probe();
    await probe();

    expect(live).toHaveBeenCalledTimes(2);
  });

  it("runs a hanging check once for requests that overlap, and once more after its outcome expired", async () => {
    const time = createManualTime();
    const stuck = vi.fn(hang);
    const probe = serverOf(time, {}, { stuck });

    for (const runs of [1, 2]) {
      const answers = Promise.all(Array.from({ length: 20 }, () => probe()));
      await time.advance(2050);

      expect((await answers).map(({ status }) => status)).toEqual(Array(20).fill(503));
      expect([stuck.mock.calls.length, sink.records.length]).toEqual([runs, runs]);
      expect(time.pendingSleeps).toBe(0);
      await time.advance(1000);
    }
  });

  it("answers a waiting request with the outcome of the run under way", async () => {
    const time = createManualTime();
    const slow = vi.fn<HealthCheck>(() => time.scheduler.sleep(120));
    const probe = serverOf(time, { slow });
    const answers = Promise.all([probe(), probe()]);

    await time.advance(150);

    expect((await answers).map(({ status }) => status)).toEqual([200, 200]);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it("replaces a run that never settles after 2 seconds, and keeps the newer outcome when it settles late", async () => {
    const time = createManualTime();
    // The time limit of the first run fires only when the test says so, as if its request had been ended.
    let expire = () => {};
    const sleep = vi.fn(time.scheduler.sleep).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          expire = resolve;
        }),
    );
    const db = vi.fn(pass).mockImplementationOnce(hang);
    const probe = serverOf({ clock: time.clock, scheduler: { sleep } }, {}, { db });
    const abandoned = probe();
    const waiting = Promise.all([probe(), probe()]);

    await time.advance(1999);
    expect(db).toHaveBeenCalledTimes(1);
    await time.advance(1);
    expect((await waiting).map(({ status }) => status)).toEqual([200, 200]);
    expect(db).toHaveBeenCalledTimes(2);

    expire();
    expect((await abandoned).status).toBe(503);
    expect((await probe()).status).toBe(200);
    expect(db).toHaveBeenCalledTimes(2);
  });

  it("leaves the claim of a newer run in place when the run it replaced settles", async () => {
    const time = createManualTime();
    let now = 5000;
    const db = vi.fn(hang).mockImplementationOnce(() => time.scheduler.sleep(100));
    const probe = serverOf({ clock: () => now, scheduler: time.scheduler }, {}, { db });
    const older = probe();
    // The clock went back, so the claim of the first run is ignored.
    now = 4000;
    const newer = probe();
    expect(db).toHaveBeenCalledTimes(2);

    await time.advance(100);
    expect((await older).status).toBe(200);
    const waiting = probe();
    await time.advance(2000);

    expect([(await newer).status, (await waiting).status]).toEqual([503, 503]);
    expect(db).toHaveBeenCalledTimes(2);
  });

  it("counts a check as failed after waiting 4 seconds on others", async () => {
    const time = createManualTime();
    const stuck = vi.fn(hang);
    // A clock that stands still never expires the claim, as a row of abandoned runs would not.
    const sleep: typeof time.scheduler.sleep = (ms, signal) => (ms === 2000 ? new Promise(() => {}) : time.scheduler.sleep(ms, signal));
    const probe = serverOf({ clock: () => 0, scheduler: { sleep } }, {}, { stuck });
    void probe();
    const settled = vi.fn();
    const waiting = probe().then(settled);

    await time.advance(3999);
    expect(settled).not.toHaveBeenCalled();
    await time.advance(1);
    await waiting;

    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: 503 }));
    expect(stuck).toHaveBeenCalledTimes(1);
  });

  it("shares no outcome between two servers", async () => {
    const time = createManualTime();
    const db = vi.fn(fail);

    await ask(time, {}, { db });
    await ask(time, {}, { db });

    expect(db).toHaveBeenCalledTimes(2);
  });
});
