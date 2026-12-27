import { expect } from "vitest";
import type { CaseRequest, ErrorPlace, Expectation, Question } from "./cases.test-support";

/** What came of sending the request of a case. */
export type Outcome = {
  readonly response: Response;
  /** The handlers that ran. */
  readonly calls: readonly { readonly operation: string; readonly catchAll: boolean }[];
  /** What the authorizer was asked. */
  readonly asked: readonly Question[];
};

/** Fails unless `outcome` is what `expected` says comes of `request`. */
export async function compare(request: CaseRequest, expected: Expectation, { response, calls, asked }: Outcome): Promise<void> {
  const { status, operation, catchAll = false, body } = expected;
  expect(calls, "the handlers that ran").toEqual(operation === undefined ? [] : [{ operation, catchAll }]);
  expect(asked, "what the authorizer was asked").toEqual(expected.asked === undefined ? [] : [expected.asked]);

  if (expected.preflightGranted) {
    expect(response.ok, `a preflight answered ${response.status}`).toBe(true);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(request.headers?.Origin);
    return;
  }
  const answer = await response.text();
  expect(response.status, `the status of ${answer}`).toBe(status);
  if (expected.allow !== undefined) {
    expect((response.headers.get("Allow") ?? "").split(", ").sort(), "Allow").toEqual([...expected.allow].sort());
  }
  if (body !== undefined) {
    expect(answer, "the body").toBe(body);
    return;
  }
  // A response to HEAD has no body on the wire, so there is no problem to read.
  if (response.status < 400 || request.method === "HEAD") {
    expect([expected.code, expected.errors], "code and errors are those of a refusal with a body").toEqual([undefined, undefined]);
    return;
  }
  compareRefusal(expected, response, answer);
}

/** The problem details every refusal has. */
function compareRefusal(expected: Expectation, response: Response, answer: string): void {
  expect(response.headers.get("Content-Type")).toBe("application/problem+json");
  const problem = JSON.parse(answer) as Record<string, unknown>;
  for (const member of ["type", "title", "detail", "instance", "request_id"]) {
    expect(problem[member], `${member} of ${answer}`).toEqual(expect.stringMatching(/./));
  }
  expect(expected.code, "a refusal is expected with its code").toBeDefined();
  expect([problem.status, problem.code]).toEqual([expected.status, expected.code]);
  if (expected.status !== 400) {
    expect(problem, "only a 400 has errors").not.toHaveProperty("errors");
  }
  if (expected.errors !== undefined) {
    expect(places((problem.errors ?? []) as readonly ErrorPlace[]), "the places of the errors").toEqual(places(expected.errors));
  }
}

/** Where the errors are, each place once. */
function places(errors: readonly ErrorPlace[]): string[] {
  return [...new Set(errors.map((error) => JSON.stringify([error.in, error.path])))].sort();
}
