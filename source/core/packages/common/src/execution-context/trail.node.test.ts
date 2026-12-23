import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { detectRuntime, type Runtime } from "../runtime/identity";
import { contextBreadcrumbs, type ExecutionContext as Context } from "./node";
import { ExecutionContext, resetRootContext } from "./root";

vi.mock("../runtime/identity", { spy: true });

function messages(context: Context): string[] {
  return contextBreadcrumbs(context).map((crumb) => crumb.message);
}

beforeEach(resetRootContext);
afterEach(() => {
  vi.mocked(detectRuntime).mockReset();
});

test("in Node a new Unit of Work has a trail of its own, and never the root's", () => {
  const root = ExecutionContext.root();
  root.addBreadcrumb({ message: "root" });
  const first = root.newUnitOfWork("a");
  const second = root.continueFrom({}, "b");
  const nested = first.newUnitOfWork("c");

  first.child("step").addBreadcrumb({ message: "first" });
  second.addBreadcrumb({ message: "second" });
  nested.addBreadcrumb({ message: "nested" });

  expect(messages(root)).toEqual(["root"]);
  expect(messages(first)).toEqual(["first"]);
  expect(messages(second)).toEqual(["second"]);
  expect(messages(nested)).toEqual(["nested"]);
});

test.for<[Runtime, boolean]>([
  ["browser", true],
  ["worker", true],
  ["node", false],
  ["deno", false],
  ["bun", false],
  ["edge", false],
  ["unknown", false],
])("in the runtime %s a new Unit of Work shares the root's trail: %s", ([runtime, shared]) => {
  vi.mocked(detectRuntime).mockReturnValue(runtime);
  const root = ExecutionContext.root();
  root.newUnitOfWork("a").newUnitOfWork("b").addBreadcrumb({ message: "work" });

  expect(messages(root)).toEqual(shared ? ["work"] : []);
});
