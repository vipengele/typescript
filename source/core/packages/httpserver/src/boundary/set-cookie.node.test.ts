import { expect, it } from "vitest";
import { HttpServer } from "../index";

// Under Node alone: a browser drops Set-Cookie from a Response.
it("has no-store on an open answer that sets a cookie, so that no shared cache gives one visitor's cookie to another", async () => {
  const server = HttpServer.builder()
    .documents({
      openapi: "3.1.0",
      info: { title: "t", version: "1" },
      paths: { "/open": { get: { responses: { default: { description: "any" } } } } },
    })
    .catchAll(async () => ({ headers: { "Set-Cookie": "session=s" } }))
    .build();

  const response = await server.handle({ method: "GET", target: "/open", headers: new Headers() });

  expect([response.status, response.headers.getSetCookie(), response.headers.get("Cache-Control")]).toEqual([
    200,
    ["session=s"],
    "no-store",
  ]);
});
