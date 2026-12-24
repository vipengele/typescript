import { describe, expect, test } from "vitest";
import { systemClock } from "../time/clock";
import { type Breadcrumb, type BreadcrumbInput, recordBreadcrumb } from "./breadcrumbs";

/** The single breadcrumb `input` records into an empty trail. */
function recordOne(input: unknown): Breadcrumb | undefined {
  const trail: Breadcrumb[] = [];
  recordBreadcrumb(trail, input as BreadcrumbInput);
  return trail[0];
}

describe(recordBreadcrumb.name, () => {
  test("stores every given field", () => {
    expect(recordOne({ message: "GET /orders", category: "http", level: "info", data: { status: 200 }, time: 1_700_000_000_000 })).toEqual({
      time: 1_700_000_000_000,
      message: "GET /orders",
      category: "http",
      level: "info",
      data: { status: 200 },
    });
  });

  test("leaves absent optional fields out rather than undefined", () => {
    const crumb = recordOne({ message: "m", time: 1 });

    expect(Object.keys(crumb as object).sort()).toEqual(["message", "time"]);
  });

  test.for([undefined, Number.NaN, Number.POSITIVE_INFINITY, "1", null])("reads systemClock when time is %o", (time) => {
    const before = systemClock();
    const recorded = recordOne({ message: "m", time })?.time as number;
    const after = systemClock();

    expect(recorded).toBeGreaterThanOrEqual(before);
    expect(recorded).toBeLessThanOrEqual(after);
  });

  test("normalizes data when the breadcrumb is recorded", () => {
    const at = new Date(Date.UTC(2026, 0, 2));

    expect(recordOne({ message: "m", data: { at, tags: new Set(["a"]), size: 10n } })?.data).toEqual({
      at: "2026-01-02T00:00:00.000Z",
      tags: ["a"],
      size: "10n",
    });
  });

  test("deep-freezes the entry, so a caller's later change to its data never reaches the trail", () => {
    const data = { nested: { list: [1, { deep: "x" }] } };

    const crumb = recordOne({ message: "m", data }) as Breadcrumb;
    data.nested.list.push(2);
    (data.nested.list[1] as { deep: string }).deep = "changed";

    expect(crumb.data).toEqual({ nested: { list: [1, { deep: "x" }] } });
    expect(Object.isFrozen(crumb)).toBe(true);
    const nested = (crumb.data as { nested: { list: [number, object] } }).nested;
    expect(Object.isFrozen(nested.list[1])).toBe(true);
  });

  test.for([undefined, null, 42, "m", ["m"]])("drops an input of %o", (input) => {
    expect(recordOne(input)).toBeUndefined();
  });

  test.for([undefined, 42, null, { text: "m" }])("drops an entry whose message is %o", (message) => {
    expect(recordOne({ message, category: "http" })).toBeUndefined();
  });

  test("drops an entry whose fields throw when read, without throwing", () => {
    const input = {
      get message(): string {
        throw new Error("unreadable");
      },
    };

    expect(recordOne(input)).toBeUndefined();
  });

  test.for([
    ["category", 42],
    ["category", null],
    ["level", "verbose"],
    ["level", "off"],
    ["level", "constructor"],
    ["data", "text"],
    ["data", null],
    ["data", [1, 2]],
  ] as const)("leaves out only a %s of %o", ([field, value]) => {
    const crumb = recordOne({ message: "m", time: 1, [field]: value });

    expect(crumb).toEqual({ message: "m", time: 1 });
    expect(Object.hasOwn(crumb as object, field)).toBe(false);
  });
});
