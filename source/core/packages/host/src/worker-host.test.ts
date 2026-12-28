import { contextKey, ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { Logging } from "@vipengele/ts-core-observability/logger";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Host, isHostError } from "./index";
import { captureInfo, hasRootContext, recordingSink, removeRootContext, resetRealm, thrownBy } from "./realm.test-support";

const region = contextKey<string>("region");
const options = { defaults: { greeting: "Hello", retries: 3 }, envPrefix: "APP" };
const ok = () => new Response("ok");

beforeEach(resetRealm);
afterEach(resetRealm);

describe("before the first request", () => {
  test("generates no ID, starts no timer and reads nothing", () => {
    removeRootContext();
    const spies = [
      vi.spyOn(crypto, "getRandomValues"),
      vi.spyOn(crypto, "randomUUID"),
      vi.spyOn(Math, "random"),
      vi.spyOn(globalThis, "setTimeout"),
      vi.spyOn(globalThis, "setInterval"),
      vi.spyOn(Date, "now"),
    ];
    const callback = vi.fn();

    Host.forWorker({ ...options, logging: callback, initialise: callback }).logger("app");
    Host.forWorker({ ...options, logging: callback, default: false }).logger("app");

    expect(hasRootContext()).toBe(false);
    for (const spy of [...spies, callback]) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  test("throws host.not-ready for the configuration and the Root Context", () => {
    const host = Host.forWorker(options);

    for (const read of [host.configuration, host.executionContext]) {
      const error = thrownBy(read);
      expect(isHostError(error) && error.code).toBe("host.not-ready");
    }
  });
});

describe("the first request", () => {
  test("sets up from the bindings, then answers with next", async () => {
    const host = Host.forWorker({ ...options, initialise: (root) => root.set(region, "eu") });

    const response = await host.handle({ APP_GREETING: "Hi", APP_LOGGING_LEVEL: "debug" }, () => {
      return new Response(`${host.configuration().greeting} from ${host.executionContext().get(region)}`);
    });

    expect(await response.text()).toBe("Hi from eu");
    expect(host.executionContext()).toBe(ExecutionContext.root());
    expect(host.logger("app").enabled("debug")).toBe(true);
  });

  test("reads a number and an array, and ignores an object and a VPG_LOG that is not a string", async () => {
    const host = Host.forWorker({ ...options, defaults: { ...options.defaults, origins: ["none"] } });

    await host.handle({ APP_GREETING: { get: () => "kv" }, APP_RETRIES: 5, APP_ORIGINS: ["a", "b"], VPG_LOG: ["*:trace"] }, ok);

    expect(host.configuration()).toMatchObject({ greeting: "Hello", retries: 5, origins: ["a", "b"] });
    expect(host.logger("app").enabled("trace")).toBe(false);
  });

  test("takes bindings typed by an interface, as wrangler generates them", async () => {
    interface Env {
      APP_GREETING: string;
    }
    const env: Env = { APP_GREETING: "Hi" };
    const host = Host.forWorker(options);

    await host.handle(env, ok);

    expect(host.configuration().greeting).toBe("Hi");
  });

  test("applies a VPG_LOG binding over the level, whatever the logger had remembered", async () => {
    const host = Host.forWorker(options);

    await host.handle({ VPG_LOG: "db:trace", APP_LOGGING_LEVEL: "error" }, ok);

    expect(host.logger("db").enabled("trace")).toBe(true);
    expect(host.logger("app").enabled("warn")).toBe(false);
  });

  test("is set up once, for concurrent requests too", async () => {
    const initialise = vi.fn();
    const host = Host.forWorker({ ...options, initialise });

    const roots = await Promise.all(
      ["Hi", "Hey"].map(async (greeting) => {
        await host.handle({ APP_GREETING: greeting }, ok);
        return host.executionContext();
      }),
    );

    expect(initialise).toHaveBeenCalledOnce();
    expect(roots[0]).toBe(roots[1]);
    expect(host.configuration().greeting).toBe("Hi");
  });

  test.each([{ isDefault: true }, { isDefault: false }])("is followed by loggers obtained earlier, default: $isDefault", async (kind) => {
    const calls = captureInfo();
    const host = Host.forWorker({ ...options, default: kind.isDefault });
    const logger = host.logger("app").with({ part: "early" });
    logger.info(ExecutionContext.root(), "before");

    await host.handle({ APP_LOGGING_FORMAT: "json" }, ok);
    logger.info(host.executionContext(), "after");

    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]?.at(-1) as string)).toMatchObject({ message: "after", attributes: { part: "early" } });
    expect(Logging.logger("app").enabled("info")).toBe(kind.isDefault);
  });
});

describe("handle", () => {
  test.each(["configuration", "logging", "initialise"])("answers 500 when %s fails, and sets up on the next call", async (step) => {
    const written = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = recordingSink();
    const after = recordingSink();
    Logging.configure((builder) => builder.addLevels({ app: "debug" }).addSink(before));
    const cause = Object.assign(new Error("upstream refused"), { headers: { authorization: "Bearer inner" } });
    const failure = Object.assign(new Error("secret detail", { cause }), { headers: { authorization: "Bearer outer" } });
    let failing = step;
    const failAt = (current: string) => {
      if (failing === current) {
        throw failure;
      }
    };
    const host = Host.forWorker({
      ...options,
      logging: (builder) => {
        builder.addSink(after);
        failAt("logging");
      },
      initialise: () => failAt("initialise"),
    });
    const next = vi.fn(ok);

    const refused = await host.handle({ APP_RETRIES: step === "configuration" ? "many" : "5" }, next);

    expect(refused.status).toBe(500);
    expect(refused.headers.get("Content-Type")).toBe("application/problem+json");
    expect(await refused.json()).toEqual({ type: "about:blank", title: "Internal Server Error", status: 500 });
    expect(next).not.toHaveBeenCalled();
    expect(written).toHaveBeenCalledOnce();
    const text = written.mock.calls[0]?.[0] as string;
    expect(text).not.toContain("Bearer");
    for (const shown of step === "configuration" ? ["ConfigurationError", "retries"] : ["secret detail", "upstream refused"]) {
      expect(text).toContain(shown);
    }
    expect(isHostError(thrownBy(host.configuration))).toBe(true);
    host.logger("app").debug(ExecutionContext.root(), "kept");
    expect(before.messages).toEqual(["kept"]);

    failing = "";
    const answered = await host.handle({ APP_RETRIES: "5" }, next);

    expect(answered.status).toBe(200);
    expect(host.configuration().retries).toBe(5);
    host.logger("app").info(host.executionContext(), "followed");
    expect(before.messages).toEqual(["kept"]);
    expect(after.messages).toEqual(["followed"]);
  });

  test("passes an error of next through, thrown or rejected", async () => {
    const written = vi.spyOn(console, "error").mockImplementation(() => {});
    const host = Host.forWorker(options);
    const failure = new Error("handler");

    await expect(
      host.handle({}, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await expect(host.handle({}, () => Promise.reject(failure))).rejects.toBe(failure);
    expect(written).not.toHaveBeenCalled();
  });
});
