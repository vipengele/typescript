// biome-ignore-all lint/security/noSecrets: request targets, which hold no secret
import { contextKey, ExecutionContext, type Principal, userPrincipal } from "@vipengele/ts-core-common/execution-context";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AuthenticationRequest, type Authenticator, type Authorizer, type Handler, HttpServer, RequestRefusedError } from "../index";
import { createAccess } from "./access";

const responses = { default: { description: "none" } };
const operation = { responses };
const securitySchemes = {
  oauth: { type: "http", scheme: "bearer" },
  queryKey: { $ref: "#/components/securitySchemes/shared" },
  shared: { type: "apiKey", in: "query", name: "api key" },
  other: { type: "apiKey", in: "query", name: "other" },
  headerKey: { type: "apiKey", in: "header", name: "h" },
};
const keyed = [{ name: "api key", in: "query", required: true, schema: { type: "integer" } }];

const document = {
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  components: { securitySchemes },
  security: [{ oauth: ["read"] }],
  paths: {
    "/secret": { get: { operationId: "secret", ...operation }, post: { requestBody: { content: { "text/plain": {} } }, ...operation } },
    "/number/{n}": {
      get: { parameters: [{ name: "n", in: "path", required: true, schema: { type: "integer" } }], ...operation },
    },
    "/empty": { get: { security: [{}], ...operation } },
    "/open": { get: { security: [], ...operation } },
    "/key": { get: { security: [{ oauth: [] }, { headerKey: [], queryKey: [] }], parameters: keyed, ...operation } },
  },
};
const unsecured = { ...document, security: [], paths: { "/open": { get: operation } } };

const sink = createTestSink();
const logger = Logging.createProvider((b) => b.ignoreEnvironment().addLevels({ "*": "debug" }).addSink(sink)).logger("test");
const recordsOf = (level: string) => sink.records.filter((record) => record.level === level);

const user = userPrincipal("u1");

/** A server whose every collaborator is a spy, with the caller and the decision given. */
function serve({
  authenticate = async () => user,
  authorize = () => true,
  documents = document,
}: {
  authenticate?: Authenticator["authenticate"] | null;
  authorize?: Authorizer | null;
  documents?: unknown;
} = {}) {
  sink.clear();
  const handler = vi.fn<Handler>(async () => ({ status: 204 }));
  const authenticator = authenticate && { challenge: 'Bearer realm="t"', authenticate: vi.fn(authenticate) };
  const authorizer = authorize && vi.fn(authorize);
  const builder = HttpServer.builder().documents(documents).catchAll(handler).logger(logger);
  if (authenticator) {
    builder.authenticator(authenticator);
  }
  if (authorizer) {
    builder.authorizer(authorizer);
  }
  const server = builder.build();
  const ask = (method: string, target: string, body?: ReadableStream<Uint8Array>) =>
    server.handle({ method, target, headers: new Headers({ "Content-Type": "text/plain" }), body: body ?? null });
  return { ask, handler, authenticate: authenticator?.authenticate, authorize: authorizer };
}

const summary = async (response: Response) => {
  const { code } = (await response.json()) as { code: string };
  return [response.status, code, response.headers.get("WWW-Authenticate")];
};
const UNAUTHORIZED = [401, "unauthorized", 'Bearer realm="t"'];

const invalid = { kind: "user", id: "" } as Principal;
const refusal = new RequestRefusedError({ status: 200, code: "sneaky", message: "sneaky" });
const throwing = (error: unknown) => () => {
  throw error;
};

afterEach(() => {
  Logging.reset();
});

describe("the authentication stage", () => {
  it("gives the authenticator what says who the caller is, and not the body", async () => {
    const { ask, authenticate } = serve();
    await ask("GET", "/secret?a=1");

    const request: AuthenticationRequest | undefined = authenticate?.mock.calls[0]?.[1];
    expect(request).toEqual({ method: "GET", target: "/secret?a=1", headers: expect.any(Headers), signal: expect.any(AbortSignal) });
  });

  it("makes the principal the Security Context, and hands on the properties the authenticator set", async () => {
    const tenant = contextKey<string>("tenant");
    const { ask, handler, authorize } = serve({
      authenticate: async (ctx) => {
        ctx.set(tenant, "acme");
        return user;
      },
    });

    expect((await ask("GET", "/secret")).status).toBe(204);

    for (const ctx of [authorize?.mock.calls[0]?.[0], handler.mock.calls[0]?.[0]]) {
      expect([ctx?.get(tenant), ctx?.security?.principal_id]).toEqual(["acme", "u1"]);
    }
    expect(recordsOf("info")).toMatchObject([
      { message: "http request", security_context: { principal_kind: "user", principal_id: "u1" } },
    ]);
    expect([...recordsOf("debug"), ...recordsOf("warn")]).toEqual([]);
  });

  it.each<[string, Authenticator["authenticate"], "debug" | "warn", string, object | undefined]>([
    ["resolves to undefined", async () => undefined, "debug", "no valid credentials", undefined],
    ["rejects", async () => throwing(new Error("down"))(), "warn", "the authenticator failed", { message: "down" }],
    ["throws", throwing(new Error("down")), "warn", "the authenticator failed", { message: "down" }],
    ["throws a refusal of its own", throwing(refusal), "warn", "the authenticator failed", { message: "sneaky" }],
    ["throws nothing", throwing(undefined), "warn", "the authenticator failed", undefined],
    ["throws an object", throwing({ token: "t0ken" }), "warn", "the authenticator failed", { message: '{"token":"[REDACTED]"}' }],
    ["resolves to an invalid principal", async () => invalid, "warn", "the authenticator failed", {}],
    ["resolves to null", async () => null as never, "warn", "the authenticator failed", {}],
  ])("answers 401 with the challenge when the authenticator %s, with one %s record", async (_, authenticate, level, reason, error) => {
    const { ask, handler, authorize } = serve({ authenticate });

    expect(await summary(await ask("GET", "/secret?token=abc"))).toEqual(UNAUTHORIZED);

    const records = [...recordsOf("debug"), ...recordsOf("warn")];
    expect(records).toMatchObject([{ level, message: "http request unauthenticated" }]);
    expect(records[0]?.attributes).toEqual({ method: "GET", path: "/secret", reason });
    if (error === undefined) {
      expect(records[0]?.error).toBeUndefined();
    } else {
      expect(records[0]?.error).toMatchObject(error);
    }
    expect(recordsOf("error")).toEqual([]);
    expect(authorize).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("redacts the secrets of a thrown JSON string", async () => {
    const { ask } = serve({ authenticate: throwing(JSON.stringify({ access_token: "t0ken" })) });

    await ask("GET", "/secret");

    expect(recordsOf("warn")[0]?.error?.message).toContain("[REDACTED]");
    expect(JSON.stringify(recordsOf("warn"))).not.toContain("t0ken");
  });

  it("keeps the cause and the code of a thrown Error", async () => {
    const thrown = Object.assign(new Error("down", { cause: new Error("refused") }), { code: "keys-unavailable" });
    const { ask } = serve({ authenticate: throwing(thrown) });

    await ask("GET", "/secret");

    expect(recordsOf("warn")).toMatchObject([{ error: { message: "down", code: "keys-unavailable", cause: { message: "refused" } } }]);
  });

  it.each([
    ["GET", "/secret"],
    ["GET", "/empty"],
    ["GET", "/number/x"],
    ["GET", "/key"],
    ["GET", "/nowhere"],
    ["DELETE", "/secret"],
    ["DELETE", "/open"],
    ["OPTIONS", "*"],
  ])("answers %s %s of an unknown caller like every other", async (method, target) => {
    const response = await serve({ authenticate: async () => undefined }).ask(method, target);

    expect([...response.headers.keys()]).toEqual([
      "cache-control",
      "content-type",
      "www-authenticate",
      "x-content-type-options",
      "x-request-id",
    ]);
    expect(await summary(response)).toEqual(UNAUTHORIZED);
  });

  it.each([
    ["GET", "/nowhere", 404],
    ["DELETE", "/open", 405],
  ])("lets an authenticated caller learn that %s %s is undeclared, without asking the authorizer", async (method, target, status) => {
    const { ask, authenticate, authorize } = serve();

    expect((await ask(method, target)).status).toBe(status);
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authorize).not.toHaveBeenCalled();
  });

  it("hides the undeclared paths of a server with an authenticator and no secured operation", async () => {
    const { ask } = serve({ authenticate: async () => undefined, documents: unsecured });

    expect(await summary(await ask("GET", "/nowhere"))).toEqual(UNAUTHORIZED);
    expect((await ask("GET", "/open")).status).toBe(204);
  });

  it.each([
    ["GET", "/open", 204],
    ["HEAD", "/open", 204],
    ["GET", "/open?x=1", 400],
    ["GET", "/livez", 200],
    ["GET", "/%zz", 400],
  ])("asks nobody about %s %s", async (method, target, status) => {
    const { ask, authenticate, authorize } = serve({ authenticate: throwing(new Error("down")), authorize: () => false });

    expect((await ask(method, target)).status).toBe(status);
    expect(authenticate).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect([...recordsOf("debug"), ...recordsOf("warn")]).toEqual([]);
  });
});

describe("the authorization stage", () => {
  it("asks about the principal and the operation with its security", async () => {
    const { ask, authorize } = serve();
    await ask("HEAD", "/secret");

    expect(authorize?.mock.calls[0]?.[1]).toBe(user);
    expect(authorize?.mock.calls[0]?.[2]).toEqual({
      id: "secret",
      method: "GET",
      path: "/secret",
      security: [{ oauth: ["read"] }],
      examples: [],
    });
  });

  it("waits for an answer, and lets a true one through", async () => {
    expect((await serve({ authorize: async () => true }).ask("GET", "/empty")).status).toBe(204);
  });

  // The untyped answers are those of an application in JavaScript.
  it.each([false, Promise.resolve(false), undefined, 1, "true", {}])("answers 403 to the answer %o", async (answer) => {
    const { ask, handler } = serve({ authorize: () => answer as boolean });

    expect(await summary(await ask("GET", "/secret"))).toEqual([403, "forbidden", null]);
    expect(handler).not.toHaveBeenCalled();
    expect([...recordsOf("debug"), ...recordsOf("error")]).toEqual([]);
  });

  it.each([
    ["an error", new Error("down"), { message: "down" }],
    ["a refusal of its own", refusal, { message: "sneaky" }],
    ["nothing", undefined, {}],
  ])("answers 500 with an error record when the authorizer throws %s", async (_, thrown, cause) => {
    const { ask, handler } = serve({ authorize: throwing(thrown) });

    expect(await summary(await ask("GET", "/secret"))).toEqual([500, "internal_error", null]);

    expect(handler).not.toHaveBeenCalled();
    expect(recordsOf("error")).toMatchObject([
      { error: { message: "the authorizer failed", ...(thrown === undefined ? {} : { cause }) }, attributes: { path: "/secret" } },
    ]);
  });

  it("decides before the parameters are judged", async () => {
    expect((await serve({ authorize: () => false }).ask("GET", "/number/x")).status).toBe(403);
    expect((await serve().ask("GET", "/number/x")).status).toBe(400);
  });

  it.each([
    ["unauthenticated", { authenticate: async () => undefined }, 401],
    ["forbidden", { authorize: () => false }, 403],
  ])("does not read the body of an %s caller", async (_, collaborators, status) => {
    const pull = vi.fn();
    const body = new ReadableStream<Uint8Array>({ pull }, { highWaterMark: 0 });

    expect((await serve(collaborators).ask("POST", "/secret", body)).status).toBe(status);
    expect([pull.mock.calls.length, body.locked]).toEqual([0, false]);
  });
});

describe("the time limit of the authenticator", () => {
  it("is a 401 with one warn record and an aborted signal, whatever the authenticator resolves to later", async () => {
    sink.clear();
    const time = createManualTime();
    let resolve: (principal: Principal) => void = () => {};
    let signal: AbortSignal | undefined;
    const authenticator: Authenticator = {
      challenge: "Bearer",
      authenticate: (_, request) => {
        signal = request.signal;
        return new Promise((done) => {
          resolve = done;
        });
      },
    };
    const access = createAccess({ operations: [], authenticator, scheduler: time.scheduler }, logger);
    const context = ExecutionContext.root().newUnitOfWork("test");
    const settled = vi.fn();

    const refused = access
      .authenticate(context, undefined, { method: "GET", target: "/secret", headers: new Headers() })
      .catch((error: unknown) => error)
      .finally(settled);
    await time.advance(14_999);
    expect([settled.mock.calls.length, signal?.aborted]).toEqual([0, false]);
    await time.advance(1);

    expect(await refused).toMatchObject({ status: 401, code: "unauthorized" });
    expect([signal?.aborted, time.pendingSleeps]).toEqual([true, 0]);
    resolve(user);
    await time.advance(0);
    expect(context.security).toBeUndefined();
    expect(recordsOf("warn")).toMatchObject([
      { message: "http request unauthenticated", error: { message: "the authenticator timed out after 15000 ms" } },
    ]);
  });
});

describe("the time limit of the authorizer", () => {
  it("rejects as a throwing authorizer does, with an aborted signal, whatever it resolves to later", async () => {
    const time = createManualTime();
    let resolve: (allowed: boolean) => void = () => {};
    let signal: AbortSignal | undefined;
    const authorizer: Authorizer = (_context, _principal, _operation, given) => {
      signal = given;
      return new Promise((done) => {
        resolve = done;
      });
    };
    const access = createAccess({ operations: [], authorizer, scheduler: time.scheduler }, logger);
    const matched = { id: "secret", method: "GET", path: "/secret", security: [{ oauth: [] }], examples: [] };
    const settled = vi.fn();

    const failed = access
      .authorize(ExecutionContext.root().newUnitOfWork("test"), user, matched)
      .catch((error: unknown) => error)
      .finally(settled);
    await time.advance(14_999);
    expect([settled.mock.calls.length, signal?.aborted]).toEqual([0, false]);
    await time.advance(1);
    resolve(true);

    expect(await failed).toMatchObject({
      message: "the authorizer failed",
      cause: { message: "the authorizer timed out after 15000 ms" },
    });
    expect([signal?.aborted, time.pendingSleeps]).toEqual([true, 0]);
  });
});

describe("a server short of an authenticator or an authorizer", () => {
  it.each([
    ["an authenticator", { authenticate: null }, null],
    ["an authorizer", { authorize: null }, 'Bearer realm="t"'],
    ["either", { authenticate: null, authorize: null }, null],
  ])("answers a secured operation 401 without %s, and warns once", async (_, collaborators, challenge) => {
    const { ask, handler } = serve(collaborators);

    expect((await ask("GET", "/open")).status).toBe(204);
    expect(await summary(await ask("GET", "/secret"))).toEqual([401, "unauthorized", challenge]);
    expect(await summary(await ask("GET", "/empty"))).toEqual([401, "unauthorized", challenge]);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(recordsOf("warn")).toMatchObject([{ message: expect.stringContaining("answered 401") }]);
  });

  it("does not warn where no operation is secured", async () => {
    await serve({ authorize: null, documents: unsecured }).ask("GET", "/open");

    expect(recordsOf("warn")).toEqual([]);
  });
});

describe("the query parameter of an apiKey scheme", () => {
  it("is neither judged nor given to the handler, though the operation declares it too", async () => {
    const { ask, handler } = serve();

    expect((await ask("GET", "/key?api%20key=x&api+key=%zz")).status).toBe(204);
    expect((await ask("GET", "/key")).status).toBe(204);

    expect(handler.mock.calls.map(([, { query }]) => query)).toEqual([{}, {}]);
  });

  it.each([
    ["GET", "/key?other=1", "other"],
    ["GET", "/key?h=1", "h"],
    ["GET", "/secret?api%20key=1", "api key"],
    ["GET", "/open?api%20key=1", "api key"],
  ])("is undeclared for %s %s, where no query scheme of that name is in effect", async (method, target, path) => {
    const response = await serve().ask(method, target);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ errors: [{ in: "query", path }] });
  });
});
