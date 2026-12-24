import { contextBreadcrumbs, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, it } from "vitest";
import { createBatchingSink } from "../logger/batching-sink";
import { createLoggerProvider } from "../logger/provider";
import type { Sink } from "../logger/record";
import { aContext, setAll } from "./context.test-support";
import type { ErrorEvent } from "./event";
import { autoBreadcrumbs } from "./integrations/auto-breadcrumbs/index";
import { createReporter } from "./reporter";
import { createTestTransport } from "./transports/test-transport";

// Node only: on a server each Unit of Work has a trail of its own, while in a browser every context
// shares the page's. A breadcrumb on the wrong trail puts one request's data in another's event, and
// the event still reads as correct.

const nextTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Two concurrent requests beneath one root, each holding its name as the property `request`. */
function twoRequests(): [ExecutionContext, ExecutionContext] {
  const first = aContext({ request: "a" });
  const second = ExecutionContext.root().newUnitOfWork("request");
  setAll(second, { request: "b" });
  return [first, second];
}

const messagesOf = (event: ErrorEvent | undefined) => event?.breadcrumbs?.map((crumb) => crumb.message);

describe("the trail of an event on a server", () => {
  it("holds nothing of a concurrent request, across interleaved awaits", async () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport));

    const request = async (context: ExecutionContext, name: string): Promise<void> => {
      context.addBreadcrumb({ message: `${name}1` });
      await nextTick();
      context.child("step").addBreadcrumb({ message: `${name}2` });
      await nextTick();
      reporter.captureException(context, new Error(name));
    };
    const [first, second] = twoRequests();
    await Promise.all([request(first, "a"), request(second, "b")]);

    expect(transport.events.map((event) => [event.execution_context?.id, event.attributes, messagesOf(event)])).toEqual([
      [first.id, { request: "a" }, ["a1", "a2"]],
      [second.id, { request: "b" }, ["b1", "b2"]],
    ]);
  });

  it("holds nothing of the root's, neither a breadcrumb added to it nor one recorded automatically", async () => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport).add(autoBreadcrumbs({ console: true })));
    const [first, second] = twoRequests();
    const root = ExecutionContext.root();
    root.addBreadcrumb({ message: "from the root" });
    const { log } = console;
    console.log("from the console");
    second.addBreadcrumb({ message: "own" });

    reporter.captureMessage(first, "one");
    reporter.captureMessage(second, "two");
    reporter.captureMessage(root, "three");
    await reporter.close();

    expect(console.log).not.toBe(log);
    expect(transport.events.map(messagesOf)).toEqual([undefined, ["own"], ["from the root", "from the console"]]);
    expect(contextBreadcrumbs(first)).toEqual([]);
  });

  it.each([
    ["added directly", (sink: Sink) => ({ sink, flush: async () => true })],
    [
      "behind a batching sink, whose one flush writes both requests' records",
      (sink: Sink) => {
        const batching = createBatchingSink(sink, { lifecycle: {} });
        return { sink: batching, flush: () => batching.close() };
      },
    ],
  ])("holds only the log records its own request wrote, with the logger sink %s", async (_name, wrap) => {
    const transport = createTestTransport();
    const reporter = createReporter((b) => b.transport(transport));
    const { sink, flush } = wrap(reporter.loggerSink());
    const logger = createLoggerProvider((b) => b.addLevels({ "*": "info" }).addSink(sink)).logger("app");
    const [first, second] = twoRequests();

    logger.info(first, "a1");
    logger.info(second, "b1");
    logger.info(ExecutionContext.root(), "root1");
    logger.info(first, "a2");
    logger.error(second, "b failed", new Error("b"));
    logger.error(first, "a failed", new Error("a"));
    await flush();

    expect(
      transport.events.map((event) => [event.execution_context?.id, event.correlation_id, event.attributes.request, messagesOf(event)]),
    ).toEqual([
      [second.id, second.correlationId, "b", ["b1"]],
      [first.id, first.correlationId, "a", ["a1", "a2"]],
    ]);
    expect(contextBreadcrumbs(first).map((crumb) => crumb.message)).toEqual(["a1", "a2", "a failed"]);
    expect(contextBreadcrumbs(second).map((crumb) => crumb.message)).toEqual(["b1", "b failed"]);
    expect(contextBreadcrumbs(ExecutionContext.root()).map((crumb) => crumb.message)).toEqual(["root1"]);
  });
});
