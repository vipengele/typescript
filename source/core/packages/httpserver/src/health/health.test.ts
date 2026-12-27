import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { beforeEach, describe, expect, it } from "vitest";
import type { HealthCheck } from "../builder";
import { type HealthRequest, healthResponse } from "./health";

const sink = createTestSink();
const logger = Logging.createProvider((b) => b.ignoreEnvironment().addSink(sink).redaction(null)).logger("test");

const pass: HealthCheck = () => {};
const fail: HealthCheck = async () => {
  throw new Error("no connection");
};
const hang: HealthCheck = () => new Promise<void>(() => {});

function ask(overrides: Partial<Omit<HealthRequest, "liveness" | "readiness">>, liveness = {}, readiness = {}) {
  return healthResponse({
    context: ExecutionContext.root(),
    path: "/readyz",
    method: "GET",
    logger,
    ...overrides,
    liveness: new Map<string, HealthCheck>(Object.entries(liveness)),
    readiness: new Map<string, HealthCheck>(Object.entries(readiness)),
  });
}

const failures = () => sink.records.map(({ level, message, attributes, error }) => [level, message, attributes.check, error?.message]);

describe("healthResponse", () => {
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
      { scheduler: time.scheduler },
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
});
