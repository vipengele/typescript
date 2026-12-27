import { VipengeleError } from "@vipengele/ts-core-common";
import { describe, expect, it } from "vitest";
import {
  HttpServerConfigError,
  HttpServerStartupError,
  isHttpServerConfigError,
  isHttpServerStartupError,
  isRequestRefusedError,
  RequestRefusedError,
  type StartupProblem,
} from "../index";

const problems: StartupProblem[] = [
  { kind: "reserved_path", document: 2, pointer: "/paths/~1livez", message: "one" },
  { kind: "invalid_document", document: 0, pointer: "", message: "two" },
  { kind: "unknown_operation", document: undefined, pointer: "", message: "three" },
];

describe("HttpServerStartupError", () => {
  it("lists every problem in its message and its problems", () => {
    const error = new HttpServerStartupError(problems);
    expect(error).toBeInstanceOf(VipengeleError);
    expect(error.code).toBe("httpserver.startup");
    expect(error.problems).toEqual(problems);
    expect(error.message).toBe(
      "the server cannot start: 3 problem(s)\n" +
        "- document 2 at /paths/~1livez: reserved_path: one\n" +
        "- document 0: invalid_document: two\n" +
        "- unknown_operation: three",
    );
  });
});

describe("the guards", () => {
  const startup = new HttpServerStartupError(problems);
  const config = new HttpServerConfigError("no documents");

  it("tell the errors apart by code", () => {
    expect(config.code).toBe("httpserver.config");
    expect([startup, config].map(isHttpServerStartupError)).toEqual([true, false]);
    expect([startup, config].map(isHttpServerConfigError)).toEqual([false, true]);
  });

  it("accept the error of another copy of the package, and no plain object", () => {
    expect(isHttpServerStartupError(Object.assign(new Error("x"), { code: "httpserver.startup" }))).toBe(true);
    expect(isHttpServerConfigError(Object.assign(new Error("x"), { code: "httpserver.config" }))).toBe(true);
    expect(isHttpServerStartupError({ code: "httpserver.startup" })).toBe(false);
    expect(isHttpServerConfigError({ code: "httpserver.config" })).toBe(false);
  });
});

describe("RequestRefusedError", () => {
  it("carries what the request is answered with", () => {
    const cause = new Error("gone");
    const errors = [{ in: "path", path: "id", message: "unknown" }] as const;
    const refusal = { status: 401, code: "who", message: "authentication required", headers: { "WWW-Authenticate": "Bearer" }, errors };
    const error = new RequestRefusedError(refusal, { cause });

    expect(error).toBeInstanceOf(VipengeleError);
    expect(error).toMatchObject({ status: 401, code: "who", message: "authentication required", errors, cause });
    expect(error.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("has no header and no field error unless given", () => {
    const error = new RequestRefusedError({ status: 404, code: "not_found", message: "no such pet" });

    expect([...error.headers]).toEqual([]);
    expect(error.errors).toEqual([]);
  });

  it("is told by its mark, which another copy of the package shares, and not by its code", () => {
    const mark = Symbol.for("vipengele:httpserver:request-refused");

    expect(isRequestRefusedError(new RequestRefusedError({ status: 404, code: "httpserver.config", message: "x" }))).toBe(true);
    expect(isRequestRefusedError(Object.assign(new Error("x"), { [mark]: true }))).toBe(true);
    expect(isRequestRefusedError(Object.assign(new Error("x"), { status: 404, code: "not_found" }))).toBe(false);
    expect(isRequestRefusedError({ [mark]: true })).toBe(false);
  });
});
