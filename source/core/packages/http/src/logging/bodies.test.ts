import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { createTestSink, Logging } from "@vipengele/ts-core-observability/logger";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { HttpBody } from "../body";
import { compose } from "../chain";
import { createRootContext, type HttpFetch, type HttpRequest } from "../context";
import { dispatch } from "../dispatch";
import { type LoggingFilterOptions, loggingFilter } from "./logging-filter";

const LIMIT = 65_536;
const JSON_TYPE = { "content-type": "application/json" };
const FORM_TYPE = { "content-type": "application/x-www-form-urlencoded" };
const JWT = ['{"alg":"none"}', '{"sub":"alice"}', "signature"].map((part) => btoa(part).replace(/=+$/, "")).join(".");
const NO_RESPONSE_BODY: HttpFetch = async () => new Response(null, { status: 204 });

const encode = (text: string) => new TextEncoder().encode(text);

/** The provider redacts nothing itself, so a record shows the filter's own redaction. */
function setup(options: Partial<LoggingFilterOptions> = {}, level: "info" | "warn" = "info") {
  const sink = createTestSink();
  const time = createManualTime(0);
  const provider = Logging.createProvider((b) =>
    b.ignoreEnvironment().addLevels({ "vipengele.http": level }).addSink(sink).redaction(null),
  );
  const logging = loggingFilter({ logger: provider.logger("vipengele.http"), clock: time.clock, bodies: true, ...options });
  const send = (fetch: HttpFetch, init: Partial<HttpRequest> = {}): Promise<Response> =>
    compose(
      [logging],
      dispatch,
    )(
      createRootContext(
        { url: new URL("https://api.test/things"), method: "POST", headers: new Headers(), ...init },
        fetch,
        ExecutionContext.root(),
      ),
    );
  /** The body fields of the one record written. */
  const logged = (): Record<string, unknown> => {
    expect(sink.records).toHaveLength(1);
    const attributes = sink.records[0]?.attributes ?? {};
    expect(attributes["http.method"]).toBe("POST");
    return Object.fromEntries(Object.entries(attributes).filter(([key]) => /\.body(_size)?$/.test(key)));
  };
  return { sink, time, send, logged };
}

/** The body fields logged for a request body. */
async function loggedRequest(body: HttpBody | null | undefined, headers = {}, options: Partial<LoggingFilterOptions> = {}) {
  const { send, logged } = setup(options);
  await send(NO_RESPONSE_BODY, { body, headers: new Headers(headers) });
  return logged();
}

/** The body fields logged for `response`, once the caller has read `expected` from it. */
async function loggedResponse(response: Response, expected: string, options: Partial<LoggingFilterOptions> = {}) {
  const { send, logged } = setup(options);
  const received = await send(async () => response);
  expect(received).toBe(response);
  expect(await received.text()).toBe(expected);
  return logged();
}

/** A stream whose chunks the test hands over, counting the pulls made of it. */
function controlled() {
  const state = { pulls: 0 };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      pull() {
        state.pulls++;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    state,
    stream,
    push: (text: string) => controller.enqueue(encode(text)),
    close: () => controller.close(),
    fail: (error: unknown) => controller.error(error),
  };
}

/** Hops real macrotasks until `condition` holds. */
async function until(condition: () => boolean): Promise<void> {
  for (let hops = 0; !condition(); hops++) {
    if (hops > 100) {
      throw new Error("the condition never held");
    }
    await new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => {
        port1.close();
        resolve(undefined);
      };
      port2.postMessage(undefined);
    });
  }
}

/** A JSON string literal of exactly `bytes` bytes. */
const jsonOf = (bytes: number) => `"${"a".repeat(bytes - 2)}"`;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("body redaction", () => {
  const NESTED = '{"user":{"name":"ada","password":"hunter2"},"items":[{"access_token":"s3cr3t","n":1}],"none":null}';
  const NESTED_LOGGED = {
    user: { name: "ada", password: "[REDACTED]" },
    items: [{ access_token: "[REDACTED]", n: 1 }],
    none: null,
  };

  test.each(["application/json", "Application/JSON; charset=utf-8", "application/problem+json", "application/vnd.api+JSON ; v=1"])(
    "replaces secret keys at any level of a %s body, both ways",
    async (type) => {
      const headers = { "content-type": type };

      expect(await loggedRequest(NESTED, headers)).toEqual({ "http.request.body": NESTED_LOGGED });
      expect(await loggedResponse(new Response(NESTED, { headers }), NESTED)).toEqual({ "http.response.body": NESTED_LOGGED });
    },
  );

  test("logs a form as names to values, a repeated name as an array, secrets replaced", async () => {
    // biome-ignore lint/security/noSecrets: fake credentials the test asserts never reach a record
    const form = "a=1&a=2&b=x+y&password=hunter2&access_token=s1&access_token=s2";
    const body = { a: ["1", "2"], b: "x y", password: "[REDACTED]", access_token: "[REDACTED]" };

    expect(await loggedRequest(form, FORM_TYPE)).toEqual({ "http.request.body": body });
    expect(await loggedResponse(new Response(form, { headers: FORM_TYPE }), form)).toEqual({ "http.response.body": body });
  });

  test.each([
    ["JSON", '{"__proto__":{"password":"hunter2"},"a":"1"}', JSON_TYPE, { password: "[REDACTED]" }],
    ["form", "__proto__=x&a=1", FORM_TYPE, "x"],
  ])("keeps a __proto__ name of a %s body an own key", async (_label, text, headers, value) => {
    const body = (await loggedRequest(text, headers))["http.request.body"] as Record<string, unknown>;

    expect(Object.getPrototypeOf(body)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(body, "__proto__")?.value).toEqual(value);
    expect(body.a).toBe("1");
  });

  test("replaces a token under a key that is not secret", async () => {
    expect(await loggedRequest(JSON.stringify({ note: `see ${JWT} ok` }), JSON_TYPE)).toEqual({
      "http.request.body": { note: "see [REDACTED] ok" },
    });
    expect(await loggedRequest(new URLSearchParams({ note: JWT }))).toEqual({ "http.request.body": { note: "[REDACTED]" } });
  });

  test.each([
    // biome-ignore lint/security/noSecrets: a fake credential the test asserts never reaches a record
    ["userinfo and a secret parameter", "https://alice:hunter2@b.test/?token=s3cr3t&page=2"],
    // biome-ignore lint/security/noSecrets: a fake credential the test asserts never reaches a record
    ["a password the e-mail detector matches in part", "https://alice:hun!ter$2@b.test/?page=2"],
    // biome-ignore lint/security/noSecrets: a fake credential the test asserts never reaches a record
    ["percent-encoded userinfo", "https://a.test/?next=https%3A%2F%2Falice%3Ahunter2%40b.test%2F&page=2"],
  ])("redacts a URL with %s inside a value", async (_label, url) => {
    for (const logged of [
      await loggedRequest(JSON.stringify({ link: `go "${url}" now` }), JSON_TYPE),
      await loggedRequest(new URLSearchParams({ link: `go ${url} now` })),
    ]) {
      const { link } = logged["http.request.body"] as { link: string };
      expect(link).toContain("page=2");
      expect(link).toContain("REDACTED");
      expect(link).not.toMatch(/alice|hun|ter|s3cr3t/);
    }
  });

  test.each([
    ["a token", JWT],
    // biome-ignore lint/security/noSecrets: a fake credential the test asserts never reaches a record
    ["a URL", "https://alice:hunter2@b.test/x"],
    ["a token inside a URL", `https://b.test/${JWT}`],
  ])("leaves no part of %s that straddles the string cut", async (_label, secret) => {
    for (let kept = 1; kept < secret.length; kept += 3) {
      const text = `${"x".repeat(8192 - kept - 1)} ${secret} ${"z".repeat(200)}`;

      const { note } = (await loggedRequest(JSON.stringify({ note: text }), JSON_TYPE))["http.request.body"] as { note: string };

      expect(note).toMatch(/\[truncated\]$/);
      expect(note).not.toMatch(/alice|hunter2|eyJ/);
    }
  });

  test.each([
    ["see /cb?token=", "abc", "&page=2"],
    ["?token=", "abc", ""],
    ["see /cb?q=a%20b and ?token=", "abc", " now"],
    ["//b.test/#access_token=", "abc", ""],
  ])("redacts a parameter of a URL without a scheme: %s", async (before, secret, after) => {
    const note = `${before}${secret}${after}`;

    expect(await loggedRequest(JSON.stringify({ note }), JSON_TYPE)).toEqual({
      "http.request.body": { note: `${before}[REDACTED]${after}` },
    });
  });

  test("redacts the userinfo of a URL without a scheme, and keeps text that only looks like one", async () => {
    const { note, text } = (await loggedRequest('{"note":"//alice:hunter2@b.test/x","text":"really? yes // no #1"}', JSON_TYPE))[
      "http.request.body"
    ] as Record<string, string>;

    expect(note).not.toMatch(/alice|hunter2/);
    expect(text).toBe("really? yes // no #1");
  });

  test("replaces whole a run holding a URL too long to scan uncut, and keeps the text around it", async () => {
    const run = `https://b.test/${"y".repeat(8192 - 20)}/${JWT}`;

    expect(await loggedRequest(JSON.stringify({ note: `a ${run} z` }), JSON_TYPE)).toEqual({
      "http.request.body": { note: "a [REDACTED] z" },
    });
  });

  test("redacts a token or an e-mail address used as a key, at any level, both ways", async () => {
    const text = JSON.stringify({ sessions: { [JWT]: { created: 1 } }, list: [[{ "ada@example.com": 2 }]] });
    const body = { sessions: { "[REDACTED]": { created: 1 } }, list: [[{ "[REDACTED]": 2 }]] };

    expect(await loggedRequest(text, JSON_TYPE)).toEqual({ "http.request.body": body });
    expect(await loggedResponse(new Response(text, { headers: JSON_TYPE }), text)).toEqual({ "http.response.body": body });
  });

  test("redacts a URL with userinfo used as a key, and replaces whole a run too long to scan", async () => {
    const long = `https://b.test/${"y".repeat(8192)}/${JWT}`;
    const text = JSON.stringify({ "https://alice:hunter2@b.test/x": 1, [long]: 2 });

    expect(await loggedRequest(text, JSON_TYPE)).toEqual({
      "http.request.body": { "https://[REDACTED]:[REDACTED]@b.test/x": 1, "[REDACTED]": 2 },
    });
  });

  test("redacts a token used as a form field name", async () => {
    expect(await loggedRequest(new URLSearchParams({ [JWT]: "1" }))).toEqual({ "http.request.body": { "[REDACTED]": "1" } });
  });

  test("keeps every entry whose redacted key collides with another, earlier or later", async () => {
    const text = JSON.stringify({ "a@example.com": 1, "b@example.com": 2, "[REDACTED]": 3, "[REDACTED]#2": 4, "c@example.com": 5 });

    expect(await loggedRequest(text, JSON_TYPE)).toEqual({
      "http.request.body": { "[REDACTED]#3": 1, "[REDACTED]#4": 2, "[REDACTED]": 3, "[REDACTED]#2": 4, "[REDACTED]#5": 5 },
    });
  });

  test("matches key rules against the names the body holds, not the redacted ones", async () => {
    const redaction = { policy: { keys: ["acct-1"], detectors: [{ pattern: /acct-\d+|password/ }] } };
    const body = '{"acct-1":"a","password":"hunter2"}';

    expect(await loggedRequest(body, JSON_TYPE, { redaction })).toEqual({
      "http.request.body": { "[REDACTED]": "[REDACTED]", "[REDACTED]#2": "[REDACTED]" },
    });
  });

  test("applies the given policy's keys, except and detectors", async () => {
    const redaction = { policy: { keys: ["ssn"], except: ["session_count"], detectors: [{ pattern: /acct-\d+/ }] } };
    const body = '{"ssn":"1","session_count":3,"note":"acct-42 paid","password":"p"}';

    expect(await loggedRequest(body, JSON_TYPE, { redaction })).toEqual({
      "http.request.body": { ssn: "[REDACTED]", session_count: 3, note: "[REDACTED] paid", password: "[REDACTED]" },
    });
  });

  test.each(["grant_type", "grantType", "client_id", "code_verifier", "codeVerifier", "redirect_uri", "redirectUri"])(
    "redacts `code` in an OAuth request marked by %s",
    async (marker) => {
      const fields = { [marker]: "x", code: "abc123" };
      const logged = { [marker]: /^code_?verifier$/i.test(marker) ? "[REDACTED]" : "x", code: "[REDACTED]" };

      expect(await loggedRequest(new URLSearchParams(fields))).toEqual({ "http.request.body": logged });
      expect(await loggedRequest(JSON.stringify(fields), JSON_TYPE)).toEqual({ "http.request.body": logged });
    },
  );

  test("keeps `code` outside an OAuth request, and `error_code` inside one", async () => {
    expect(await loggedRequest('{"code":"NOT_FOUND"}', JSON_TYPE)).toEqual({ "http.request.body": { code: "NOT_FOUND" } });
    expect(await loggedRequest('{"client_id":"a","error_code":"E1"}', JSON_TYPE)).toEqual({
      "http.request.body": { client_id: "a", error_code: "E1" },
    });
    expect(await loggedRequest("null", JSON_TYPE)).toEqual({ "http.request.body": null });
  });

  test("replaces the keys that hold a secret in a body, a number included", async () => {
    const names = [
      "code_verifier",
      "client_assertion",
      "otp",
      "passcode",
      "passphrase",
      "pin",
      "cvv",
      "cvc",
      "ssn",
      "device_code",
      "user_code",
      "verification_uri_complete",
      "auth_req_id",
      "auth_code",
      "saml_response",
      "totp",
      "mfa_code",
      "2fa_code",
      "two_factor_code",
      "one_time_code",
      "sms_code",
      "verification_code",
      "confirmation_code",
      "login_code",
      "reset_code",
      "recovery_code",
      "recovery_codes",
      "backup_code",
      "backup_codes",
      "security_answer",
      "security_code",
      "card_code",
      "card_verification",
      "csc",
      "deviceCode",
      "authReqId",
      "SAMLResponse",
      "twoFactorCode",
      "2faCode",
      "mfaCode",
      "smsCode",
      "verificationUriComplete",
    ];
    const text = JSON.stringify(Object.fromEntries(names.map((name) => [name, 1234])));

    expect(await loggedRequest(text, JSON_TYPE)).toEqual({
      "http.request.body": Object.fromEntries(names.map((name) => [name, "[REDACTED]"])),
    });
  });

  test("redacts only the device code in a device-grant token request", async () => {
    const fields = { grant_type: "device", device_code: "abc123", client_id: "app" };

    expect(await loggedRequest(new URLSearchParams(fields))).toEqual({
      "http.request.body": { ...fields, device_code: "[REDACTED]" },
    });
  });

  test("redacts the codes of a device-authorization response, and keeps the rest", async () => {
    const kept = { verification_uri: "https://a.test/device", expires_in: 1800, interval: 5 };
    const text = JSON.stringify({
      device_code: "abc123",
      user_code: "WDJB-MJHT",
      verification_uri_complete: "https://a.test/device?user_code=WDJB-MJHT",
      ...kept,
    });

    expect(await loggedResponse(new Response(text, { headers: JSON_TYPE }), text)).toEqual({
      "http.response.body": {
        device_code: "[REDACTED]",
        user_code: "[REDACTED]",
        verification_uri_complete: "[REDACTED]",
        ...kept,
      },
    });
  });

  test("keeps the names that hold `code` or `state` without holding a secret", async () => {
    const names = ["error_code", "status_code", "reason_code", "response_code", "country_code", "postal_code", "currency_code", "state"];
    const fields = Object.fromEntries(names.map((name) => [name, "x1"]));

    expect(await loggedRequest(JSON.stringify(fields), JSON_TYPE)).toEqual({ "http.request.body": fields });
  });

  test("lets `except` exempt a body-only key and `code`", async () => {
    const redaction = { policy: { keys: [], except: ["pin", "code"] } };

    expect(await loggedRequest('{"client_id":"a","pin":1234,"code":"c"}', JSON_TYPE, { redaction })).toEqual({
      "http.request.body": { client_id: "a", pin: 1234, code: "c" },
    });
  });

  // The digits are joined from parts so that no scanner reads them as a card number.
  test.each([
    ["of 16 digits", ["41111111", "11111111"].join(""), "[REDACTED]"],
    ["that is negative", ["-41111111", "11111111"].join(""), "-[REDACTED]"],
    ["of 19 digits, past the safe integers", ["411111111", "1111111110"].join(""), "[REDACTED]"],
    ["written with an exponent", ["4.11111111", "1111111e15"].join(""), "[REDACTED]"],
  ])("redacts a card number sent as a JSON number %s", async (_label, number, logged) => {
    const text = `{"card":{"number":${number}}}`;

    expect(await loggedRequest(text, JSON_TYPE)).toEqual({ "http.request.body": { card: { number: logged } } });
  });

  test("keeps as numbers a short one, a decimal, a long one failing Luhn and a 13-digit timestamp", async () => {
    // The timestamp passes Luhn.
    const numbers = [42, -1.5, 41111111111111.5, 1e300, Number(["41111111", "11111112"].join("")), 1700000000008];

    expect(await loggedRequest(JSON.stringify(numbers), JSON_TYPE)).toEqual({ "http.request.body": numbers });
  });

  test("redacts a 19-digit card number where JSON.parse gives the reviver no source text", async () => {
    const parse = JSON.parse;
    vi.spyOn(JSON, "parse").mockImplementation((text, reviver) =>
      parse(text, function (this: unknown, key, value) {
        return reviver === undefined ? value : reviver.call(this, key, value);
      }),
    );
    const number = ["411111111", "1111111110"].join("");

    expect(await loggedRequest(`{"card":${number}}`, JSON_TYPE)).toEqual({ "http.request.body": { card: "[REDACTED]" } });
  });

  test("keeps a 19-digit integer failing Luhn a number", async () => {
    const number = ["411111111", "1111111111"].join("");

    expect(await loggedRequest(`[${number}]`, JSON_TYPE)).toEqual({ "http.request.body": [Number(number)] });
  });

  test("parses intact a string holding escaped quotes or ending in a backslash, beside card digits", async () => {
    const number = ["41111111", "11111111"].join("");
    const text = JSON.stringify({ note: `say "${number}" now`, dir: "c:\\", after: "x" }).replace(/}$/, `,"n":${number}}`);

    expect(await loggedRequest(text, JSON_TYPE)).toEqual({
      "http.request.body": { note: 'say "[REDACTED]" now', dir: "c:\\", after: "x", n: "[REDACTED]" },
    });
  });

  test.each([
    ["quotes", '"'],
    ["escaped quotes", '\\"'],
  ])("gives the size of an invalid JSON body of 64 KiB of %s", async (_label, unit) => {
    const text = unit.repeat(LIMIT / unit.length);

    expect(await loggedRequest(text, JSON_TYPE)).toEqual({ "http.request.body_size": LIMIT });
  });

  const R = "[REDACTED]";
  const SECRET_FIELD = ["password", "hunter2"].join("=");
  const SECRET_URL = `https://${["alice", "hunter2"].join(":")}@b.test/`;
  const NESTED_JSON = JSON.stringify({ password: "hunter2" });

  /** `value` logged as a JSON value, a form value and a JSON key. */
  async function loggedText(value: string): Promise<unknown[]> {
    const json = await loggedRequest(JSON.stringify({ v: value }), JSON_TYPE);
    const form = await loggedRequest(new URLSearchParams({ v: value }));
    const key = await loggedRequest(JSON.stringify({ [value]: 1 }), JSON_TYPE);
    return [
      (json["http.request.body"] as { v: string }).v,
      (form["http.request.body"] as { v: string }).v,
      Object.keys(key["http.request.body"] as object)[0],
    ];
  }

  test.each([
    ["JSON", NESTED_JSON],
    ["JSON holding an OAuth code", JSON.stringify({ grant_type: "x", code: "abc" })],
    ["JSON stringified twice", JSON.stringify(NESTED_JSON)],
    ["JSON stringified twice, its quotes as \\u0022", JSON.stringify(NESTED_JSON).replaceAll('\\"', "\\u0022")],
    ["JSON cut short", NESTED_JSON.slice(0, -4)],
    ["JSON amid prose", `sent ${NESTED_JSON} twice`],
    ["JSON with a space before the colon", NESTED_JSON.replace(":", " : ")],
    ["a form", ["grant_type=refresh_token", "refresh_token=abc"].join("&")],
    ["a form whose first value is empty", `a=&${SECRET_FIELD}`],
    ["a form whose first value is an equals sign", `a==&${SECRET_FIELD}`],
    ["a form after whitespace", `\n ${SECRET_FIELD}`],
  ])("replaces whole a value or key carrying %s", async (_label, text) => {
    expect(await loggedText(text)).toEqual([R, R, R]);
  });

  test.each([
    ["a URL with userinfo", encodeURIComponent(SECRET_URL)],
    ["a URL with userinfo holding a plus", encodeURIComponent("https://alice:hun ter2@localhost/").replace("%20", "+")],
    ["a URL with a secret parameter", encodeURIComponent("https://b.test/?token=s3cr3t")],
    ["an e-mail address", encodeURIComponent("ada@example.com")],
    ["a URL encoded twice", encodeURIComponent(encodeURIComponent(SECRET_URL))],
    ["bytes that are not UTF-8", "a%FFb"],
    ["a malformed escape beside a valid one", "a%20b%zz"],
    ["JSON", encodeURIComponent(NESTED_JSON)],
    ["a form", encodeURIComponent(SECRET_FIELD)],
  ])("replaces a percent-encoded piece holding %s, and keeps the text around it", async (_label, piece) => {
    expect(await loggedText(piece)).toEqual([R, R, R]);
    expect(await loggedText(`go ${piece} now`)).toEqual([`go ${R} now`, `go ${R} now`, `go ${R} now`]);
  });

  test("replaces percent-encoded JSON in a URL parameter, and keeps the parameter after it", async () => {
    const url = `https://b.test/?filter=${encodeURIComponent(NESTED_JSON)}&page=2`;
    const logged = `https://b.test/?filter=${R}&page=2`;

    expect(await loggedText(url)).toEqual([logged, logged, logged]);
  });

  test.each([
    "[info] started",
    "100%",
    "a%20b",
    `${encodeURIComponent("café")}+noir`,
    btoa("four"),
    btoa("fives"),
    "total = 3, count = 4",
    'the "name" field: missing',
    "at 10:30",
    `https://b.test/a%20b?${["page=2", "sort=name"].join("&")}#top`,
    `https://b.test/?next=${encodeURIComponent("https://c.test/x")}`,
  ])("keeps %j byte for byte", async (text) => {
    expect(await loggedText(text)).toEqual([text, text, text]);
  });

  test.each([
    "%25",
    "%25 ",
    "%2525 ",
    "a%20b ",
    "a%40",
    '"',
    '" ',
    " ",
    "a=",
    "=",
    "a%3D&",
    "://a%20",
    `${encodeURIComponent("https://a@b")} `,
  ])("logs a 64 KiB body of %j promptly", async (unit) => {
    const text = JSON.stringify({ v: unit.repeat(Math.floor((LIMIT - 8) / (JSON.stringify(unit).length - 2))) });
    const start = performance.now();

    expect(Object.keys(await loggedRequest(text, JSON_TYPE))).toEqual(["http.request.body"]);
    // Far above the linear cost, far below a quadratic one.
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  test("leaves breadth and depth to the Logger, whose marker counts every entry", async () => {
    const wide = (await loggedRequest(JSON.stringify(Array(150).fill(1)), JSON_TYPE))["http.request.body"] as unknown[];
    const deep = await loggedRequest('{"a":{"b":{"c":{"d":{"e":{"password":"hunter2"}}}}}}', JSON_TYPE);

    expect(wide.at(-1)).toBe("[Truncated: 50 more]");
    expect(JSON.stringify(deep)).toContain("[Truncated]");
    expect(JSON.stringify(deep)).not.toContain("hunter2");
  });
});

describe("request bodies", () => {
  const JSON_BYTES = encode('{"a":1}');
  const padded = new Uint8Array([120, 120, ...JSON_BYTES, 120]);

  test.each<[string, HttpBody]>([
    ["an ArrayBuffer", JSON_BYTES.buffer],
    ["a typed array over part of its buffer", padded.subarray(2, 2 + JSON_BYTES.length)],
    ["a DataView over part of its buffer", new DataView(padded.buffer, 2, JSON_BYTES.length)],
  ])("reads %s", async (_label, body) => {
    expect(await loggedRequest(body, JSON_TYPE)).toEqual({ "http.request.body": { a: 1 } });
    expect(await loggedRequest(body)).toEqual({ "http.request.body_size": 7 });
  });

  test.each<[string, HttpBody, Record<string, string>, number]>([
    ["a string with no content type, in UTF-8 bytes", "héé", {}, 5],
    ["another content type", "a,b", { "content-type": "text/csv" }, 3],
    ["JSON that does not parse", '{"a":', JSON_TYPE, 5],
    ["bytes that are not UTF-8", new Uint8Array([34, 255, 34]), JSON_TYPE, 3],
    ["an empty string", "", JSON_TYPE, 0],
    ["a URLSearchParams sent as text", new URLSearchParams("a=1"), { "content-type": "text/plain" }, 3],
    ["a Blob", new Blob(['{"a":1}'], { type: "application/json" }), JSON_TYPE, 7],
    ["one byte over the limit", jsonOf(LIMIT + 1), JSON_TYPE, LIMIT + 1],
  ])("logs only the size of %s", async (_label, body, headers, size) => {
    expect(await loggedRequest(body, headers)).toEqual({ "http.request.body_size": size });
  });

  test("logs the content of a body of exactly the limit", async () => {
    expect(Object.keys(await loggedRequest(jsonOf(LIMIT), JSON_TYPE))).toEqual(["http.request.body"]);
  });

  test("logs nothing for no body or FormData", async () => {
    expect(await loggedRequest(undefined, JSON_TYPE)).toEqual({});
    expect(await loggedRequest(null, JSON_TYPE)).toEqual({});
    expect(await loggedRequest(new FormData(), JSON_TYPE)).toEqual({});
  });

  test("never reads a stream or an async iterable", async () => {
    const { state, stream } = controlled();
    let iterated = 0;
    const iterable: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => {
        iterated++;
        return { next: async () => ({ done: true, value: undefined }) };
      },
    };

    expect(await loggedRequest(stream, JSON_TYPE)).toEqual({});
    expect(stream.locked).toBe(false);
    expect(state.pulls).toBe(0);
    expect(await loggedRequest(iterable, JSON_TYPE)).toEqual({});
    // Dispatch opens the iterator to send it; the filter does not open it again.
    expect(iterated).toBe(1);
  });

  test("logs the size alone when the policy throws", async () => {
    const validate = () => {
      throw new Error("detector");
    };
    const redaction = { policy: { keys: [], detectors: [{ pattern: /a/, validate }] } };

    expect(await loggedRequest('{"k":"a"}', JSON_TYPE, { redaction })).toEqual({ "http.request.body_size": 9 });
    expect(await loggedResponse(new Response('{"k":"a"}', { headers: JSON_TYPE }), '{"k":"a"}', { redaction })).toEqual({
      "http.response.body_size": 9,
    });
  });

  test("logs the body and content type the filter received when the call throws", async () => {
    const { send, logged } = setup();
    const failure = new TypeError("down");
    const headers = new Headers(JSON_TYPE);
    const fetch: HttpFetch = async () => {
      headers.set("content-type", "text/plain");
      throw failure;
    };

    await expect(send(fetch, { body: '{"a":1}', headers })).rejects.toBe(failure);

    expect(logged()).toEqual({ "http.request.body": { a: 1 } });
  });
});

describe("response bodies", () => {
  test.each([
    [400, "info"],
    [500, "error"],
  ])("logs the body of a %i at %s and hands the caller the same response unread", async (status, level) => {
    const { sink, send, logged } = setup();
    const response = new Response('{"a":1}', { status, headers: JSON_TYPE });

    const received = await send(async () => response);

    expect(received).toBe(response);
    expect(received.bodyUsed).toBe(false);
    expect(await received.json()).toEqual({ a: 1 });
    expect(logged()).toEqual({ "http.response.body": { a: 1 } });
    expect(sink.records[0]?.level).toBe(level);
  });

  test("lets the caller cancel the body it did not read", async () => {
    const { send } = setup();
    const received = await send(async () => new Response('{"a":1}', { headers: JSON_TYPE }));

    await expect(received.body?.cancel()).resolves.toBeUndefined();
  });

  test("logs nothing for a null body, whatever its Content-Length", async () => {
    const headers = { ...JSON_TYPE, "content-length": "12" };

    expect(await loggedResponse(new Response(null, { headers }), "")).toEqual({});
    expect(await loggedResponse(new Response(null, { status: 204 }), "")).toEqual({});
  });

  test.each([
    ["a declared length", { "content-length": "3" }, { "http.response.body_size": 3 }],
    ["no declared length", {}, {}],
    ["a malformed length", { "content-length": "3, 3" }, {}],
    ["a length past the safe integers", { "content-length": "9".repeat(400) }, {}],
    ["an encoded length", { "content-length": "3", "content-encoding": "gzip" }, {}],
  ])("does not clone another content type with %s", async (_label, headers, expected) => {
    const response = new Response("a,b", { headers: { "content-type": "text/csv", ...headers } });
    const clone = vi.spyOn(response, "clone");

    expect(await loggedResponse(response, "a,b")).toEqual(expected);
    expect(clone).not.toHaveBeenCalled();
  });

  test("never reads an event stream", async () => {
    const { send, logged } = setup();
    const { state, stream, push, close } = controlled();

    const received = await send(async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }));

    expect(state.pulls).toBe(0);
    expect(logged()).toEqual({});
    push("data: 1\n\n");
    close();
    expect(await received.text()).toBe("data: 1\n\n");
  });

  test("does not clone a body declared over the limit", async () => {
    const text = jsonOf(LIMIT + 1);
    const response = new Response(text, { headers: { ...JSON_TYPE, "content-length": String(LIMIT + 1) } });
    const clone = vi.spyOn(response, "clone");

    expect(await loggedResponse(response, text)).toEqual({ "http.response.body_size": LIMIT + 1 });
    expect(clone).not.toHaveBeenCalled();
  });

  test("logs the content of a streamed body of exactly the limit", async () => {
    const text = jsonOf(LIMIT);
    const { stream, push, close } = controlled();
    push(text.slice(0, 100));
    push(text.slice(100));
    close();

    const logged = await loggedResponse(new Response(stream, { headers: JSON_TYPE }), text);

    expect(Object.keys(logged)).toEqual(["http.response.body"]);
  });

  test("stops reading one byte past the limit, before the body ends", async () => {
    const text = jsonOf(LIMIT + 1);
    const { send, logged } = setup();
    const { stream, push, close } = controlled();
    push(text);

    const received = await send(async () => new Response(stream, { headers: JSON_TYPE }));

    expect(logged()).toEqual({});
    push("tail");
    close();
    expect(await received.text()).toBe(`${text}tail`);
  });

  test("logs the bytes read of a body that does not parse, over a wrong declared length", async () => {
    const response = new Response("<html>", { headers: { ...JSON_TYPE, "content-length": "99" } });

    expect(await loggedResponse(response, "<html>")).toEqual({ "http.response.body_size": 6 });
  });

  test("gives up on a slow body after one second and leaves the rest to the caller", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { send, logged } = setup();
    const { state, stream, push, close } = controlled();
    const settled = vi.fn();
    const pending = send(async () => new Response(stream, { headers: { ...JSON_TYPE, "content-length": "7" } }));
    void pending.then(settled);
    push('{"a"');
    await until(() => state.pulls > 0 && vi.getTimerCount() === 1);

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const received = await pending;

    expect(logged()).toEqual({ "http.response.body_size": 7 });
    push(":1}");
    close();
    expect(await received.text()).toBe('{"a":1}');
  });

  test("leaves the body read out of http.elapsed, and no timer or listener behind", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, "addEventListener");
    const removed = vi.spyOn(signal, "removeEventListener");
    let now = 0;
    const { sink, send, logged } = setup({ clock: () => now });
    const { stream, push, close } = controlled();
    const pending = send(async () => new Response(stream, { headers: JSON_TYPE }), { signal });
    await until(() => vi.getTimerCount() === 1);
    now = 500;
    push("1");
    close();
    await pending;

    expect(logged()).toEqual({ "http.response.body": 1 });
    expect(sink.records[0]?.attributes["http.elapsed"]).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(removed.mock.calls.map(([type, listener]) => [type, listener])).toEqual(
      added.mock.calls.map(([type, listener]) => [type, listener]),
    );
  });

  test("stops at an abort mid-read, at the level of the response", async () => {
    const { sink, send, logged } = setup();
    const { state, stream, push, close } = controlled();
    const caller = new AbortController();
    const pending = send(async () => new Response(stream, { status: 500, headers: JSON_TYPE }), { signal: caller.signal });
    push('{"a"');
    await until(() => state.pulls > 0);

    caller.abort();
    const received = await pending;

    expect(logged()).toEqual({});
    expect(sink.records[0]?.level).toBe("error");
    push(":1}");
    close();
    expect(await received.text()).toBe('{"a":1}');
  });

  test("does not clone once the caller has aborted", async () => {
    const { send, logged } = setup();
    const response = new Response('{"a":1}', { headers: { ...JSON_TYPE, "content-length": "7" } });
    const clone = vi.spyOn(response, "clone");

    const received = await send(async () => response, { signal: AbortSignal.abort() });

    expect(clone).not.toHaveBeenCalled();
    expect(logged()).toEqual({ "http.response.body_size": 7 });
    expect(await received.text()).toBe('{"a":1}');
  });

  test("resolves with the response when its body errors, the error left to the caller", async () => {
    const { send, logged } = setup();
    const { state, stream, push, fail } = controlled();
    const pending = send(async () => new Response(stream, { headers: JSON_TYPE }));
    push('{"a"');
    await until(() => state.pulls > 0);
    fail(new Error("reset"));

    const received = await pending;

    expect(logged()).toEqual({});
    await expect(received.text()).rejects.toThrow();
  });

  test("logs the size alone of a body already used, and of a stream of something other than bytes", async () => {
    const used = setup();
    const response = new Response("1", { headers: { ...JSON_TYPE, "content-length": "1" } });
    await response.text();
    expect(await used.send(async () => response)).toBe(response);
    expect(used.logged()).toEqual({ "http.response.body_size": 1 });

    const odd = setup();
    const strings = new ReadableStream({
      start: (controller) => controller.enqueue("text"),
    });
    await odd.send(async () => new Response(strings, { headers: JSON_TYPE }));
    expect(odd.logged()).toEqual({});
  });
});

describe("no body is read", () => {
  const body = () => new Response('{"a":1}', { headers: { ...JSON_TYPE, "content-length": "7" } });

  test.each([
    ["by default", { bodies: undefined }, "info", 1],
    ["below the category's level", { bodies: true }, "warn", 0],
  ] as const)("%s", async (_label, options, level, records) => {
    const { sink, send } = setup(options as Partial<LoggingFilterOptions>, level);
    const response = body();
    const clone = vi.spyOn(response, "clone");
    const encoded = vi.spyOn(TextEncoder.prototype, "encode");
    const { state, stream } = controlled();

    await send(async () => response, { body: '{"a":1}', headers: new Headers(JSON_TYPE) });
    await send(async () => new Response(stream, { headers: JSON_TYPE }));

    expect(clone).not.toHaveBeenCalled();
    expect(encoded).not.toHaveBeenCalled();
    expect(state.pulls).toBe(0);
    expect(sink.records).toHaveLength(records * 2);
    expect(JSON.stringify(sink.records)).not.toContain(".body");
  });

  test("but a failing status is read when only its level is enabled", async () => {
    const { send, logged } = setup({}, "warn");

    await send(async () => new Response('{"a":1}', { status: 503, headers: JSON_TYPE }));

    expect(logged()).toEqual({ "http.response.body": { a: 1 } });
  });
});
