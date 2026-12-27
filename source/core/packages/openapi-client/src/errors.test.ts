import { VipengeleError } from "@vipengele/ts-core-common";
import { serializeError } from "@vipengele/ts-core-common/serialization";
import { describe, expect, test } from "vitest";
import { isOpenApiRequestError, isOpenApiUnexpectedAnswerError, OpenApiRequestError, OpenApiUnexpectedAnswerError } from "./index";

const requestError = () => new OpenApiRequestError({ method: "GET", path: "/things/{id}", location: "path", parameter: "id" });

const unexpectedAnswer = () =>
  new OpenApiUnexpectedAnswerError({
    status: 409,
    method: "PUT",
    path: "/things/{id}",
    reason: "status",
    headers: new Headers({ "x-secret": "header-secret" }),
    problem: { detail: "problem-secret" },
  });

describe("OpenApiRequestError", () => {
  test("names the method, path template, location and parameter", () => {
    const error = requestError();

    expect(error).toBeInstanceOf(VipengeleError);
    expect(error).toMatchObject({ code: "openapi-client.request", method: "GET", path: "/things/{id}", location: "path" });
    expect(error.parameter).toBe("id");
    expect(error.message).toBe('GET /things/{id}: cannot write the path parameter "id"');
    expect(error.cause).toBeUndefined();
  });
});

describe("OpenApiUnexpectedAnswerError", () => {
  test("names the status, method, path template and reason", () => {
    const error = unexpectedAnswer();

    expect(error).toBeInstanceOf(VipengeleError);
    expect(error).toMatchObject({ code: "openapi-client.unexpected-answer", status: 409, method: "PUT", path: "/things/{id}" });
    expect(error.reason).toBe("status");
    expect(error.message).toBe("PUT /things/{id} → 409: unexpected status");
    expect(error.cause).toBeUndefined();
  });

  test("gives the caller the problem and the headers", () => {
    const error = unexpectedAnswer();

    expect(error.problem).toEqual({ detail: "problem-secret" });
    expect(error.headers.get("x-secret")).toBe("header-secret");
  });

  test("has no problem when the answer holds none", () => {
    const error = new OpenApiUnexpectedAnswerError({
      status: 502,
      method: "GET",
      path: "/things",
      reason: "status",
      headers: new Headers(),
    });

    expect(error.problem).toBeUndefined();
  });

  test("keeps the problem and the headers out of JSON and of a serialized error", () => {
    const error = unexpectedAnswer();

    for (const text of [JSON.stringify(error), JSON.stringify(serializeError(error))]) {
      expect(text).not.toContain("problem");
      expect(text).not.toContain("headers");
      expect(text).not.toContain("secret");
    }
  });
});

describe("guards", () => {
  test("each matches its own error alone", () => {
    expect(isOpenApiRequestError(requestError())).toBe(true);
    expect(isOpenApiRequestError(unexpectedAnswer())).toBe(false);
    expect(isOpenApiUnexpectedAnswerError(unexpectedAnswer())).toBe(true);
    expect(isOpenApiUnexpectedAnswerError(requestError())).toBe(false);
  });

  test("match an error of another copy of the package by its code", () => {
    expect(isOpenApiRequestError(Object.assign(new Error(), { code: "openapi-client.request" }))).toBe(true);
    expect(isOpenApiUnexpectedAnswerError(Object.assign(new Error(), { code: "openapi-client.unexpected-answer" }))).toBe(true);
  });

  test("reject a value that is not an Error", () => {
    expect(isOpenApiRequestError({ code: "openapi-client.request" })).toBe(false);
    expect(isOpenApiUnexpectedAnswerError({ code: "openapi-client.unexpected-answer" })).toBe(false);
  });
});
