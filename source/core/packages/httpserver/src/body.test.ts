import type { Scheduler } from "@vipengele/ts-core-common";
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { describe, expect, it, vi } from "vitest";
import { createBodyPlanner, readBody } from "./body";
import { readDocuments } from "./document";
import { isRequestRefusedError } from "./errors";

type Json = { readonly [name: string]: unknown };

const MAX = 1_048_576;
const TIMEOUT_MS = 30_000;

/** What a document says of its one operation, whose body and parameters are as given. */
function documentOf(requestBody: Json | undefined, schemas: Json = {}, parameters: readonly Json[] = []) {
  const paths = { "/a": { post: { parameters, ...(requestBody && { requestBody }) } } };
  const read = readDocuments([{ openapi: "3.1.0", info: { title: "t", version: "1" }, components: { schemas }, paths }]);
  const [operation] = read.operations;
  if (operation === undefined || read.problems.length > 0) {
    throw new Error(`the document of a test is refused: ${read.problems.map(({ message }) => message).join()}`);
  }
  return { operation, schemas: read.schemas };
}

/** The plan of that body. */
function planOf(requestBody: Json | undefined, schemas?: Json, parameters?: readonly Json[]) {
  const read = documentOf(requestBody, schemas, parameters);
  return createBodyPlanner(read.schemas)(read.operation);
}

/** The plan of a JSON body of the schema, and how often a text was matched by a pattern in it, or in one of `schemas`. */
function countingMatches(schema: Json, schemas?: Json) {
  const read = documentOf(json(schema), schemas);
  const patterns = read.schemas.flatMap((compiled) => Array.from(compiled.values(), ({ pattern }) => pattern ?? []).flat());
  const spies = patterns.map((pattern) => vi.spyOn(pattern, "test"));
  return {
    plan: createBodyPlanner(read.schemas)(read.operation),
    matches: () => spies.reduce((count, { mock }) => count + mock.calls.length, 0),
  };
}

const content = (types: Json, required = false) => ({ required, content: types });
const json = (schema?: unknown, required = false) => content({ "application/json": schema === undefined ? {} : { schema } }, required);

/** A stream of the chunks, which tells how many were asked for and whether it was cancelled. */
function source(...chunks: (string | Uint8Array)[]) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[state.pulled];
        if (chunk === undefined) {
          controller.close();
          return;
        }
        state.pulled++;
        controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      },
      cancel() {
        state.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

type Sent = {
  readonly type?: string | undefined;
  readonly length?: string;
  readonly encoding?: string;
  readonly max?: number;
  readonly scheduler?: Scheduler;
};

function send(plan: ReturnType<typeof planOf>, body: ReadableStream<Uint8Array> | null | undefined, sent: Sent = {}) {
  const { type = "application/json", length, encoding, max = MAX, scheduler = createManualTime().scheduler } = sent;
  const headers = new Headers(type === "" ? {} : { "Content-Type": type });
  if (length !== undefined) {
    headers.set("Content-Length", length);
  }
  if (encoding !== undefined) {
    headers.set("Content-Encoding", encoding);
  }
  return readBody(plan, body === undefined ? { headers } : { headers, body }, { maxBodyBytes: max, bodyTimeoutMs: TIMEOUT_MS, scheduler });
}

const sendText = (plan: ReturnType<typeof planOf>, text: string | Uint8Array, sent?: Sent) => send(plan, source(text).stream, sent);

async function refusalOf(read: Promise<unknown>) {
  const thrown = await read.then(
    () => undefined,
    (error: unknown) => error,
  );
  return isRequestRefusedError(thrown) ? { status: thrown.status, code: thrown.code } : thrown;
}

const unsupported = { status: 415, code: "unsupported_media_type" };
const tooLarge = { status: 413, code: "body_too_large" };
const timedOut = { status: 408, code: "request_timeout" };

/** A stream of the chunks that then stalls: it neither gives another nor ends. */
function stalling(...chunks: string[]) {
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(new TextEncoder().encode(chunk));
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

const paths = async (read: ReturnType<typeof readBody>) => (await read).failures.map(({ path }) => path);

describe("the body of a request", () => {
  it.each([() => undefined, () => null, () => source().stream, () => source("").stream])(
    "is absent without bytes, whether one is declared or not (%s)",
    async (body) => {
      await expect(send(planOf(json({})), body())).resolves.toEqual({ value: undefined, failures: [] });
      await expect(send(planOf(undefined), body(), { length: "0" })).resolves.toEqual({ value: undefined, failures: [] });
    },
  );

  it("fails a required body that is absent, whatever its content type", async () => {
    await expect(send(planOf(json({}, true)), null, { type: "", length: "2000", max: 1 })).resolves.toEqual({
      value: undefined,
      failures: [{ in: "body", path: "", message: "is required" }],
    });
  });

  it("is refused on an operation that declares none", async () => {
    await expect(refusalOf(sendText(planOf(undefined), "{}"))).resolves.toEqual(unsupported);
  });

  it.each(["", "text/plain", "application", "application/", "/json", "application/json, text/plain", "a b/json"])(
    "is refused under the content type '%s'",
    async (type) => {
      const { stream, state } = source("{}");

      await expect(refusalOf(send(planOf(json({})), stream, { type }))).resolves.toEqual(unsupported);
      expect(state.cancelled).toBe(true);
    },
  );

  it("is matched without parameters and whatever its case", async () => {
    const plan = planOf(content({ "Application/JSON; charset=utf-8": {} }));

    await expect(sendText(plan, "[1]", { type: "APPLICATION/json ; charset=latin1" })).resolves.toEqual({ value: [1], failures: [] });
  });

  it("is taken by its own type before its range, and by its range before any", async () => {
    const plan = planOf(
      content({
        "application/problem+json": { schema: { const: 1 } },
        "application/*": { schema: { const: 2 } },
        "*/*": { schema: { const: 3 } },
      }),
    );

    await expect(paths(sendText(plan, "1", { type: "application/problem+json" }))).resolves.toEqual([]);
    await expect(paths(sendText(plan, "2", { type: "application/json" }))).resolves.toEqual([]);
    await expect(paths(sendText(plan, "3", { type: "text/x+json" }))).resolves.toEqual([]);
    await expect(paths(sendText(plan, "3", { type: "application/json" }))).resolves.toEqual([""]);
  });

  it("reaches the handler as bytes when its declared type is no JSON, unchecked by the schema", async () => {
    const plan = planOf(content({ "text/plain": { schema: { type: "integer" } } }));

    await expect(send(plan, source("a", "", "bc").stream, { type: "text/plain" })).resolves.toEqual({
      value: new TextEncoder().encode("abc"),
      failures: [],
    });
  });

  it("is put together from many chunks of one buffer the sender overwrites, in a buffer of its exact size", async () => {
    const sent = Uint8Array.from({ length: 1000 }, (_, at) => at % 251);
    const chunk = new Uint8Array(1);
    let at = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (at === sent.length) {
            controller.close();
            return;
          }
          chunk.set(sent.subarray(at, ++at));
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );

    const { value } = await send(planOf(content({ "text/plain": {} })), stream, { type: "text/plain" });

    expect(value).toEqual(sent);
    expect((value as Uint8Array).buffer.byteLength).toBe(sent.length);
  });

  it.each([
    undefined,
    true,
    {},
    { type: "string", format: "binary", contentMediaType: "image/png", contentEncoding: "base64", "x-size": 1 },
    { title: "t", description: "d", example: 1, examples: [1], default: 1, deprecated: true, readOnly: true, writeOnly: false },
    { $comment: "c", externalDocs: { url: "u" }, xml: {} },
    { $ref: "#/components/schemas/Free", title: "t" },
    { $ref: "#/components/schemas/Any" },
  ])("is taken as bytes under a range whose schema %j states no rule", async (schema) => {
    const plan = planOf(content({ "image/*": schema === undefined ? {} : { schema } }), {
      Free: { $ref: "#/components/schemas/Binary" },
      Binary: { type: "string", format: "binary" },
      Any: true,
    });

    await expect(sendText(plan, "x", { type: "image/png" })).resolves.toMatchObject({ failures: [] });
  });

  it.each([
    false,
    { type: "integer" },
    { type: ["string"] },
    { format: "byte" },
    { maxLength: 1 },
    { unknown: 1 },
    { $ref: "#/components/schemas/Bounded" },
    { $ref: "#/components/schemas/Never" },
  ])("is refused under a range whose schema %j states a rule, unless it is JSON", async (schema) => {
    const plan = planOf(content({ "*/*": { schema } }), {
      Bounded: { $ref: "#/components/schemas/Short" },
      Short: { maxLength: 1 },
      Never: false,
    });

    await expect(refusalOf(sendText(plan, "x", { type: "image/png" }))).resolves.toEqual(unsupported);
    await expect(sendText(plan, "1")).resolves.toBeDefined();
  });

  it.each(["gzip", "br", "identity, gzip", ""])("is refused under the Content-Encoding '%s'", async (encoding) => {
    const { stream, state } = source("{}");

    await expect(refusalOf(send(planOf(json({})), stream, { encoding }))).resolves.toEqual(unsupported);
    expect(state.cancelled).toBe(true);
  });

  it.each(["identity", " Identity "])("is taken under the Content-Encoding '%s'", async (encoding) => {
    await expect(sendText(planOf(json({})), "[1]", { encoding })).resolves.toEqual({ value: [1], failures: [] });
  });

  it("is absent without bytes, whatever its Content-Encoding", async () => {
    await expect(send(planOf(json({})), source().stream, { encoding: "gzip" })).resolves.toEqual({ value: undefined, failures: [] });
  });

  it("reaches the handler as sent under any Content-Encoding the operation declares as a header", async () => {
    const plan = planOf(content({ "text/plain": {} }), {}, [{ name: "content-encoding", in: "header", schema: {} }]);

    await expect(sendText(plan, "abc", { type: "text/plain", encoding: "gzip" })).resolves.toEqual({
      value: new TextEncoder().encode("abc"),
      failures: [],
    });
  });

  it("is refused under a Content-Encoding the operation declares only as a query parameter", async () => {
    const plan = planOf(json({}), {}, [{ name: "Content-Encoding", in: "query", schema: {} }]);

    await expect(refusalOf(sendText(plan, "{}", { encoding: "gzip" }))).resolves.toEqual(unsupported);
  });

  it("is refused by a Content-Length over the limit without being read", async () => {
    const { stream, state } = source("{}");

    await expect(refusalOf(send(planOf(json({})), stream, { length: "17", max: 16 }))).resolves.toEqual(tooLarge);
    expect(state).toEqual({ pulled: 0, cancelled: true });
  });

  it("has its media type refused before its length", async () => {
    await expect(refusalOf(send(planOf(json({})), source("{}").stream, { type: "text/plain", length: "17", max: 16 }))).resolves.toEqual(
      unsupported,
    );
  });

  it.each([undefined, "1", "many"])("is refused once over the limit with a Content-Length of %s, and read no further", async (length) => {
    const { stream, state } = source('"aaaaaaa', "aaaaaaaaaa", "aaa", '"');

    const sent = { max: 16, ...(length !== undefined && { length }) };
    await expect(refusalOf(send(planOf(json({})), stream, sent))).resolves.toEqual(tooLarge);
    expect(state).toEqual({ pulled: 2, cancelled: true });
  });

  it("is taken at exactly the limit", async () => {
    await expect(sendText(planOf(json({})), '"ab"', { max: 4, length: "4" })).resolves.toEqual({ value: "ab", failures: [] });
  });

  it("is answered the same when its stream cannot be cancelled", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array(2)),
      cancel: () => Promise.reject(new Error("gone")),
    });

    await expect(refusalOf(send(planOf(json({})), stream, { max: 1 }))).resolves.toEqual(tooLarge);
  });

  it.each<[string, (Uint8Array | undefined)[]]>([
    ["at once", [undefined]],
    ["part way", [new Uint8Array([0x5b]), undefined]],
  ])("is refused as the caller's failure when its stream fails %s", async (_, chunks) => {
    const failure = new Error("connection lost");
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        return chunk === undefined ? Promise.reject(failure) : controller.enqueue(chunk);
      },
    });

    const refused = send(planOf(json({})), stream);
    await expect(refused).rejects.toMatchObject({ status: 400, code: "bad_request", cause: failure });
    await expect(refused).rejects.toSatisfy(isRequestRefusedError);
  });

  it.each<[string, string[], Json | undefined]>([
    ["without a byte", [], json({})],
    ["part way", ["[1", ",2"], json({})],
    ["without a byte on an operation that declares none", [], undefined],
  ])("is refused at the time limit when it stalls %s, and is read no further", async (_, chunks, declared) => {
    const time = createManualTime();
    const { stream, state } = stalling(...chunks);
    const settled = vi.fn();

    const refusal = refusalOf(send(planOf(declared), stream, { scheduler: time.scheduler })).finally(settled);
    await time.advance(TIMEOUT_MS - 1);
    expect([settled.mock.calls.length, state.cancelled, time.pendingSleeps]).toEqual([0, false, 1]);
    await time.advance(1);

    await expect(refusal).resolves.toEqual(timedOut);
    expect([state.cancelled, time.pendingSleeps]).toEqual([true, 0]);
  });

  it("has one time limit for the whole of it, which a chunk does not extend", async () => {
    const time = createManualTime();
    let give: (chunk: string) => void = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        give = (chunk) => controller.enqueue(new TextEncoder().encode(chunk));
      },
    });

    const refusal = refusalOf(send(planOf(json({})), stream, { scheduler: time.scheduler }));
    for (const chunk of ["[", "1", ","]) {
      await time.advance(TIMEOUT_MS / 4);
      give(chunk);
    }
    expect(time.pendingSleeps).toBe(1);
    await time.advance(TIMEOUT_MS / 4);

    await expect(refusal).resolves.toEqual(timedOut);
  });

  it.each<[string, () => ReadableStream<Uint8Array> | null, Sent, number]>([
    ["is taken", () => source("[", "1]").stream, {}, 1],
    ["is empty", () => source().stream, {}, 1],
    ["is refused", () => source("[1]").stream, { type: "text/plain" }, 1],
    ["is absent", () => null, {}, 0],
  ])("leaves no timer when it %s", async (_, body, sent, started) => {
    const time = createManualTime();
    const sleep = vi.spyOn(time.scheduler, "sleep");

    await send(planOf(json({})), body(), { ...sent, scheduler: time.scheduler }).catch(() => undefined);

    expect([sleep.mock.calls.length, time.pendingSleeps]).toEqual([started, 0]);
  });

  it.each([
    ['{"a": ', "is not JSON"],
    ["\u{feff}{}", "is not JSON"],
    ['{"a": 1, "a": 2}', "repeats a name"],
    [`${"[".repeat(101)}${"]".repeat(101)}`, "is nested too deeply"],
    [new Uint8Array([0x22, 0xff, 0x22]), "is not UTF-8"],
  ])("fails as a whole for the text %s", async (text, message) => {
    await expect(sendText(planOf(json({ type: "string" })), text)).resolves.toEqual({
      value: undefined,
      failures: [{ in: "body", path: "", message }],
    });
  });

  it("is taken nested 100 levels", async () => {
    await expect(paths(sendText(planOf(json()), `${"[".repeat(100)}${"]".repeat(100)}`))).resolves.toEqual([]);
  });

  it("gives the handler a member named __proto__ as its own", async () => {
    const { value } = await sendText(planOf(json()), '{"__proto__": 1}');

    expect(Object.entries(value as object)).toEqual([["__proto__", 1]]);
  });

  it("is judged by its schema up to the first failure, which is given at its pointer", async () => {
    const plan = planOf(json({ $ref: "#/components/schemas/Pet" }), {
      Pet: { type: "object", required: ["name"], properties: { "a/b": { type: "integer" }, c: { type: "integer" } } },
    });

    await expect(sendText(plan, '{"name": 1, "a/b": "secret", "c": "secret"}')).resolves.toEqual({
      value: undefined,
      failures: [{ in: "body", path: "/a~1b", message: 'does not satisfy "type"' }],
    });
    await expect(paths(sendText(plan, '{"a/b": "secret"}'))).resolves.toEqual([""]);
  });

  it("has only the failure of its schema given when it holds inexact whole numbers too", async () => {
    await expect(paths(sendText(planOf(json({ items: { type: "string" } })), "[9007199254740993, 9007199254740993]"))).resolves.toEqual([
      "/0",
    ]);
  });

  it.each<[string, Json]>([
    ["anyOf", { anyOf: [{ pattern: "a" }, { pattern: "b" }] }],
    ["allOf", { allOf: [{ pattern: "a" }] }],
    ["$ref", { $ref: "#/components/schemas/Patterned" }],
    ["not", { not: { pattern: "b" } }],
  ])("has a string over its maxLength matched by no pattern under %s", async (_, held) => {
    const { plan, matches } = countingMatches({ type: "string", maxLength: 3, ...held }, { Patterned: { pattern: "a" } });

    await expect(paths(sendText(plan, '"aaaa"'))).resolves.toEqual([""]);
    expect(matches()).toBe(0);
    await expect(paths(sendText(plan, '"aaa"'))).resolves.toEqual([]);
    expect(matches()).toBeGreaterThan(0);
  });

  it("has no item of an array its enum refuses matched by a pattern", async () => {
    const { plan, matches } = countingMatches({ type: "array", enum: [["a"]], items: { type: "string", maxLength: 3, pattern: "a" } });

    await expect(paths(sendText(plan, '["a", "a"]'))).resolves.toEqual([""]);
    expect(matches()).toBe(0);
    await expect(paths(sendText(plan, '["a"]'))).resolves.toEqual([]);
    expect(matches()).toBeGreaterThan(0);
  });

  it.each([undefined, true, { type: "object" }, { properties: { id: { type: "integer" } } }])(
    "fails a whole number that cannot be held exactly under the schema %j",
    async (schema) => {
      // 2^53 is held exactly and 2^53 + 1 is not. One written with an exponent or a fraction may be rounded.
      const [inexact, exact] = [String(2n ** 53n + 1n), String(2n ** 53n)];
      const read = sendText(planOf(json(schema)), `{"id": ${inexact}, "list": [1e300, ${exact}, -${inexact}, ${inexact}.0]}`);

      await expect(paths(read)).resolves.toEqual(["/id", "/list/2"]);
    },
  );

  it.each([undefined, { items: { type: "integer", minimum: 1 } }, { items: { type: "number" } }])(
    "fails a number too large to be finite under the schema %j",
    async (schema) => {
      await expect(sendText(planOf(json(schema)), "[1, 1e400]")).resolves.toEqual({
        value: undefined,
        failures: [{ in: "body", path: "/1", message: "is a whole number too large to be held exactly" }],
      });
    },
  );

  it.each<[string, Json, string, string]>([
    ["exclusiveMinimum", { exclusiveMinimum: 0 }, "1e-400", ""],
    ["exclusiveMaximum", { items: { exclusiveMaximum: 1 } }, "[0.5, 0.99999999999999999999]", "/1"],
    ["not", { properties: { a: { not: { const: 1 } } } }, '{"a": 1.00000000000000000001}', "/a"],
    ["oneOf", { oneOf: [{ type: "integer" }, { type: "number" }] }, "1.00000000000000000001", ""],
    ["uniqueItems", { uniqueItems: true }, "[0.1, 0.10000000000000000001]", ""],
  ])("fails a number whose rounded value no longer satisfies %s", async (keyword, schema, text, path) => {
    await expect(sendText(planOf(json(schema)), text)).resolves.toEqual({
      value: undefined,
      failures: [{ in: "body", path, message: expect.stringContaining(keyword) }],
    });
  });

  it("fails a number that satisfies its schema only as rounded", async () => {
    await expect(paths(sendText(planOf(json({ const: 1 })), "1.00000000000000000001"))).resolves.toEqual([""]);
  });

  it("holds the rounded value of a number that satisfies its schema either way", async () => {
    const plan = planOf(json({ type: ["number", "array", "object"], minimum: 0 }));

    await expect(sendText(plan, "1e-400")).resolves.toEqual({ value: 0, failures: [] });
    await expect(sendText(plan, '[1.00000000000000000001, {"a": 0.10000000000000000001}]')).resolves.toEqual({
      value: [1, { a: 0.1 }],
      failures: [],
    });
  });

  it("is judged once when every number is held as written, and twice when one is rounded", async () => {
    const { plan, matches } = countingMatches({ prefixItems: [{ type: "string", maxLength: 3, pattern: "a" }] });

    // 2^60 is held exactly, although JavaScript prints it with other digits.
    await expect(paths(sendText(plan, '["a", 1.50, 1e2, 0.1, -0, 1152921504606846976, 1152921504606846976.0]'))).resolves.toEqual([]);
    expect(matches()).toBe(1);
    await expect(paths(sendText(plan, '["a", 0.10000000000000000001]'))).resolves.toEqual([]);
    expect(matches()).toBe(3);
  });

  it("lists at most 100 inexact whole numbers", async () => {
    const text = `[${Array(150).fill("9007199254740993").join()}]`;

    await expect(paths(sendText(planOf(json()), text))).resolves.toHaveLength(100);
  });
});
