import { trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { expect, test } from "vitest";
import { runInSpan } from "./index";
import { registerTracing } from "./tracing.test-support";

registerTracing(new AsyncLocalStorageContextManager());

test("the span stays active across an await, apart from a concurrent one", async () => {
  const run = (name: string) =>
    runInSpan(ExecutionContext.root().newUnitOfWork(name), name, async (ctx) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(trace.getActiveSpan()).toBe(ctx.span);
    });

  await Promise.all([run("first"), run("second")]);

  expect(trace.getActiveSpan()).toBeUndefined();
});
