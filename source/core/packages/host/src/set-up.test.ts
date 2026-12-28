import { Logging, type Sink } from "@vipengele/ts-core-observability/logger";
import { afterEach, beforeEach, expect, test } from "vitest";
import { recordingSink, resetRealm } from "./realm.test-support";
import { setUp } from "./set-up";

const nothing = { layers: [], levelSpec: undefined };

beforeEach(resetRealm);
afterEach(resetRealm);

function flushableSink() {
  return { ...recordingSink(), flush: async () => {} };
}

test("notes the sinks that can be flushed, those of a chained call included", () => {
  const [first, second, third] = [flushableSink(), flushableSink(), flushableSink()];
  const plain = recordingSink();

  const { flushable } = setUp(
    {
      defaults: {},
      envPrefix: "",
      logging: (builder) => {
        builder.addLevels({ app: "debug" }).addSink(first).addSink(plain).addSink(second);
        builder.addSink(third);
      },
    },
    Logging,
    nothing,
  );

  expect(flushable).toEqual([first, second, third]);
});

test("hands the options of addSink on", () => {
  const sink = flushableSink();

  const { root } = setUp(
    {
      defaults: {},
      envPrefix: "",
      logging: (builder) => {
        builder.addLevels({}).addSink(sink, { processors: [(record) => ({ ...record, message: "processed" })] });
      },
    },
    Logging,
    nothing,
  );
  Logging.logger("app").info(root, "raw");

  expect(sink.messages).toEqual(["processed"]);
});

test("notes the sinks of the attempt that succeeded alone", () => {
  const sinks: Sink[] = [];
  const options = {
    defaults: {},
    envPrefix: "",
    logging: (builder: { addSink(sink: Sink): unknown }) => {
      const sink = flushableSink();
      sinks.push(sink);
      builder.addSink(sink);
      if (sinks.length === 1) {
        throw new Error("broken");
      }
    },
  };

  expect(() => setUp(options, Logging, nothing)).toThrow("broken");

  const { flushable } = setUp(options, Logging, nothing);
  expect(flushable).toHaveLength(1);
  expect(flushable[0]).toBe(sinks[1]);
});
