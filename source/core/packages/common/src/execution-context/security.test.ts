import { beforeEach, describe, expect, test } from "vitest";
import { isInvalidPrincipalError, isSecurityContextError } from "./errors";
import type { ExecutionContext as Context } from "./node";
import { ExecutionContext, resetRootContext } from "./root";
import { type Principal, systemPrincipal, userPrincipal } from "./security";

const span = { spanContext: () => ({ traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 }) };

function refusal(context: Context, principal: Principal): unknown {
  try {
    context.authenticate(principal);
  } catch (error) {
    return error;
  }
  return undefined;
}

function request(): Context {
  return ExecutionContext.root().newUnitOfWork("request");
}

beforeEach(resetRootContext);

describe("authenticate", () => {
  test("establishes a frozen Security Context naming the principal and the context", () => {
    const context = request();
    expect(context.security).toBeUndefined();

    context.authenticate(userPrincipal("ada"));

    expect(context.security).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
      principal_kind: "user",
      principal_id: "ada",
      executionContextId: context.id,
    });
    expect(Object.isFrozen(context.security)).toBe(true);
  });

  test("reaches every kind of descendant, and neither ancestors nor siblings", () => {
    const context = request();
    const sibling = request();
    context.authenticate(userPrincipal("ada"));

    for (const derived of [context.child("a"), context.child("a").child("b"), context.newUnitOfWork("c"), context.continueFrom({}, "d")]) {
      expect(derived.security).toBe(context.security);
    }
    expect(ExecutionContext.root().security).toBeUndefined();
    expect(sibling.security).toBeUndefined();
  });

  test("reaches a child derived before it, which then runs as the user too", () => {
    const context = request();
    const child = context.child("step");

    context.authenticate(userPrincipal("ada"));

    expect(child.security).toBe(context.security);
    expect(isSecurityContextError(refusal(child, userPrincipal("bob")))).toBe(true);
  });

  test("throws on the root, and on a view of it", () => {
    const root = ExecutionContext.root();

    expect(isSecurityContextError(refusal(root, systemPrincipal("worker")))).toBe(true);
    expect(isSecurityContextError(refusal(root.withSpan(span), systemPrincipal("worker")))).toBe(true);
    expect(root.security).toBeUndefined();
  });

  test.for([userPrincipal("ada"), systemPrincipal("worker")])("throws on a context that already has its own, $kind", (first) => {
    const context = request();
    context.authenticate(first);
    const established = context.security;

    expect(isSecurityContextError(refusal(context, userPrincipal("bob")))).toBe(true);
    expect(isSecurityContextError(refusal(context.withSpan(span), userPrincipal("bob")))).toBe(true);
    expect(context.security).toBe(established);
  });

  test.for([userPrincipal("bob"), systemPrincipal("worker")])("throws for a $kind over an inherited user", (principal) => {
    const context = request();
    context.authenticate(userPrincipal("ada"));

    for (const derived of [context.child("a").child("b"), context.newUnitOfWork("c"), context.continueFrom({}, "d")]) {
      expect(isSecurityContextError(refusal(derived, principal))).toBe(true);
      expect(derived.security).toBe(context.security);
    }
  });

  test.for([userPrincipal("ada"), systemPrincipal("mailer")])("establishes a $kind over an inherited system", (principal) => {
    const daemon = request();
    daemon.authenticate(systemPrincipal("worker"));
    const job = daemon.child("job");

    job.authenticate(principal);

    expect(job.security).toMatchObject({ principal_kind: principal.kind, principal_id: principal.id, executionContextId: job.id });
    expect(daemon.security?.principal_id).toBe("worker");
  });

  test("a user established over a system principal is never changed beneath it", () => {
    const daemon = request();
    daemon.authenticate(systemPrincipal("worker"));
    const job = daemon.child("job");
    job.authenticate(userPrincipal("ada"));

    expect(isSecurityContextError(refusal(job.child("step"), systemPrincipal("worker")))).toBe(true);
  });

  test.for([userPrincipal("bob"), systemPrincipal("worker")])("refuses a user above a child authenticated as a $kind", (principal) => {
    const context = request();
    const step = context.child("step");
    step.authenticate(principal);
    const established = step.security;

    expect(isSecurityContextError(refusal(context, userPrincipal("ada")))).toBe(true);
    expect(isSecurityContextError(refusal(context.withSpan(span), userPrincipal("ada")))).toBe(true);
    expect(context.security).toBeUndefined();
    expect(step.security).toBe(established);
  });

  test.for([userPrincipal("bob"), systemPrincipal("worker")])(
    "refuses a user above a deeper descendant authenticated as a $kind",
    (principal) => {
      const context = request();
      const middle = context.child("a");
      const deep = middle.newUnitOfWork("b");
      deep.authenticate(principal);
      const established = deep.security;

      for (const ancestor of [context, middle]) {
        expect(isSecurityContextError(refusal(ancestor, userPrincipal("ada")))).toBe(true);
        expect(ancestor.security).toBeUndefined();
      }
      expect(deep.security).toBe(established);
    },
  );

  test("establishes a system above an authenticated descendant", () => {
    const context = request();
    const step = context.child("step");
    step.authenticate(userPrincipal("bob"));

    context.authenticate(systemPrincipal("worker"));

    expect(context.security?.principal_id).toBe("worker");
    expect(step.security?.principal_id).toBe("bob");
  });

  test("an authenticated sibling does not refuse a user", () => {
    const context = request();
    context.child("a").authenticate(userPrincipal("bob"));
    const sibling = context.child("b");

    sibling.authenticate(userPrincipal("ada"));

    expect(sibling.security?.principal_id).toBe("ada");
  });

  test("a refused authenticate does not refuse a user on the parent", () => {
    const context = request();
    const step = context.child("step");
    expect(isInvalidPrincipalError(refusal(step, userPrincipal("")))).toBe(true);

    context.authenticate(userPrincipal("ada"));

    expect(step.security).toBe(context.security);
  });
});

describe("a principal's ID", () => {
  test.for(["a", "ada@example.com", "é".repeat(128), "x".repeat(256), "🙂".repeat(64)])("a user may be %j", (id) => {
    const context = request();
    context.authenticate(userPrincipal(id));
    expect(context.security?.principal_id).toBe(id);
  });

  test.for(["", "x".repeat(257), `${"é".repeat(128)}x`, "a\nb", "a\u0000", "a\u007f", "a\u0085", "a\ud800", undefined])(
    "a user may not be %j",
    (id) => {
      const context = request();
      expect(isInvalidPrincipalError(refusal(context, userPrincipal(id as string)))).toBe(true);
      expect(context.security).toBeUndefined();
    },
  );

  test("a system is a valid service name", () => {
    const context = request();
    context.authenticate(systemPrincipal("x".repeat(64)));
    expect(context.security?.principal_kind).toBe("system");
  });

  test.for(["", "x".repeat(65), "a b"])("a system may not be %j", (id) => {
    expect(isInvalidPrincipalError(refusal(request(), systemPrincipal(id)))).toBe(true);
  });

  test("a principal of any other kind is refused", () => {
    expect(isInvalidPrincipalError(refusal(request(), { kind: "admin", id: "ada" } as unknown as Principal))).toBe(true);
  });

  test("a refusal does not repeat the user's ID", () => {
    expect((refusal(request(), userPrincipal("ada\n")) as Error).message).not.toContain("ada");
    const context = request();
    context.child("step").authenticate(userPrincipal("bob"));
    expect((refusal(context, userPrincipal("ada")) as Error).message).not.toContain("ada");
  });
});
