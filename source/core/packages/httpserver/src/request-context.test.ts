import { ExecutionContext, requestIdKey, upstreamIdKey, upstreamServiceKey } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, it } from "vitest";
import { createRequestContext } from "./request-context";

const names = ["X-Correlation-Id", "X-Upstream-Id", "X-Upstream-Service", "X-Request-Id"] as const;

const of = (entries: [string, string][]) => createRequestContext(new Headers(entries), "test");

describe("createRequestContext", () => {
  it("continues what the caller sent of its own context", () => {
    const { context, requestId } = of(names.map((name) => [name, `in.${name}`]));

    expect([
      context.correlationId,
      context.get(upstreamIdKey),
      context.get(upstreamServiceKey),
      context.get(requestIdKey),
      requestId,
    ]).toEqual([...names.map((name) => `in.${name}`), "in.X-Request-Id"]);
    expect(context.chain).toEqual([ExecutionContext.root().id, "in.X-Upstream-Id", context.id]);
    expect(context.entryPoint).toBe("test");
  });

  it.each([
    ["absent", []],
    ["invalid", names.map((name): [string, string] => [name, "a b"])],
    ["empty", names.map((name): [string, string] => [name, ""])],
    ["too long", names.map((name): [string, string] => [name, "a".repeat(129)])],
    ["repeated", [...names, ...names].map((name): [string, string] => [name, "abc"])],
    ["comma-joined", names.map((name): [string, string] => [name, "abc,def"])],
  ])("makes its own where the headers are %s", (_, entries) => {
    const { context, requestId } = of(entries);

    expect(requestId).toMatch(/^[0-9a-f]{32}$/);
    expect(context.get(requestIdKey)).toBe(requestId);
    expect(context.correlationId).toMatch(/^[0-9a-f]{32}$/);
    expect([context.get(upstreamIdKey), context.get(upstreamServiceKey), context.chain.length]).toEqual([undefined, undefined, 2]);
  });
});
