import { userPrincipal } from "@vipengele/ts-core-common/execution-context";
import { describe, expect, it } from "vitest";
import { bearerAuthenticator, type CorsOptions, type Handler, HttpServer, type HttpServerBuilder, RequestRefusedError } from "../index";

const APP = "https://app.example";
const responses = { default: { description: "any" } };
const document = {
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  components: { securitySchemes: { key: { type: "http", scheme: "bearer" } } },
  paths: {
    "/open": { get: { responses }, options: { responses } },
    "/secret": { get: { security: [{ key: [] }], responses } },
  },
};

const builderOf = (handler: Handler = async () => ({})) => HttpServer.builder().documents(document).catchAll(handler);

const send = (builder: HttpServerBuilder, method: string, target: string, headers?: HeadersInit) =>
  builder.build().handle({ method, target, headers: new Headers(headers) });

const outcome = async (response: Response) => [response.status, response.status < 400 ? undefined : (await response.json()).code];

const misdirected = [421, "misdirected_request"];
const forbidden = [403, "forbidden_origin"];
const served = [200, undefined];

/** The CORS headers of a response, and `Vary`. */
const granted = ({ headers }: Response) =>
  Object.fromEntries([...headers].filter(([name]) => name === "vary" || name.startsWith("access-control-")));

const preflight = { Origin: APP, "Access-Control-Request-Method": "PUT" };

describe("the host stage", () => {
  const builder = builderOf().allowedHosts("api.example", "ported.example:8443");

  it.each([
    "localhost",
    "LOCALHOST:3000",
    "127.0.0.1",
    "203.0.113.7:8080",
    "[::1]",
    "[2001:db8::1]:8080",
    "api.example",
    "Api.Example:9000",
    "ported.example:8443",
  ])("serves the host %s", async (host) => {
    expect(await outcome(await send(builder, "GET", "/open", { Host: host }))).toEqual(served);
  });

  it.each([
    "",
    "other.example",
    "a.api.example",
    "api.example.other",
    "api.example:x",
    "api.example, api.example",
    "ported.example",
    "ported.example:844",
    "localhost.other",
    "a.localhost",
    "127.0.0.1.other",
    "user@localhost",
    "[::1].other",
    "[other]",
  ])("refuses the host %j", async (host) => {
    expect(await outcome(await send(builder, "GET", "/open", { Host: host }))).toEqual(misdirected);
  });

  it("goes by the authority of an absolute target, whatever the Host header says", async () => {
    const to = async (target: string, host: string) => outcome(await send(builder, "GET", target, { Host: host }));

    expect(await to("https://api.example/open", "other.example")).toEqual(served);
    expect(await to("https://other.example/open", "api.example")).toEqual(misdirected);
    expect(await to("https://other.example?a=/open", "api.example")).toEqual(misdirected);
    expect(await to("https://localhost@other.example/open", "localhost")).toEqual(misdirected);
  });

  it("serves a request that names no host", async () => {
    expect(await outcome(await send(builder, "GET", "/open"))).toEqual(served);
  });

  it("comes ahead of the origin, a preflight and the health endpoints", async () => {
    const cors = builderOf()
      .allowedOrigins(APP)
      .cors({ methods: ["PUT"] });
    const Host = "other.example";

    expect(await outcome(await send(cors, "GET", "/open", { Host, Origin: "https://other.example" }))).toEqual(misdirected);
    expect(await outcome(await send(cors, "OPTIONS", "/open", { Host, ...preflight }))).toEqual(misdirected);
    expect(await outcome(await send(cors, "GET", "/livez", { Host }))).toEqual(misdirected);
  });
});

describe("the origin stage", () => {
  const builder = builderOf().allowedOrigins(APP, "http://localhost:5173");

  it.each([APP, "HTTPS://APP.example", "http://localhost:5173"])("serves the origin %s", async (origin) => {
    expect(await outcome(await send(builder, "GET", "/open", { Origin: origin }))).toEqual(served);
  });

  it.each([
    "",
    "null",
    "https://other.example",
    "http://app.example",
    `${APP}:8443`,
    `${APP}.other`,
    `${APP}/`,
    "http://localhost",
    `${APP}, ${APP}`,
  ])("refuses the origin %j", async (origin) => {
    expect(await outcome(await send(builder, "GET", "/open", { Origin: origin }))).toEqual(forbidden);
  });

  it("refuses the server's own origin unless it is listed", async () => {
    const own = { Host: "localhost", Origin: "http://localhost" };

    expect(await outcome(await send(builderOf(), "GET", "/open", own))).toEqual(forbidden);
  });

  it("comes ahead of a preflight, the health endpoints and authentication", async () => {
    const cors = builderOf()
      .allowedOrigins(APP)
      .cors({ methods: ["PUT"] });
    const other = { ...preflight, Origin: "https://other.example" };

    for (const [method, target] of [
      ["OPTIONS", "/open"],
      ["GET", "/livez"],
      ["GET", "/secret"],
    ] as const) {
      const response = await send(cors, method, target, other);

      expect(granted(response)).toEqual({ vary: "Origin" });
      expect(await outcome(response)).toEqual(forbidden);
    }
  });
});

describe("CORS", () => {
  const options: CorsOptions = {
    methods: ["GET", "PUT"],
    headers: ["Authorization", "Content-Type"],
    exposeHeaders: ["X-Request-Id"],
    credentials: true,
    maxAgeSeconds: 0,
  };
  const all = { vary: "Origin", "access-control-allow-origin": APP };
  const withOptions = {
    ...all,
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": "X-Request-Id",
  };

  it.each(["/open", "/secret", "/nowhere", "/livez", "/broken%", "*"])(
    "answers a preflight of %s without running a handler",
    async (target) => {
      let ran = false;
      const builder = builderOf(async () => {
        ran = true;
        return {};
      });

      const response = await send(builder.allowedOrigins(APP).cors(options), "OPTIONS", target, preflight);

      expect([response.status, response.body, ran]).toEqual([204, null, false]);
      expect(granted(response)).toEqual({
        ...withOptions,
        "access-control-allow-methods": "GET, PUT",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "0",
      });
    },
  );

  it("grants no more than the options say", async () => {
    const cors = { methods: ["PUT"], credentials: "false" } as unknown as CorsOptions;

    const response = await send(builderOf().allowedOrigins(APP).cors(cors), "OPTIONS", "/open", preflight);

    expect(granted(response)).toEqual({ ...all, "access-control-allow-methods": "PUT" });
  });

  it("names the origin as the request writes it", async () => {
    const response = await send(builderOf().allowedOrigins(APP).cors(options), "GET", "/open", { Origin: "https://APP.example" });

    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("https://APP.example");
  });

  it("takes an OPTIONS without an origin or a requested method, and any other method, for no preflight", async () => {
    const builder = builderOf(async () => ({ status: 202 }))
      .allowedOrigins(APP)
      .cors(options);

    for (const [method, headers] of [
      ["OPTIONS", { Origin: APP }],
      ["OPTIONS", { "Access-Control-Request-Method": "PUT" }],
      ["GET", preflight],
    ] as const) {
      expect((await send(builder, method, "/open", headers)).status).toBe(202);
    }
  });

  it("lets an allowed origin read a refusal and a failure", async () => {
    const builder = builderOf(async () => {
      throw new Error("failed");
    });
    builder
      .authenticator(bearerAuthenticator(async (_, token) => userPrincipal(token)))
      .allowedOrigins(APP)
      .cors(options);

    for (const [target, status] of [
      ["/secret", 401],
      ["/broken%", 400],
      ["/open", 500],
    ] as const) {
      const response = await send(builder, "GET", target, { Origin: APP });

      expect([response.status, granted(response)]).toEqual([status, withOptions]);
    }
  });

  it("replaces the CORS headers of a handler and adds to its Vary", async () => {
    const headers = {
      Vary: "Accept",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Expose-Headers": "*",
    };
    const builder = builderOf(async () => ({ headers }))
      .allowedOrigins(APP)
      .cors({ methods: ["GET"] });

    expect(granted(await send(builder, "GET", "/open", { Origin: APP }))).toEqual({ ...all, vary: "Accept, Origin" });
    expect(granted(await send(builder, "GET", "/open"))).toEqual({ vary: "Accept, Origin" });
  });

  it("is off unless configured", async () => {
    const builder = builderOf(async () => ({ status: 202 })).allowedOrigins(APP);

    for (const method of ["GET", "OPTIONS"]) {
      const response = await send(builder, method, "/open", preflight);

      expect([response.status, granted(response)]).toEqual([202, {}]);
    }
  });
});

describe("the headers of every response", () => {
  const secure = ({ headers }: Response) => [headers.get("Cache-Control"), headers.get("X-Content-Type-Options")];

  it.each([
    ["an answer", "GET", "/open", {}, 200],
    ["a health answer", "GET", "/livez", {}, 200],
    ["a preflight", "OPTIONS", "/open", preflight, 204],
    ["a refused host", "GET", "/open", { Host: "other.example" }, 421],
    ["a refused origin", "GET", "/open", { Origin: "null" }, 403],
    ["a refused caller", "GET", "/secret", {}, 401],
    ["a failure", "GET", "/open", { "X-Fail": "1" }, 500],
  ])("are on %s", async (_, method, target, headers, status) => {
    const fails = "X-Fail" in headers;
    const builder = builderOf(async () => {
      if (fails) {
        throw new Error("failed");
      }
      return {};
    });

    const response = await send(builder.allowedOrigins(APP).cors({ methods: ["PUT"] }), method, target, headers as HeadersInit);

    expect([response.status, ...secure(response)]).toEqual([status, "no-store", "nosniff"]);
  });

  it("take the Cache-Control of the builder, and that of a handler over it", async () => {
    const own = { "Cache-Control": "max-age=60", "X-Content-Type-Options": "other" };

    expect(secure(await send(builderOf().cacheControl("private"), "GET", "/open"))).toEqual(["private", "nosniff"]);
    expect(secure(await send(builderOf(async () => ({ headers: own })).cacheControl("private"), "GET", "/open"))).toEqual([
      "max-age=60",
      "nosniff",
    ]);
  });

  it("take the Cache-Control of the builder on an open operation alone", async () => {
    const authorized = (handler?: Handler) =>
      builderOf(handler)
        .cacheControl("public, max-age=300")
        .authenticator(bearerAuthenticator(async () => userPrincipal("ann")))
        .authorizer(() => true);
    const bearer = { Authorization: "Bearer t" };
    const own = async () => ({ headers: { "Cache-Control": "private, max-age=60" } });
    const answer = async (builder: HttpServerBuilder, target: string) => {
      const response = await send(builder, "GET", target, bearer);
      return [response.status, response.headers.get("Cache-Control")];
    };

    expect(await answer(authorized(), "/secret")).toEqual([200, "no-store"]);
    expect(await answer(authorized(), "/open")).toEqual([200, "public, max-age=300"]);
    expect(await answer(authorized(own), "/secret")).toEqual([200, "private, max-age=60"]);
  });

  it("take the Cache-Control of the builder on no error a handler answers", async () => {
    const unavailable = (headers?: Record<string, string>) =>
      builderOf(async () => ({
        status: 503,
        headers: { "Content-Type": "application/problem+json", ...headers },
        body: { title: "unavailable", status: 503 },
      })).cacheControl("public, max-age=300");
    const answer = async (builder: HttpServerBuilder) => {
      const response = await send(builder, "GET", "/open");
      return [response.status, response.headers.get("Cache-Control")];
    };

    expect(await answer(unavailable())).toEqual([503, "no-store"]);
    expect(await answer(unavailable({ "Cache-Control": "max-age=5" }))).toEqual([503, "max-age=5"]);
  });

  it("keep no-store on a preflight, whatever the builder sets", async () => {
    const builder = builderOf()
      .allowedOrigins(APP)
      .cors({ methods: ["PUT"] })
      .cacheControl("max-age=60");

    expect(secure(await send(builder, "OPTIONS", "/open", preflight))).toEqual(["no-store", "nosniff"]);
  });

  it("keep no-store on a refusal and a health answer, whatever the builder sets", async () => {
    const refusing = builderOf(async () => {
      throw new RequestRefusedError({ status: 409, code: "taken", message: "taken" });
    }).cacheControl("max-age=60");

    expect(secure(await send(refusing, "GET", "/open"))).toEqual(["no-store", "nosniff"]);
    expect(secure(await send(refusing, "GET", "/livez"))).toEqual(["no-store", "nosniff"]);
  });
});
