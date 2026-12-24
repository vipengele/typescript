import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, test } from "vitest";
import { createLoggerProvider } from "./provider";
import type { BreadcrumbTrail, LogRecord } from "./record";

/** Yields to the macrotask queue, so the two units of work below take turns. */
const nextTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("records of concurrent units of work", () => {
  test("each carries its own context's attributes, fields and trail after interleaved awaits, through one Logger", async () => {
    const written: { record: LogRecord; trail: BreadcrumbTrail }[] = [];
    const provider = createLoggerProvider((b) =>
      b.addLevels({ "*": "info" }).addSink({ write: (record, _resource, trail) => written.push({ record, trail }) }),
    );
    const logger = provider.logger("a");
    const request = contextKey<string>("request");

    const serve = async (name: string): Promise<ExecutionContext> => {
      const context = ExecutionContext.root().newUnitOfWork(name);
      context.set(request, name);
      for (let step = 1; step <= 3; step++) {
        await nextTick();
        logger.info(context, name, { step });
      }
      return context;
    };
    const contexts = await Promise.all([serve("one"), serve("two")]);

    expect(written.map(({ record }) => record.message)).toEqual(["one", "two", "one", "two", "one", "two"]);
    for (const context of contexts) {
      const own = written.filter(({ record }) => record.message === context.entryPoint);
      expect(own.map(({ record }) => record.attributes)).toEqual([1, 2, 3].map((step) => ({ request: context.entryPoint, step })));
      for (const { record, trail } of own) {
        expect(record.execution_context).toEqual({ id: context.id, chain: context.chain.join(","), entry_point: context.entryPoint });
        expect(record.correlation_id).toBe(context.correlationId);
        expect(trail).toBe(context);
      }
    }
  });
});
