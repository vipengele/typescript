import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { expect, it } from "vitest";
import { HttpClient } from "./client";

it("sends the correlation headers from a client built under Node", async () => {
  let sent = new Headers();
  const client = HttpClient.builder()
    .fetch(async (_url, init) => {
      sent = new Headers(init.headers);
      return new Response();
    })
    .build();
  const execution = ExecutionContext.root().newUnitOfWork("test");

  await client.get("https://h/").send(execution);

  expect(sent.get("x-correlation-id")).toBe(execution.correlationId);
});
