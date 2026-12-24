import { describe, expect, it, vi } from "vitest";
import type { Level } from "@vipengele/ts-core-common";
import type { Resource } from "@vipengele/ts-core-common/scope";
import { breadcrumbsSuppressed } from "../../breadcrumb-suppression";
import type { ErrorEvent } from "../event";
import { createConsoleTransport } from "./console-transport";
import type { ConsoleLike } from "./console-transport";

function anEvent(level: Level): ErrorEvent {
  return {
    id: "0".repeat(32),
    time: 0,
    level,
    mechanism: { handled: true, source: "capture" },
    attributes: {},
    execution_context: { id: "c1", chain: "c1", entry_point: "root" },
  };
}

const RESOURCE: Resource = Object.freeze({
  "service.name": "checkout",
  "service.version": "1.2.3",
  "service.dist": "web",
  "deployment.environment.name": "production",
  "process.runtime.name": "node",
  "process.runtime.version": "24.0.0",
  "os.type": "linux",
  "os.version": "6.1",
  "browser.name": "chrome",
  "browser.version": "126.0",
  "device.type": "desktop",
});

function aConsole(): ConsoleLike {
  return {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  };
}

describe("createConsoleTransport", () => {
  it.each<[Level, keyof ConsoleLike]>([
    ["fatal", "error"],
    ["error", "error"],
    ["warn", "warn"],
    ["info", "info"],
    ["debug", "debug"],
    ["trace", "debug"],
  ])("writes a %s event to console.%s", (level, method) => {
    const target = aConsole();
    const transport = createConsoleTransport({ console: target });
    const event = anEvent(level);

    transport.send(event, RESOURCE);

    expect(target[method]).toHaveBeenCalledExactlyOnceWith(event);
    for (const other of ["error", "warn", "info", "debug"] as const) {
      if (other !== method) {
        expect(target[other]).not.toHaveBeenCalled();
      }
    }
  });

  it("defaults to globalThis.console", () => {
    const spy = vi.spyOn(globalThis.console, "info").mockImplementation(() => undefined);
    const transport = createConsoleTransport();

    transport.send(anEvent("info"), RESOURCE);

    expect(spy).toHaveBeenCalledWith(anEvent("info"));
    spy.mockRestore();
  });

  it("resolves flush true", async () => {
    const transport = createConsoleTransport({ console: aConsole() });
    await expect(transport.flush()).resolves.toBe(true);
  });

  it("resolves close true", async () => {
    const transport = createConsoleTransport({ console: aConsole() });
    await expect(transport.close()).resolves.toBe(true);
  });

  it("turns send into a no-op after close", async () => {
    const target = aConsole();
    const transport = createConsoleTransport({ console: target });
    await transport.close();

    transport.send(anEvent("error"), RESOURCE);

    expect(target.error).not.toHaveBeenCalled();
  });
});

describe("createConsoleTransport breadcrumb suppression", () => {
  it("calls the console method with breadcrumbs suppressed", () => {
    const seen: boolean[] = [];
    const observe = () => {
      seen.push(breadcrumbsSuppressed());
    };
    const transport = createConsoleTransport({ console: { error: observe, warn: observe, info: observe, debug: observe } });

    transport.send(anEvent("error"), RESOURCE);

    expect(seen).toEqual([true]);
    expect(breadcrumbsSuppressed()).toBe(false);
  });
});
