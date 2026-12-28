import { expect, test } from "vitest";
import type { ServerRequest } from "../pipeline";
import { toWorker } from "./index";

test("the server is handed the request with its URL as sent, and its answer is returned", async () => {
  const handled: ServerRequest[] = [];
  const answer = new Response("answer");
  const worker = toWorker({
    handle: async (request) => {
      handled.push(request);
      return answer;
    },
  });
  const url = "https://acme.example/a%2Fb?q=%20";
  const request = new Request(url, { method: "POST", body: "hello" });

  expect(await worker.fetch(request, {}, { waitUntil: () => {} })).toBe(answer);
  expect(handled).toHaveLength(1);
  const [{ method, target, headers, body }] = handled as [ServerRequest];
  expect(method).toBe("POST");
  expect(target).toBe(url);
  expect(headers).toBe(request.headers);
  expect(await new Response(body).text()).toBe("hello");
});

test("work given to the server's waitUntil reaches the context of the request", async () => {
  const work = Promise.resolve();
  const worker = toWorker({
    handle: async ({ waitUntil }) => {
      waitUntil?.(work);
      return new Response();
    },
  });
  // Cloudflare's `waitUntil` needs its context as `this`.
  const ctx = {
    held: [] as Promise<unknown>[],
    waitUntil(given: Promise<unknown>) {
      this.held.push(given);
    },
  };

  await worker.fetch(new Request("https://acme.example/"), {}, ctx);

  expect(ctx.held).toHaveLength(1);
  expect(ctx.held[0]).toBe(work);
});
