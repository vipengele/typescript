import { type Scheduler, systemScheduler } from "@vipengele/ts-core-common";
import {
  isInexactWholeNumber,
  type Judgement,
  judge,
  plainValue,
  pointerOf,
  type Schema,
  type SchemaObject,
} from "@vipengele/ts-core-jsonschema";
import { type ContentPlan, isJsonType, matchMedia, planContent, readJsonBytes, statesRule } from "./content";
import type { JsonObject } from "./document/json";
import type { DeclaredOperation } from "./document/operations";
import type { CompiledSchemas } from "./document/read-documents";
import { mediaTypeOf } from "./document/walk";
import { type FieldError, RequestRefusedError } from "./errors";
import type { ServerRequest } from "./pipeline";
import { judgeRounded, valuesIn } from "./rounding";
import type { ServerDefinition } from "./server";

const MAX_DEPTH = 100;
const MAX_FAILURES = 100;

/** How a body of the media type of one content key is taken. */
type MediaPlan = ContentPlan & {
  /** Whether a body that is not JSON is taken. It is not under a range whose schema states a rule, which nothing checks. */
  readonly takesBytes: boolean;
};

/** The request body an operation declares. */
export type BodyPlan = {
  readonly required: boolean;
  /** By media type or range, without parameters and in lower case. */
  readonly content: ReadonlyMap<string, MediaPlan>;
  /** Whether the operation declares the header `Content-Encoding`, and so decodes the body itself. */
  readonly takesEncoded: boolean;
};

export type ReadBody = {
  /**
   * For the handler: the value of a JSON body, the bytes of any other, and `undefined` when there is no body
   * or it has a failure.
   */
  readonly value: unknown;
  /** The first failure of a body its schema refuses, and at most 100 otherwise. No message quotes the body. */
  readonly failures: readonly FieldError[];
};

/** What bounds the body of a request. */
export type BodyLimits = Pick<ServerDefinition, "maxBodyBytes" | "bodyTimeoutMs"> & {
  /** What the time limit is measured with: the timers of the runtime unless given. */
  readonly scheduler?: Scheduler;
};

/** A body that arrived whole and is of a media type that is taken. */
type ArrivedBody = { readonly bytes: Uint8Array; readonly json: boolean; readonly schema: Schema | undefined };

/**
 * Returns what plans the request body of an operation, `undefined` for one that declares none. `schemas`
 * are those of each document, all of which compile.
 */
export function createBodyPlanner(schemas: readonly CompiledSchemas[]): (operation: DeclaredOperation) => BodyPlan | undefined {
  const written = new Map<SchemaObject, JsonObject>(schemas.flatMap((compiled) => Array.from(compiled, ([from, to]) => [to, from])));

  const planMedia = ([key, { schema }]: [string, ContentPlan]): [string, MediaPlan] => [
    key,
    {
      schema,
      takesBytes: !(
        key.endsWith("/*") &&
        statesRule(
          schema,
          (at) => written.get(at),
          (at) => at.$ref,
        )
      ),
    },
  ];

  return ({ document, requestBody, parameters }) =>
    requestBody && {
      required: requestBody.required,
      content: new Map(Array.from(planContent(schemas, document, requestBody.content), planMedia)),
      takesEncoded: parameters.some(({ name, in: place }) => place === "header" && name.toLowerCase() === "content-encoding"),
    };
}

/**
 * Reads the body of a request: its media type and content encoding are checked first, then its size as it
 * arrives, then its JSON and its schema, up to the first failure.
 *
 * @throws RequestRefusedError 415 for a body of a media type or content encoding that is not taken, 413 for one of more than
 * `maxBodyBytes` bytes, 408 for one that has not arrived whole after `bodyTimeoutMs`, its first byte included, and
 * 400 for one whose stream fails, as it does when the caller disconnects. The rest of the body is then not read.
 */
export async function readBody(
  plan: BodyPlan | undefined,
  { headers, body }: Pick<ServerRequest, "headers" | "body">,
  { maxBodyBytes, bodyTimeoutMs, scheduler = systemScheduler }: BodyLimits,
): Promise<ReadBody> {
  const absent: ReadBody = plan?.required ? failed("", "is required") : { value: undefined, failures: [] };
  const reader = body?.getReader();
  if (reader === undefined) {
    return absent;
  }
  const refuse = (status: number, code: string, message: string, options?: ErrorOptions): never => {
    // Not awaited, and a failure to cancel changes nothing of the answer.
    reader.cancel().catch(() => undefined);
    throw new RequestRefusedError({ status, code, message }, options);
  };
  const tooLarge = () => refuse(413, "body_too_large", "the body is too large");
  /** The next bytes, or `undefined` at the end of the body. */
  const next = async (): Promise<Uint8Array | undefined> => {
    const pull = () => reader.read().catch((cause: unknown) => refuse(400, "bad_request", "the body did not arrive whole", { cause }));
    for (let read = await pull(); !read.done; read = await pull()) {
      if (read.value.length > 0) {
        return read.value;
      }
    }
    return undefined;
  };

  /** The body once it is whole, or `undefined` when it has no bytes. */
  const arrive = async (): Promise<ArrivedBody | undefined> => {
    // A length over the limit says there is a body, which then need not be read to be refused.
    const overLength = Number(headers.get("content-length")) > maxBodyBytes;
    let chunk = overLength ? undefined : await next();
    if (chunk === undefined && !overLength) {
      return undefined;
    }

    const type = mediaTypeOf(headers.get("content-type") ?? "");
    const media = matchMedia(plan?.content, type);
    const json = isJsonType(type);
    if (media === undefined || !(json || media.takesBytes)) {
      return refuse(415, "unsupported_media_type", "unsupported media type");
    }
    // Nothing here decodes a body, so a handler that does not ask for the encoding would take encoded bytes for plain ones.
    if (!plan?.takesEncoded && (headers.get("content-encoding") ?? "identity").toLowerCase() !== "identity") {
      return refuse(415, "unsupported_media_type", "unsupported content encoding");
    }
    if (overLength) {
      return tooLarge();
    }

    // Each chunk is copied as it arrives: a chunk kept costs far more than its bytes, and a sender may reuse its buffer.
    let buffer = new Uint8Array(0);
    let size = 0;
    for (; chunk !== undefined; chunk = await next()) {
      const end = size + chunk.length;
      if (end > maxBodyBytes) {
        return tooLarge();
      }
      if (end > buffer.length) {
        const grown = new Uint8Array(Math.min(maxBodyBytes, Math.max(end, buffer.length * 2)));
        grown.set(buffer);
        buffer = grown;
      }
      buffer.set(chunk, size);
      size = end;
    }
    // A copy, so that the handler gets no room of the buffer beyond the body.
    const bytes = buffer.slice(0, size);
    return { bytes, json, schema: media.schema };
  };

  // Ends the timer of a body that arrived or was refused.
  const settled = new AbortController();
  let arrived: ArrivedBody | undefined;
  try {
    // The whole read is raced once: a race for each chunk would keep something of every chunk until the limit.
    arrived = await Promise.race([
      arrive(),
      scheduler.sleep(bodyTimeoutMs, settled.signal).then(() => refuse(408, "request_timeout", "the body took too long to arrive")),
    ]);
  } finally {
    settled.abort();
  }
  if (arrived === undefined) {
    return absent;
  }
  return arrived.json ? readJsonBody(arrived.schema, arrived.bytes) : { value: arrived.bytes, failures: [] };
}

function failed(path: string, message: string): ReadBody {
  return { value: undefined, failures: [{ in: "body", path, message }] };
}

function readJsonBody(schema: Schema | undefined, bytes: Uint8Array): ReadBody {
  const read = readJsonBytes(bytes, MAX_DEPTH);
  if (!read.ok) {
    const messages = {
      "not-utf8": "is not UTF-8",
      malformed: "is not JSON",
      "repeated-name": "repeats a name",
      "too-deep": "is nested too deeply",
    };
    return failed("", messages[read.reason]);
  }

  // Not with `allErrors`, under which a string over its `maxLength` is still matched by the patterns of the subschemas.
  const judgement = schema === undefined ? undefined : judge(schema, read.root);
  if (judgement?.valid === false) {
    return refusedBy(judgement);
  }
  const failures: FieldError[] = [];
  for (const node of valuesIn(read.root)) {
    if (failures.length >= MAX_FAILURES) {
      break;
    }
    if (node.kind === "number" && isInexactWholeNumber(node.text)) {
      failures.push({ in: "body", path: pointerOf(node), message: "is a whole number too large to be held exactly" });
    }
  }
  if (failures.length > 0) {
    return { value: undefined, failures };
  }
  const rounded = schema === undefined ? undefined : judgeRounded(schema, read.root);
  return rounded?.valid === false ? refusedBy(rounded) : { value: plainValue(read.root), failures: [] };
}

function refusedBy({ failures }: Extract<Judgement, { valid: false }>): ReadBody {
  return { value: undefined, failures: failures.map(({ pointer, message }) => ({ in: "body", path: pointer, message })) };
}
