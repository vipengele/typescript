import { systemScheduler } from "@vipengele/ts-core-common";
import type { HttpResponse } from "@vipengele/ts-core-http";
import { OpenApiUnexpectedAnswerError, type OpenApiUnexpectedAnswerErrorDetails } from "./errors";
import type { Method } from "./shape";

const PROBLEM = "application/problem+json";

/** How long a problem may take to be read, since the HTTP client's timeout ends when the response arrives. */
const PROBLEM_DEADLINE_MS = 5_000;

/** How large a problem may be, since it is held in memory whole. */
const MAX_PROBLEM_BYTES = 65_536;

/** The statuses whose answer has no body, whatever its headers say. */
const BODILESS: ReadonlySet<number> = new Set([204, 205, 304]);

/** What a call returns and what it reads, as its request was built. */
export type ExpectedAnswer = {
  readonly method: Method;
  /** The path template. */
  readonly path: string;
  /** The statuses returned besides 2xx. */
  readonly handled: readonly number[];
  /** The media type, or range, expected instead of JSON. */
  readonly accepted?: string | undefined;
  /** The caller's signal. */
  readonly signal?: AbortSignal | undefined;
};

/** A media type in lower case, without its parameters. */
function essence(mediaType: string): string {
  return mediaType.replace(/;.*/s, "").trim().toLowerCase();
}

/** Whether `mediaType` is `application/json` or a `+json` type. */
export function isJsonMediaType(mediaType: string): boolean {
  const type = essence(mediaType);
  return type === "application/json" || type.endsWith("+json");
}

function isTextMediaType(mediaType: string): boolean {
  const type = essence(mediaType);
  return type.startsWith("text/") || type === "application/xml" || type.endsWith("+xml");
}

/** The `charset` parameter of a Content-Type, quoted or not. */
const CHARSET = /;\s*charset\s*=\s*"?([^";\s]+)/i;

/** A decoder for the charset `contentType` declares, or for UTF-8. `undefined` when the charset is unknown. */
function decoderFor(contentType: string): TextDecoder | undefined {
  try {
    return new TextDecoder(CHARSET.exec(contentType)?.[1]);
  } catch {
    return undefined;
  }
}

/** Whether the essence `type` is in `range`: a media type, or a range with a `*` such as `image/*` or `application/*+xml`. */
function matches(range: string, type: string): boolean {
  const expected = essence(range);
  if (expected === "*/*") {
    return type !== "";
  }
  const [start = "", end] = expected.split("*");
  return end === undefined ? type === expected : type.startsWith(start) && type.endsWith(end);
}

function noop(): void {}

/**
 * Cancels a body nobody reads, so its connection is released. The cancellation is not awaited: that of
 * one branch of a tee, which a filter that clones the response leaves behind, settles only once the
 * other branch is cancelled too.
 */
function discard(body: ReadableStream<Uint8Array> | ReadableStreamDefaultReader<Uint8Array> | null): void {
  body?.cancel().catch(noop);
}

/**
 * Whether `body` holds a byte. Waits for the first one or the end, bounded only by the caller's signal,
 * and reads no further, so a body that never ends is left at its first byte.
 */
async function hasBytes(body: ReadableStream<Uint8Array> | null): Promise<boolean> {
  if (body === null) {
    return false;
  }
  const reader = body.getReader();
  let chunk = await reader.read();
  while (!chunk.done && chunk.value.byteLength === 0) {
    chunk = await reader.read();
  }
  discard(reader);
  return !chunk.done;
}

/**
 * The text of `body`, or `undefined` when it has not ended within {@link PROBLEM_DEADLINE_MS} or is longer
 * than {@link MAX_PROBLEM_BYTES}, either of which cancels it.
 */
async function readProblemText(body: ReadableStream<Uint8Array> | null): Promise<string | undefined> {
  if (body === null) {
    return "";
  }
  const reader = body.getReader();
  const settled = new AbortController();
  let expired = false;
  systemScheduler.sleep(PROBLEM_DEADLINE_MS, settled.signal).then(() => {
    expired = true;
    // Ends the pending read at once, as if the body had ended.
    discard(reader);
  }, noop);
  try {
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > MAX_PROBLEM_BYTES) {
        discard(reader);
        return undefined;
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    return expired ? undefined : text + decoder.decode();
  } finally {
    settled.abort();
  }
}

/** The object `text` holds as JSON, or `undefined` when there is no text or it holds no JSON object. */
function parseProblem(text: string | undefined): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(text ?? "");
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Answer `response` gives a call. Its body is returned, read to its end or cancelled.
 *
 * Rejects with an {@link OpenApiUnexpectedAnswerError} for a status the call does not return, a body
 * in a media type or charset it does not read and a JSON body that does not parse. A read that fails rejects as
 * it failed, except that of the problem of a refused status, which leaves the problem out. So does a
 * problem that does not end within {@link PROBLEM_DEADLINE_MS} or is longer than {@link MAX_PROBLEM_BYTES}.
 */
export async function readAnswer(response: HttpResponse, expected: ExpectedAnswer) {
  const { method, path, handled, accepted, signal } = expected;
  const { status, headers, raw } = response;
  const contentType = headers.get("content-type") ?? "";
  const type = essence(contentType);
  const unexpected = (reason: OpenApiUnexpectedAnswerErrorDetails["reason"], problem?: OpenApiUnexpectedAnswerErrorDetails["problem"]) =>
    new OpenApiUnexpectedAnswerError({ status, method: method.toUpperCase(), path, reason, headers, problem });
  const answer = (body: unknown) => ({ status, headers, body });
  const successful = status >= 200 && status < 300;

  if (!successful && !handled.includes(status)) {
    let problem: OpenApiUnexpectedAnswerErrorDetails["problem"];
    if (type === PROBLEM) {
      try {
        problem = parseProblem(await readProblemText(raw.body));
      } catch (error) {
        // A caller who aborts gets the abort, not a report of the answer it gave up on.
        if (signal?.aborted) {
          throw error;
        }
      }
    } else {
      discard(raw.body);
    }
    throw unexpected("status", problem);
  }

  if (method === "head" || BODILESS.has(status)) {
    discard(raw.body);
    return answer(undefined);
  }

  // A named refusal may be JSON whatever the call accepts.
  if (isJsonMediaType(type) && (accepted === undefined || !successful)) {
    const text = await response.text();
    if (text === "") {
      return answer(undefined);
    }
    try {
      return answer(JSON.parse(text));
    } catch {
      // No cause: a parse error quotes the body.
      throw unexpected("body");
    }
  }

  // An event stream may send nothing for as long as it is open, so it is unexpected unread, accepted or not.
  if (type === "text/event-stream") {
    discard(raw.body);
    throw unexpected("media-type");
  }

  if (accepted !== undefined && matches(accepted, type)) {
    let body: string | Blob;
    if (isTextMediaType(accepted)) {
      const decoder = decoderFor(contentType);
      if (decoder === undefined) {
        discard(raw.body);
        throw unexpected("media-type");
      }
      body = decoder.decode(await raw.arrayBuffer());
    } else {
      body = await raw.blob();
    }
    const empty = typeof body === "string" ? body === "" : body.size === 0;
    return answer(empty ? undefined : body);
  }

  // Any other body is unexpected unless it is empty. A problem is read whole, to be reported.
  if (type === PROBLEM) {
    const text = await readProblemText(raw.body);
    if (text !== "") {
      throw unexpected("media-type", parseProblem(text));
    }
  } else if (await hasBytes(raw.body)) {
    throw unexpected("media-type");
  }
  return answer(undefined);
}
