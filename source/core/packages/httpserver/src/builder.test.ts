import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { Logging } from "@vipengele/ts-core-observability/logger";
import { describe, expect, it } from "vitest";
import {
  type Authenticator,
  GET,
  type Handler,
  type HealthCheckOptions,
  type HttpRequest,
  HttpServer,
  isHttpServerConfigError,
  isHttpServerStartupError,
  type Tracing,
} from "./index";

const document = {
  openapi: "3.1.0",
  info: { title: "t", version: "1" },
  paths: { "/a": { get: {} }, "/b": { get: {} } },
};

const respond: Handler = async () => ({});
const check = () => undefined;

class Controller {
  readonly name = "controller";

  async a() {
    return { body: this.name };
  }
}
GET("/a")(Controller.prototype, "a", { value: Controller.prototype.a });

const configError = expect.toSatisfy(isHttpServerConfigError);

describe("HttpServer.builder", () => {
  it("builds a server holding what was registered", async () => {
    const logger = Logging.logger("test");
    const tracing: Tracing = { startSpan: (context) => ({ context, run: (fn) => fn(), end: () => undefined }) };
    const catchAll: Handler = async () => ({ status: 201 });
    const live = () => undefined;
    const ready = async () => undefined;

    const { definition } = HttpServer.builder()
      .documents(document)
      .controllers(new Controller())
      .handler("GET", "/b", respond)
      .catchAll(catchAll)
      .liveness("disk", live)
      .readiness("database", ready, { reuseMs: 0.5 })
      .logger(logger)
      .tracing(tracing)
      .build();

    expect(definition.operations.map(({ method, template }) => `${method} ${template.path}`)).toEqual(["GET /a", "GET /b"]);
    expect([...definition.handlers.keys()]).toEqual(["GET /a", "GET /b"]);
    expect(definition.handlers.get("GET /b")).toBe(respond);
    await expect(definition.handlers.get("GET /a")?.({} as ExecutionContext, {} as HttpRequest)).resolves.toEqual({
      body: "controller",
    });
    expect(definition.catchAll).toBe(catchAll);
    expect([...definition.liveness]).toEqual([["disk", { check: live, reuseMs: 1000 }]]);
    expect([...definition.readiness]).toEqual([["database", { check: ready, reuseMs: 0.5 }]]);
    expect(definition.logger).toBe(logger);
    expect(definition.tracing).toBe(tracing);
    expect(definition.schemas).toHaveLength(1);
    expect(definition.maxBodyBytes).toBe(1_048_576);
    expect(definition.bodyTimeoutMs).toBe(30_000);
    expect(Object.isFrozen(definition)).toBe(true);
  });

  it("limits a request body to the bytes given", () => {
    const { definition } = HttpServer.builder().maxBodyBytes(16).build();

    expect(definition.maxBodyBytes).toBe(16);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "10", null])(
    "refuses a body limit of %s and keeps the one it has",
    (bytes) => {
      const builder = HttpServer.builder().maxBodyBytes(16);

      expect(() => builder.maxBodyBytes(bytes as number)).toThrow(configError);
      expect(builder.build().definition.maxBodyBytes).toBe(16);
    },
  );

  it.each([1, 2 ** 31 - 1])("limits the time a request body takes to the %s milliseconds given", (ms) => {
    expect(HttpServer.builder().bodyTimeoutMs(ms).build().definition.bodyTimeoutMs).toBe(ms);
  });

  // A timer of 2^31 milliseconds or more fires at once.
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, "10", null])(
    "refuses a body time limit of %s and keeps the one it has",
    (ms) => {
      const builder = HttpServer.builder().bodyTimeoutMs(16);

      expect(() => builder.bodyTimeoutMs(ms as number)).toThrow(configError);
      expect(builder.build().definition.bodyTimeoutMs).toBe(16);
    },
  );

  it("refuses a string and an array of a request without a bound, unless they are allowed", () => {
    const schema = { type: "array", items: { type: "string" } };
    const paths = { "/a": { get: { parameters: [{ name: "q", in: "query", schema }] } } };
    const builder = HttpServer.builder()
      .documents({ ...document, paths })
      .catchAll(respond);
    const problem = { kind: "unbounded_schema", document: 0 };

    expect(() => builder.build()).toThrow(
      expect.objectContaining({
        problems: [
          expect.objectContaining({ ...problem, pointer: "/paths/~1a/get/parameters/0/schema" }),
          expect.objectContaining({ ...problem, pointer: "/paths/~1a/get/parameters/0/schema/items" }),
        ],
      }),
    );
    expect(() => builder.allowUnboundedSchemas().build()).not.toThrow();
  });

  it("leaves a built server as it is when the builder changes", () => {
    const builder = HttpServer.builder().documents(document).handler("GET", "/a", respond).handler("GET", "/b", respond);
    const { definition } = builder.build();

    builder.catchAll(respond).liveness("disk", check).readiness("database", check).documents({});

    expect(definition.catchAll).toBeUndefined();
    expect(definition.liveness.size).toBe(0);
    expect(definition.readiness.size).toBe(0);
    expect(definition.operations).toHaveLength(2);
  });

  it("refuses to start with every problem of the documents and of the handlers", () => {
    const builder = HttpServer.builder().documents(document, {}).controllers(new Controller(), new Controller());

    let thrown: unknown;
    try {
      builder.build();
    } catch (error) {
      thrown = error;
    }

    if (!isHttpServerStartupError(thrown)) {
      expect.unreachable();
    }
    expect(thrown.problems.map(({ kind }) => kind)).toEqual(["invalid_document", "duplicate_handler", "missing_handler"]);
  });

  it("refuses a controller without a decorated method, registering none of the call", () => {
    const builder = HttpServer.builder().documents(document).handler("GET", "/b", respond);

    expect(() => builder.controllers(new Controller(), {})).toThrow(configError);
    expect(() => builder.build()).toThrow("GET /a has no handler");
  });

  it("refuses a handler that is no function, and a method or path that is no string", () => {
    const builder = HttpServer.builder();
    const none = undefined as unknown as Handler;
    const number = 1 as unknown as string;

    expect(() => builder.handler("GET", "/a", none)).toThrow(configError);
    expect(() => builder.handler(number, "/a", respond)).toThrow(configError);
    expect(() => builder.handler("GET", number, respond)).toThrow(configError);
    expect(() => builder.catchAll(none)).toThrow(configError);
  });

  it("refuses a second catchAll", () => {
    const builder = HttpServer.builder().catchAll(respond);

    expect(() => builder.catchAll(respond)).toThrow(configError);
  });

  it("refuses a second authenticator and a second authorizer, and keeps the first", () => {
    const authenticator = { challenge: "Bearer", authenticate: async () => undefined };
    const builder = HttpServer.builder()
      .authenticator(authenticator)
      .authorizer(() => true);

    expect(() => builder.authenticator({ ...authenticator })).toThrow(configError);
    expect(() => builder.authorizer(() => true)).toThrow(configError);
    expect(builder.build().definition).toMatchObject({ authenticator, authorizer: expect.any(Function) });
  });

  it.each([
    undefined,
    null,
    {},
    { challenge: "Bearer" },
    { authenticate: check },
    ...["", " ", "a\nb", "é", 1].map((challenge) => ({ challenge, authenticate: check })),
  ])("refuses the authenticator %o", (authenticator) => {
    expect(() => HttpServer.builder().authenticator(authenticator as unknown as Authenticator)).toThrow(configError);
  });

  it("refuses an authorizer that is no function", () => {
    expect(() => HttpServer.builder().authorizer(undefined as never)).toThrow(configError);
  });

  it("refuses a check that is blank, taken in either kind or no function", () => {
    const builder = HttpServer.builder().liveness("disk", check).readiness("database", check);

    for (const add of [
      () => builder.liveness("disk", check),
      () => builder.readiness("disk", check),
      () => builder.liveness("database", check),
      () => builder.liveness(" ", check),
      () => builder.readiness(1 as unknown as string, check),
      () => builder.readiness("cache", undefined as unknown as typeof check),
    ]) {
      expect(add).toThrow(configError);
    }
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, "10", null])("refuses the reuseMs %s and adds no check", (reuseMs) => {
    const options = { reuseMs } as HealthCheckOptions;
    const builder = HttpServer.builder();

    expect(() => builder.liveness("disk", check, options)).toThrow(configError);
    expect(() => builder.readiness("disk", check, options)).toThrow(configError);

    const { definition } = builder.build();
    expect([definition.liveness.size, definition.readiness.size]).toEqual([0, 0]);
  });

  it("takes an undefined reuseMs as none given", () => {
    const options = { reuseMs: undefined } as unknown as HealthCheckOptions;

    const { definition } = HttpServer.builder().liveness("disk", check, options).build();

    expect(definition.liveness.get("disk")?.reuseMs).toBe(1000);
  });
});
