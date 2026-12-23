import { beforeEach, expect, test } from "vitest";
import { contextBreadcrumbs } from "./node";
import { ExecutionContext, resetRootContext } from "./root";

beforeEach(resetRootContext);

test("in a page every context records into the root's one trail", () => {
  const root = ExecutionContext.root();
  const first = root.newUnitOfWork("a");
  const second = root.continueFrom({ correlationId: "corr-1" }, "b");

  root.addBreadcrumb({ message: "root" });
  first.addBreadcrumb({ message: "first" });
  second.child("step").addBreadcrumb({ message: "second" });

  for (const context of [root, first, second]) {
    expect(contextBreadcrumbs(context).map((crumb) => crumb.message)).toEqual(["root", "first", "second"]);
  }
});
