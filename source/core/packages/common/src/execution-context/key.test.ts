import { describe, expect, test } from "vitest";
import { isInvalidContextKeyError } from "./errors";
import { contextKey, requestIdKey, upstreamIdKey, upstreamServiceKey } from "./key";

function refusal(name: string): unknown {
  try {
    contextKey(name);
  } catch (error) {
    return error;
  }
  return undefined;
}

describe(contextKey.name, () => {
  test.for([
    "",
    "service.name",
    "service.version",
    "service.dist",
    "deployment.environment.name",
    "process.runtime.name",
    "process.runtime.version",
    "os.type",
    "os.version",
    "browser.name",
    "browser.version",
    "device.type",
    "request_id",
    "upstream_id",
    "upstream_service",
    "correlation_id",
    "downstream_request_id",
    "execution_context",
    "execution_context.id",
    "security_context",
    "security_context.principal_id",
  ])("refuses the name %j", (name) => {
    expect(isInvalidContextKeyError(refusal(name))).toBe(true);
  });

  test.for(["order_id", "service.region", "execution_context_id", "order.execution_context", "__proto__"])(
    "accepts the name %j",
    (name) => {
      expect(contextKey(name).name).toBe(name);
    },
  );
});

test("the framework's own keys carry the names a record uses", () => {
  expect([requestIdKey.name, upstreamIdKey.name, upstreamServiceKey.name]).toEqual(["request_id", "upstream_id", "upstream_service"]);
});
