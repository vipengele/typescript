import { beforeEach, describe, expect, test } from "vitest";
import type { BreadcrumbInput } from "./breadcrumbs";
import { isInvalidEntryPointError } from "./errors";
import { contextKey, requestIdKey, upstreamIdKey, upstreamServiceKey } from "./key";
import { contextBreadcrumbs, contextProperties, type ExecutionContext as Context, isExecutionContext } from "./node";
import { ExecutionContext, resetRootContext } from "./root";
import { userPrincipal } from "./security";

const ID = /^[0-9a-f]{32}$/;
const region = contextKey<string | undefined>("region");
const count = contextKey<number>("count");

function spanWith(spanId: string) {
  return { spanContext: () => ({ traceId: "a".repeat(32), spanId, traceFlags: 1 }) };
}

function messages(context: Context): string[] {
  return contextBreadcrumbs(context).map((crumb) => crumb.message);
}

const derivations: { name: string; derive: (from: Context, entryPoint: string, serviceName?: string) => Context }[] = [
  { name: "child", derive: (from, entryPoint, serviceName) => from.child(entryPoint, { serviceName }) },
  // biome-ignore lint/security/noSecrets: a method name, flagged only for its entropy
  { name: "newUnitOfWork", derive: (from, entryPoint, serviceName) => from.newUnitOfWork(entryPoint, { serviceName }) },
  { name: "continueFrom", derive: (from, entryPoint, serviceName) => from.continueFrom({}, entryPoint, { serviceName }) },
];

beforeEach(resetRootContext);

describe.for(derivations)("$name", ({ derive }) => {
  test("has an ID of its own at the end of a frozen chain from the root", () => {
    const root = ExecutionContext.root();
    const parent = root.child("parent");
    const context = derive(parent, "work");

    expect(context.id).toMatch(ID);
    expect(context.entryPoint).toBe("work");
    expect(context.chain).toEqual([root.id, parent.id, context.id]);
    expect(new Set(context.chain).size).toBe(3);
    expect(Object.isFrozen(context.chain)).toBe(true);
  });

  test.for(["", undefined])("refuses the entry point %j", (entryPoint) => {
    let error: unknown;
    try {
      derive(ExecutionContext.root(), entryPoint as string);
    } catch (caught) {
      error = caught;
    }
    expect(isInvalidEntryPointError(error)).toBe(true);
  });

  test("inherits a service name, and overrides it for itself and its descendants", () => {
    const daemon = derive(ExecutionContext.root(), "daemon", "worker");
    const inheriting = derive(daemon, "job");
    const overriding = derive(daemon, "mail", "mailer");

    expect(ExecutionContext.root().serviceName).toBeUndefined();
    expect(daemon.serviceName).toBe("worker");
    expect(inheriting.serviceName).toBe("worker");
    expect(overriding.serviceName).toBe("mailer");
    expect(derive(overriding, "step").serviceName).toBe("mailer");
  });

  test.for(["", "not valid", "x".repeat(65)])("ignores the service name %j", (serviceName) => {
    expect(derive(ExecutionContext.root(), "a", serviceName).serviceName).toBeUndefined();
    expect(derive(ExecutionContext.root().child("a", { serviceName: "worker" }), "b", serviceName).serviceName).toBe("worker");
  });

  test("inherits properties", () => {
    const parent = ExecutionContext.root().child("parent");
    parent.set(region, "eu");

    expect(derive(parent, "work").get(region)).toBe("eu");
  });
});

describe("the correlation ID", () => {
  test("is absent on the root and on a child of it", () => {
    const root = ExecutionContext.root();

    expect(root.correlationId).toBeUndefined();
    expect(root.child("a").correlationId).toBeUndefined();
    expect(root.child("a").child("b").correlationId).toBeUndefined();
  });

  test("is started by newUnitOfWork, apart from the Execution ID, and kept by every child", () => {
    const work = ExecutionContext.root().newUnitOfWork("request");

    expect(work.correlationId).toMatch(ID);
    expect(work.correlationId).not.toBe(work.id);
    expect(work.child("a").child("b").correlationId).toBe(work.correlationId);
  });

  test("differs between Units of Work, nested ones included", () => {
    const first = ExecutionContext.root().newUnitOfWork("a");
    const second = ExecutionContext.root().newUnitOfWork("b");
    const nested = first.newUnitOfWork("c");

    expect(new Set([first.correlationId, second.correlationId, nested.correlationId]).size).toBe(3);
  });

  test("stays with its own execution when executions interleave across awaits", async () => {
    async function handle(name: string): Promise<void> {
      const work = ExecutionContext.root().continueFrom({ correlationId: name }, name);
      work.authenticate(userPrincipal(name));
      for (let step = 0; step < 5; step += 1) {
        await Promise.resolve();
        const child = work.child(`${name}-${step}`);
        child.set(region, name);
        await Promise.resolve();
        expect(child.correlationId).toBe(name);
        expect(child.security?.principal_id).toBe(name);
        expect(child.get(region)).toBe(name);
      }
    }

    await Promise.all(["a", "b", "c"].map(handle));
  });
});

describe("continueFrom", () => {
  test("adopts every valid value it received", () => {
    const root = ExecutionContext.root();
    const context = root.continueFrom({ correlationId: "corr-1", upstreamId: "up-1", upstreamService: "checkout" }, "GET /orders");

    expect(context.correlationId).toBe("corr-1");
    expect(context.chain).toEqual([root.id, "up-1", context.id]);
    expect(context.get(upstreamIdKey)).toBe("up-1");
    expect(context.get(upstreamServiceKey)).toBe("checkout");
    expect(context.serviceName).toBeUndefined();
    expect(context.child("step").chain).toEqual([...context.chain, expect.stringMatching(ID)]);
  });

  test.for([{}, { correlationId: "a b", upstreamId: "x".repeat(129), upstreamService: "x".repeat(65) }])(
    "starts a new operation for %j",
    (upstream) => {
      const root = ExecutionContext.root();
      const context = root.continueFrom(upstream, "GET /orders");

      expect(context.correlationId).toMatch(ID);
      expect(context.chain).toEqual([root.id, context.id]);
      expect(contextProperties(context)).toEqual({});
    },
  );

  test("judges each value on its own", () => {
    const context = ExecutionContext.root().continueFrom({ correlationId: "", upstreamId: "up-1", upstreamService: "a/b" }, "GET /orders");

    expect(context.correlationId).toMatch(ID);
    expect(contextProperties(context)).toEqual({ upstream_id: "up-1" });
  });
});

describe("properties", () => {
  test("are seen by descendants, never by ancestors, the nearest value winning", () => {
    const parent = ExecutionContext.root().child("parent");
    const child = parent.child("child");
    parent.set(region, "eu");
    parent.set(count, 1);
    child.set(region, "us");

    expect(child.get(region)).toBe("us");
    expect(child.get(count)).toBe(1);
    expect(parent.get(region)).toBe("eu");
    expect(ExecutionContext.root().get(region)).toBeUndefined();
  });

  test("walk the ancestors at read time", () => {
    const parent = ExecutionContext.root().child("parent");
    const child = parent.child("child");

    parent.set(region, "eu");
    expect(child.get(region)).toBe("eu");
    parent.set(region, "us");
    expect(child.get(region)).toBe("us");
  });

  test("are identified by the key's name alone", () => {
    const context = ExecutionContext.root().child("a");
    context.set(contextKey<string>("region"), "eu");
    context.set(requestIdKey, "req-1");

    expect(context.get(region)).toBe("eu");
    expect(context.get(requestIdKey)).toBe("req-1");
  });

  test("a value set to undefined hides an ancestor's", () => {
    const parent = ExecutionContext.root().child("parent");
    const child = parent.child("child");
    parent.set(region, "eu");
    child.set(region, undefined);

    expect(child.get(region)).toBeUndefined();
    expect(contextProperties(child)).toEqual({});
  });

  test("a key's type is the type of its value", () => {
    const context = ExecutionContext.root().child("a");
    // @ts-expect-error -- `count` is a key of a number.
    context.set(count, "one");
    // @ts-expect-error -- `count` reads as a number.
    const value: string | undefined = context.get(count);
    expect(value).toBe("one");
  });

  test("hold a name found on Object.prototype as any other", () => {
    const context = ExecutionContext.root().child("a");
    const proto = contextKey<string>("__proto__");

    expect(context.get(contextKey("constructor"))).toBeUndefined();
    context.set(proto, "value");
    expect(context.get(proto)).toBe("value");
  });
});

describe(contextProperties.name, () => {
  test("merges the chain, root included, the nearest value winning", () => {
    ExecutionContext.start((root) => {
      root.set(region, "eu");
      root.set(count, 1);
    });
    const context = ExecutionContext.root().child("a").child("b");
    context.set(count, 2);

    expect(contextProperties(context)).toEqual({ region: "eu", count: 2 });
  });

  test("normalizes a value the context keeps as given", () => {
    const at = new Date(0);
    const key = contextKey<Date>("at");
    const context = ExecutionContext.root().child("a");
    context.set(key, at);

    expect(context.get(key)).toBe(at);
    expect(contextProperties(context)).toEqual({ at: "1970-01-01T00:00:00.000Z" });
  });

  test("normalizes within the given limits", () => {
    const context = ExecutionContext.root().child("a");
    context.set(region, "abcd");

    // biome-ignore lint/security/noSecrets: a fixed marker string, flagged only for its entropy
    expect(contextProperties(context, { maxStringLength: 2 })).toEqual({ region: "ab…[truncated]" });
  });
});

describe("withSpan", () => {
  test("holds the span on the view alone", () => {
    const context = ExecutionContext.root().newUnitOfWork("request");
    const first = spanWith("1".repeat(16));
    const second = spanWith("2".repeat(16));
    const view = context.withSpan(first);

    expect(context.span).toBeUndefined();
    expect(view.span).toBe(first);
    expect(view.withSpan(second).span).toBe(second);
    expect(view.span).toBe(first);
  });

  test("is the same execution, sharing properties, Security Context and trail both ways", () => {
    const context = ExecutionContext.root().newUnitOfWork("request", { serviceName: "worker" });
    const view = context.withSpan(spanWith("1".repeat(16)));

    expect(view.id).toBe(context.id);
    expect(view.correlationId).toBe(context.correlationId);
    expect(view.chain).toBe(context.chain);
    expect(view.entryPoint).toBe("request");
    expect(view.serviceName).toBe("worker");

    view.set(region, "eu");
    context.set(count, 1);
    expect(context.get(region)).toBe("eu");
    expect(view.get(count)).toBe(1);

    view.authenticate(userPrincipal("ada"));
    expect(context.security).toBe(view.security);

    context.addBreadcrumb({ message: "from-context" });
    view.addBreadcrumb({ message: "from-view" });
    expect(messages(context).slice(-2)).toEqual(["from-context", "from-view"]);
    expect(messages(view)).toEqual(messages(context));
  });

  test("passes the span to a child, and to no new Unit of Work", () => {
    const span = spanWith("1".repeat(16));
    const view = ExecutionContext.root().newUnitOfWork("request").withSpan(span);

    expect(view.child("step").span).toBe(span);
    expect(view.newUnitOfWork("job").span).toBeUndefined();
    expect(view.continueFrom({}, "job").span).toBeUndefined();
  });
});

describe("breadcrumbs", () => {
  test("a child shares its parent's trail in both directions", () => {
    const work = ExecutionContext.root().newUnitOfWork("request");
    const child = work.child("step");
    work.addBreadcrumb({ message: "parent" });
    child.addBreadcrumb({ message: "child" });

    expect(messages(work)).toEqual(["parent", "child"]);
    expect(messages(child)).toEqual(["parent", "child"]);
  });

  test("a child of the root records into the root's trail", () => {
    ExecutionContext.root().child("start-up").addBreadcrumb({ message: "ready" });

    expect(messages(ExecutionContext.root())).toEqual(["ready"]);
  });

  test("are normalized and deep-frozen, and the newest 100 are kept", () => {
    const context = ExecutionContext.root().newUnitOfWork("request");
    for (let index = 0; index < 101; index += 1) {
      context.addBreadcrumb({ message: `m${index}`, time: index, data: { at: new Date(0) } });
    }

    const trail = contextBreadcrumbs(context);
    expect(trail).toHaveLength(100);
    expect(trail[0]).toEqual({ message: "m1", time: 1, data: { at: "1970-01-01T00:00:00.000Z" } });
    expect(Object.isFrozen(trail[0]?.data)).toBe(true);
  });

  test("drop an input without a string message, never throwing", () => {
    const context = ExecutionContext.root().newUnitOfWork("request");
    context.addBreadcrumb({} as BreadcrumbInput);

    expect(contextBreadcrumbs(context)).toEqual([]);
  });

  test("are read as a copy", () => {
    const context = ExecutionContext.root().newUnitOfWork("request");
    context.addBreadcrumb({ message: "kept" });
    contextBreadcrumbs(context).length = 0;

    expect(messages(context)).toEqual(["kept"]);
  });
});

describe(isExecutionContext.name, () => {
  test("accepts the root, a derived context and a view", () => {
    const root = ExecutionContext.root();

    for (const context of [root, root.child("a"), root.withSpan(spanWith("1".repeat(16)))]) {
      expect(isExecutionContext(context)).toBe(true);
    }
  });

  test("refuses anything else, Cloudflare's waitUntil handle included", () => {
    const handle = { waitUntil: () => undefined, passThroughOnException: () => undefined };

    for (const value of [undefined, null, "context", {}, handle, { id: "a", chain: [] }]) {
      expect(isExecutionContext(value)).toBe(false);
    }
  });
});
