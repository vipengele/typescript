import { expect } from "vitest";
import * as api from "../index";
import type { CaseFile, CaseRequest, ContractCase } from "./cases.test-support";
import { compare, type Outcome } from "./compare.test-support";
import { buildCaseServer, type Observed, problemsOf } from "./server.test-support";

/** What came of a case: that of its request, or the problems its server fails to start with. */
export type Came = Outcome | { readonly problems: unknown };

/** Builds the server of a case and, unless the case is one of start-up, sends it `request`. */
export type Send = (file: CaseFile, testCase: ContractCase, request: CaseRequest | undefined) => Promise<Came>;

/**
 * Sends a request to a built server the way a host adapter hands it over, the target exactly as written and
 * no header added that changes the answer. The headers hold the `Host`, and the body is sent with its length.
 */
export function sendToHandle(server: api.HttpServer, { method, target, headers, body }: CaseRequest): Promise<Response> {
  const sent = new Headers(headers);
  if (body !== undefined) {
    sent.set("Content-Length", String(new TextEncoder().encode(body).length));
  }
  return server.handle({ method, target, headers: sent, body: body === undefined ? null : new Blob([body]).stream() });
}

/** Builds and calls the server in the runtime of the tests. */
export const runInProcess: Send = async (file, testCase, request) => {
  const observed: Observed = { calls: [], asked: [] };
  const build = () => buildCaseServer(api, file.documents, testCase, observed);
  if (request === undefined) {
    return { problems: problemsOf(api, build) };
  }
  return { response: await sendToHandle(build(), request), ...observed };
};

/** The members of a case's `server` that the builder is configured with. A case with another cannot run. */
const SUPPORTED_SERVER_MEMBERS: ReadonlySet<string> = new Set([
  "authenticator",
  "authorizer",
  "allowedHosts",
  "allowedOrigins",
  "cors",
  "maxBodyBytes",
]);

export function unsupportedServerMembers({ server = {} }: ContractCase): string[] {
  return Object.keys(server).filter((name) => !SUPPORTED_SERVER_MEMBERS.has(name));
}

/** Runs a case through `send` and fails unless what comes of it is what it expects. */
export async function runCase(file: CaseFile, testCase: ContractCase, send: Send = runInProcess): Promise<void> {
  if (testCase.startup !== undefined) {
    const { problems } = (await send(file, testCase, undefined)) as { readonly problems: unknown };
    expect(problems, "the kinds of problem").toEqual([...testCase.startup.problems].sort());
    return;
  }

  const request = testCase.request as CaseRequest;
  const hasHost = Object.keys(request.headers ?? {}).some((name) => name.toLowerCase() === "host");
  const headers = hasHost ? { ...request.headers } : { Host: "localhost", ...request.headers };
  const outcome = (await send(file, testCase, { ...request, headers })) as Outcome;
  await compare(request, testCase.expect as NonNullable<ContractCase["expect"]>, outcome);
}
