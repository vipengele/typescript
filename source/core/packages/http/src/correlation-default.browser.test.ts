import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { expect, it } from "vitest";
import { HttpClient } from "./client";

it("adds no header to a request from a client built in a browser", async () => {
  let sent = new Headers();
  const client = HttpClient.builder()
    .fetch(async (_url, init) => {
      sent = new Headers(init.headers);
      return new Response();
    })
    .build();

  await client.get("https://h/").send(ExecutionContext.root().newUnitOfWork("test"));

  expect([...sent]).toEqual([]);
});
