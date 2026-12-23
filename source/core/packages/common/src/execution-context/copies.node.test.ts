import { beforeEach, describe, expect, test, vi } from "vitest";
import { resetRootContext } from "../testing";
import * as mine from "./index";
import { type ExecutionContext as Context, ExecutionContext, isRootContextStartedError, systemPrincipal, userPrincipal } from "./index";

// `vi.resetModules` gives a second module instance under Node only; in the browser a repeated import
// returns the first one, so there is no second copy to test against.

const ROOT = Symbol.for("vipengele:execution-context:v1");
const region = mine.contextKey<string>("region");

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** The module as a second resolved copy of the package loads it. */
async function secondCopy(): Promise<typeof mine> {
  vi.resetModules();
  const other = await import("./index");
  expect(other.ExecutionContext).not.toBe(mine.ExecutionContext);
  return other;
}

beforeEach(resetRootContext);

describe("across two copies of the package", () => {
  test("the root is created on first use, never at import", async () => {
    Reflect.deleteProperty(globalThis, ROOT);
    const random = vi.spyOn(crypto, "getRandomValues");

    const other = await secondCopy();
    expect(random).not.toHaveBeenCalled();
    expect(Object.hasOwn(globalThis, ROOT)).toBe(false);

    other.ExecutionContext.root();
    expect(random).toHaveBeenCalledOnce();
    random.mockRestore();
  });

  test("both reach one root, whichever creates it", async () => {
    const other = await secondCopy();

    expect(other.ExecutionContext.root()).toBe(ExecutionContext.root());

    Reflect.deleteProperty(globalThis, ROOT);
    expect(ExecutionContext.root()).toBe(other.ExecutionContext.root());
  });

  test("a start through one fixes the root for the other", async () => {
    const other = await secondCopy();
    ExecutionContext.start((root) => root.set(region, "eu"));

    expect(isRootContextStartedError(thrownBy(() => other.ExecutionContext.start()))).toBe(true);
    expect(isRootContextStartedError(thrownBy(() => other.ExecutionContext.root().set(region, "us")))).toBe(true);
    expect(other.ExecutionContext.root().get(other.contextKey("region"))).toBe("eu");
  });

  test("a reset through one is seen by the other", async () => {
    const other = await secondCopy();
    const old = other.ExecutionContext.start();

    resetRootContext();

    expect(other.ExecutionContext.root()).not.toBe(old);
    expect(other.ExecutionContext.start()).toBe(ExecutionContext.root());
  });

  test("one derives from, reads and writes a context the other created", async () => {
    const other = await secondCopy();
    Reflect.deleteProperty(globalThis, ROOT);
    const theirs = other.ExecutionContext.root().newUnitOfWork("request", { serviceName: "worker" });
    // A method runs the code of the copy that created its context, so `child` is taken from a context
    // this copy created and applied to the other copy's.
    resetRootContext();
    const { child } = ExecutionContext.root();
    expect(child === theirs.child).toBe(false);
    const ours = Reflect.apply(child, theirs, ["step"]) as Context;

    expect(ours.correlationId).toBe(theirs.correlationId);
    expect(ours.serviceName).toBe("worker");
    expect(ours.chain).toEqual([...theirs.chain, ours.id]);

    theirs.set(other.contextKey<string>("region"), "eu");
    expect(ours.get(region)).toBe("eu");
    expect(mine.contextProperties(theirs)).toEqual({ region: "eu" });

    ours.addBreadcrumb({ message: "ours" });
    theirs.addBreadcrumb({ message: "theirs" });
    expect(mine.contextBreadcrumbs(theirs).map((crumb) => crumb.message)).toEqual(["ours", "theirs"]);
    expect(other.contextBreadcrumbs(ours).map((crumb) => crumb.message)).toEqual(["ours", "theirs"]);

    theirs.authenticate(userPrincipal("ada"));
    expect(ours.security).toBe(theirs.security);
    expect(other.isSecurityContextError(thrownBy(() => ours.authenticate(systemPrincipal("worker"))))).toBe(true);

    expect(mine.isExecutionContext(theirs)).toBe(true);
    expect(other.isExecutionContext(ours)).toBe(true);
  });
});
