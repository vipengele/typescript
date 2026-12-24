import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Resource, Scope } from "./resource";

const SLOT = Symbol.for("vipengele:scope:resource");
const registry = globalThis as unknown as Record<symbol, unknown>;
const original = Object.getOwnPropertyDescriptor(registry, SLOT);

const RESOURCE: Resource = {
  "service.name": "checkout",
  "service.version": "1.2.3",
  "service.dist": "web",
  "deployment.environment.name": "production",
  "process.runtime.name": "nodejs",
  "process.runtime.version": "24.0.0",
  "os.type": "linux",
  "os.version": "6.1",
  "browser.name": "chrome",
  "browser.version": "126.0",
  "device.type": "desktop",
};

beforeEach(() => {
  delete registry[SLOT];
});

afterEach(() => {
  delete registry[SLOT];
  if (original !== undefined) {
    Object.defineProperty(registry, SLOT, original);
  }
  vi.resetModules();
});

describe("Scope.resource", () => {
  test("holds the eleven keys, all undefined, when nothing supplied a value", () => {
    const resource = Scope.resource();

    expect(Object.keys(resource).sort()).toEqual(Object.keys(RESOURCE).sort());
    expect(Object.values(resource).every((value) => value === undefined)).toBe(true);
    expect(Object.isFrozen(resource)).toBe(true);
  });
});

describe("Scope.setResource", () => {
  test("is read back by Scope.resource", () => {
    Scope.setResource(RESOURCE);

    expect(Scope.resource()).toEqual(RESOURCE);
  });

  test("merges a partial Resource over the values already held", () => {
    Scope.setResource(RESOURCE);

    Scope.setResource({ "service.version": "2.0.0" });

    expect(Scope.resource()).toEqual({ ...RESOURCE, "service.version": "2.0.0" });
  });

  test("skips a key whose value is undefined or not a string, neither clearing nor coercing it", () => {
    Scope.setResource(RESOURCE);

    Scope.setResource({
      "service.name": undefined,
      "service.version": 2 as unknown as string,
      "deployment.environment.name": null as unknown as string,
      "process.runtime.name": { toString: () => "deno" } as unknown as string,
    });

    expect(Scope.resource()).toEqual(RESOURCE);
  });

  test("ignores a key outside the Resource", () => {
    Scope.setResource({ "user.id": "u-1" } as Partial<Resource>);

    expect("user.id" in Scope.resource()).toBe(false);
  });

  test("leaves a Resource read before it unchanged and frozen", () => {
    Scope.setResource(RESOURCE);
    const before = Scope.resource();

    Scope.setResource({ "service.name": "billing" });

    expect(before["service.name"]).toBe("checkout");
    expect(Object.isFrozen(before)).toBe(true);
    expect(Object.isFrozen(Scope.resource())).toBe(true);
  });

  test("never throws, and leaves the Resource as it was, when the argument fails to read", () => {
    Scope.setResource(RESOURCE);

    expect(() => Scope.setResource(null as unknown as Partial<Resource>)).not.toThrow();
    expect(Scope.resource()).toEqual(RESOURCE);
  });

  test("never throws when the slot refuses the write", () => {
    Object.defineProperty(registry, SLOT, { value: RESOURCE, writable: false, configurable: true });

    expect(() => Scope.setResource({ "service.name": "billing" })).not.toThrow();
    expect(Scope.resource()["service.name"]).toBe("checkout");
  });

  test("set through one copy of the package is read through another", async () => {
    const other = await import("./resource");
    vi.resetModules();
    const mine = await import("./resource");

    other.Scope.setResource({ "service.name": "from-other" });
    expect(mine.Scope.resource()["service.name"]).toBe("from-other");

    mine.Scope.setResource({ "service.version": "from-mine" });
    expect(other.Scope.resource()).toEqual(mine.Scope.resource());
  });
});
