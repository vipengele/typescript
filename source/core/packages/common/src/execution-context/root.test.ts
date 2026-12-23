import { beforeEach, describe, expect, test, vi } from "vitest";
import { resetRootContext } from "../testing";
import * as mine from "./index";
import { type ExecutionContext as Context, ExecutionContext, isRootContextStartedError } from "./index";

const region = mine.contextKey<string>("region");

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

beforeEach(resetRootContext);

describe("ExecutionContext.root", () => {
  test("is one value for the realm", () => {
    const root = ExecutionContext.root();

    expect(ExecutionContext.root()).toBe(root);
    expect(root.entryPoint).toBe("root");
    expect(root.id).toMatch(/^[0-9a-f]{32}$/);
    expect(root.chain).toEqual([root.id]);
    expect(root.span).toBeUndefined();
  });
});

describe("ExecutionContext.start", () => {
  test("runs the initialiser with the root, then fixes its properties", () => {
    const initialise = vi.fn((root: Context) => root.set(region, "eu"));

    const started = ExecutionContext.start(initialise);

    expect(started).toBe(ExecutionContext.root());
    expect(initialise).toHaveBeenCalledExactlyOnceWith(started);
    expect(isRootContextStartedError(thrownBy(() => started.set(region, "us")))).toBe(true);
    expect(started.child("a").get(region)).toBe("eu");
  });

  test("fixes the root's properties without an initialiser, through a view of the root too", () => {
    const root = ExecutionContext.root();
    const view = root.withSpan({ spanContext: () => ({ traceId: "", spanId: "", traceFlags: 0 }) });
    view.set(region, "eu");

    ExecutionContext.start();

    expect(isRootContextStartedError(thrownBy(() => view.set(region, "us")))).toBe(true);
    expect(root.get(region)).toBe("eu");
  });

  test("throws the second time without running the initialiser", () => {
    ExecutionContext.start();
    const initialise = vi.fn();

    expect(isRootContextStartedError(thrownBy(() => ExecutionContext.start(initialise)))).toBe(true);
    expect(initialise).not.toHaveBeenCalled();
  });

  test("leaves the root writable when the initialiser throws", () => {
    const failure = new Error("no configuration");

    expect(
      thrownBy(() =>
        ExecutionContext.start(() => {
          throw failure;
        }),
      ),
    ).toBe(failure);

    ExecutionContext.root().set(region, "eu");
    expect(ExecutionContext.start().get(region)).toBe("eu");
  });

  test("leaves derived contexts and the root's trail writable", () => {
    const before = ExecutionContext.root().child("before");
    const root = ExecutionContext.start();
    const after = root.child("after");

    before.set(region, "eu");
    after.set(region, "us");
    root.addBreadcrumb({ message: "uncaught" });

    expect([before.get(region), after.get(region)]).toEqual(["eu", "us"]);
    expect(mine.contextBreadcrumbs(root).map((crumb) => crumb.message)).toEqual(["uncaught"]);
  });
});

describe("resetRootContext", () => {
  test("gives the realm a fresh root that can be started", () => {
    const old = ExecutionContext.start((root) => root.set(region, "eu"));
    old.addBreadcrumb({ message: "old" });
    const derived = old.child("derived");

    resetRootContext();
    const fresh = ExecutionContext.root();

    expect(fresh.id).not.toBe(old.id);
    expect(fresh.get(region)).toBeUndefined();
    expect(mine.contextBreadcrumbs(fresh)).toEqual([]);
    expect(ExecutionContext.start((root) => root.set(region, "us"))).toBe(fresh);
    expect(derived.chain[0]).toBe(old.id);
    expect(derived.get(region)).toBe("eu");
  });
});
