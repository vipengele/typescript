import { describe, expect, it } from "vitest";
import { RequestRefusedError, type RequestRefusal } from "./errors";
import { problemResponse } from "./problem";

const answer = (refusal: Partial<RequestRefusal>) =>
  problemResponse(new RequestRefusedError({ status: 400, code: "c", message: "m", ...refusal }), "/a b", "id");

describe("problemResponse", () => {
  it("answers problem details with the members of the Go server", async () => {
    const errors = [{ in: "query", path: "q", message: "bad", extra: 1 } as const];
    const response = answer({ status: 413, errors });

    expect(response.status).toBe(413);
    expect(Object.fromEntries(response.headers)).toEqual({
      "cache-control": "no-store",
      "content-type": "application/problem+json",
      "x-content-type-options": "nosniff",
    });
    expect(await response.text()).toBe(
      '{"type":"about:blank","title":"Request Entity Too Large","status":413,"detail":"m","instance":"/a b","code":"c","request_id":"id","errors":[{"in":"query","path":"q","message":"bad"}]}',
    );
  });

  it("keeps the headers of the refusal, but for those of the body", () => {
    const headers = { "Cache-Control": "max-age=1", "X-Content-Type-Options": "x", "Content-Type": "text/plain", Allow: "GET" };
    const response = answer({ headers: { ...headers, "Content-Length": "1", "Transfer-Encoding": "chunked" } });

    expect(Object.fromEntries(response.headers)).toEqual({
      allow: "GET",
      "cache-control": "max-age=1",
      "content-type": "application/problem+json",
      "x-content-type-options": "x",
    });
  });

  it("gives a redirection none of the headers of the refusal", () => {
    const response = answer({ status: 302, headers: { Location: "/" } });

    expect([response.status, response.headers.get("Location")]).toEqual([302, null]);
  });

  it.each([0, 101, 199, 600, 400.5, Number.NaN])("answers 500 for the status %s", async (status) => {
    const response = answer({ status });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ status: 500, title: "Internal Server Error", code: "c", detail: "m" });
  });

  it("has an empty title for a status without a text", async () => {
    expect(await answer({ status: 299 }).json()).toMatchObject({ title: "" });
  });

  it.each([204, 205, 304])("sends no body with the status %s", (status) => {
    expect(answer({ status }).body).toBeNull();
  });
});
