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

  expect(await worker.fetch(request)).toBe(answer);
  expect(handled).toHaveLength(1);
  const [{ method, target, headers, body }] = handled as [ServerRequest];
  expect(method).toBe("POST");
  expect(target).toBe(url);
  expect(headers).toBe(request.headers);
  expect(await new Response(body).text()).toBe("hello");
});
