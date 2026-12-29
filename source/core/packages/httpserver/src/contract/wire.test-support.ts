// Cases of what a host does to a request before the server reads it, in the format of the case files. Every host
// adapter is expected to answer them alike. The Worker bundles this file, so it imports no test library.
import { type CaseFile, readCaseFile } from "./cases.test-support";

const ok = { responses: { 200: { description: "ok" } } };
const respond = { status: 200 };

const testCase = (name: string, method: string, target: string, expected: object) => ({
  name,
  documents: ["paths"],
  catchAll: { respond },
  request: { method, target },
  expect: expected,
});

export const WIRE: CaseFile = readCaseFile({
  documents: {
    paths: { openapi: "3.1.0", info: { title: "wire", version: "1" }, paths: { "/a": { get: ok }, "/b": { get: ok } } },
  },
  cases: [
    testCase("a malformed escape is a bad request", "GET", "/%zz", { status: 400, code: "bad_request" }),
    testCase("dot segments are matched as written, so they name no path", "GET", "/a/../b", { status: 404, code: "not_found" }),
    testCase("a method of no operation is not allowed", "PROPFIND", "/a", {
      status: 405,
      code: "method_not_allowed",
      allow: ["GET", "HEAD"],
    }),
  ],
});
