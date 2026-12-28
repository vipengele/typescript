// biome-ignore-all lint/security/noSecrets: made-up credentials, which the redaction under test must remove
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { describe, expect, it } from "vitest";
import { startAccessRecord } from "./access-log";

const sink = createTestSink();
const logger = Logging.createProvider((b) => b.ignoreEnvironment().addLevels({ "*": "info" }).addSink(sink).redaction(null)).logger("test");
const context = () => ExecutionContext.root().newUnitOfWork("test");

describe("startAccessRecord", () => {
  it.each([
    [0, 0],
    [1.5, 1_500_000],
    [0.000_000_4, 0],
  ])("records a request answered after %s ms as %i ns", async (ms, duration) => {
    sink.clear();
    const time = createManualTime();
    const record = startAccessRecord(logger, time.clock);
    await time.advance(ms);
    record(context(), { method: "GET", path: "/a", status: 204 });

    expect(sink.records.map(({ level, message, attributes }) => [level, message, attributes])).toEqual([
      ["info", "http request", { method: "GET", path: "/a", status: 204, duration }],
    ]);
  });

  it("redacts the secrets of a URL inside the path", () => {
    sink.clear();
    startAccessRecord(logger)(context(), { method: "GET", path: "/to/https://user:hunter2@h/?token=abc", status: 200 });

    expect(sink.records[0]?.attributes.path).toBe("/to/https://[REDACTED]:[REDACTED]@h/?token=[REDACTED]");
  });
});
