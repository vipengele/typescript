import {
  childrenOf,
  isInexactWholeNumber,
  type JsonNode,
  judge,
  plainValue,
  pointerOf,
  readJson,
  type Schema,
  type SchemaObject,
} from "@vipengele/ts-core-jsonschema";
import { isObject, type JsonObject, named } from "./document/json";
import type { DeclaredMediaType, DeclaredOperation } from "./document/operations";
import type { CompiledSchemas } from "./document/read-documents";
import { mediaTypeOf } from "./document/walk";
import { type FieldError, RequestRefusedError } from "./errors";
import type { ServerRequest } from "./pipeline";

const MAX_DEPTH = 100;
const MAX_FAILURES = 100;

/** A type and a subtype, each a token of RFC 9110, in lower case. */
const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;

/** The keywords of a schema that say nothing of the bytes of a body, `x-` extensions aside. */
const ANNOTATIONS = new Set([
  "$ref",
  "contentMediaType",
  "contentEncoding",
  "title",
  "description",
  "example",
  "examples",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$comment",
  "externalDocs",
  "xml",
]);

/** How a body of the media type of one content key is taken. */
type MediaPlan = {
  /** What a JSON body is judged by. */
  readonly schema: Schema | undefined;
  /** Whether a body that is not JSON is taken. It is not under a range whose schema states a rule, which nothing checks. */
  readonly takesBytes: boolean;
};

/** The request body an operation declares. */
export type BodyPlan = {
  readonly required: boolean;
  /** By media type or range, without parameters and in lower case. */
  readonly content: ReadonlyMap<string, MediaPlan>;
};

export type ReadBody = {
  /**
   * For the handler: the value of a JSON body, the bytes of any other, and `undefined` when there is no body
   * or it has a failure.
   */
  readonly value: unknown;
  /** At most 100. No message quotes the body. */
  readonly failures: readonly FieldError[];
};

/**
 * Returns what plans the request body of an operation, `undefined` for one that declares none. `schemas`
 * are those of each document, all of which compile.
 */
export function createBodyPlanner(schemas: readonly CompiledSchemas[]): (operation: DeclaredOperation) => BodyPlan | undefined {
  const written = new Map<SchemaObject, JsonObject>(schemas.flatMap((compiled) => Array.from(compiled, ([from, to]) => [to, from])));

  /** Whether the schema, or one its `$ref` leads to, restricts a body. No `$ref` chain of a served document is a cycle. */
  const statesRule = (schema: Schema | undefined): boolean => {
    for (let at = schema; at !== undefined && at !== true; at = at.$ref) {
      if (at === false || !named(written.get(at)).every(isAnnotation)) {
        return true;
      }
    }
    return false;
  };

  const planMedia = (document: number, { mediaType, schema }: DeclaredMediaType): [string, MediaPlan] => {
    const key = mediaTypeOf(mediaType);
    const value = schema?.value;
    const compiled = isObject(value) ? schemas[document]?.get(value) : (value as boolean | undefined);
    return [key, { schema: compiled, takesBytes: !(key.endsWith("/*") && statesRule(compiled)) }];
  };

  return ({ document, requestBody }) =>
    requestBody && {
      required: requestBody.required,
      content: new Map(requestBody.content.map((media) => planMedia(document, media))),
    };
}

function isAnnotation([keyword, value]: [string, unknown]): boolean {
  if (keyword === "type") {
    return value === "string";
  }
  if (keyword === "format") {
    return value === "binary";
  }
  return ANNOTATIONS.has(keyword) || keyword.startsWith("x-");
}

/**
 * Reads the body of a request: its media type is checked first, then its size as it arrives, then its JSON
 * and its schema. What the stream of the body fails with is thrown as it is.
 *
 * @throws RequestRefusedError 415 for a body of a media type that is not taken, and 413 for one of more
 * than `maxBytes` bytes. The rest of the body is then not read.
 */
export async function readBody(
  plan: BodyPlan | undefined,
  { headers, body }: Pick<ServerRequest, "headers" | "body">,
  maxBytes: number,
): Promise<ReadBody> {
  const reader = body?.getReader();
  const refuse = (status: number, code: string, message: string): never => {
    // Not awaited, and a failure to cancel changes nothing of the answer.
    reader?.cancel().catch(() => undefined);
    throw new RequestRefusedError({ status, code, message });
  };
  const tooLarge = () => refuse(413, "body_too_large", "the body is too large");
  /** The next bytes, or `undefined` at the end of the body. */
  const next = async (): Promise<Uint8Array | undefined> => {
    for (let read = await reader?.read(); read !== undefined && !read.done; read = await reader?.read()) {
      if (read.value.length > 0) {
        return read.value;
      }
    }
    return undefined;
  };

  // A length over the limit says there is a body, which then need not be read to be refused.
  const overLength = reader !== undefined && Number(headers.get("content-length")) > maxBytes;
  let chunk = overLength ? undefined : await next();
  if (chunk === undefined && !overLength) {
    return plan?.required ? failed("", "is required") : { value: undefined, failures: [] };
  }

  const type = mediaTypeOf(headers.get("content-type") ?? "");
  const range = `${type.slice(0, type.indexOf("/"))}/*`;
  const media = MEDIA_TYPE.test(type) ? (plan?.content.get(type) ?? plan?.content.get(range) ?? plan?.content.get("*/*")) : undefined;
  const json = type === "application/json" || type.endsWith("+json");
  if (media === undefined || !(json || media.takesBytes)) {
    return refuse(415, "unsupported_media_type", "unsupported media type");
  }
  if (overLength) {
    return tooLarge();
  }

  const chunks: Uint8Array[] = [];
  let size = 0;
  for (; chunk !== undefined; chunk = await next()) {
    size += chunk.length;
    if (size > maxBytes) {
      return tooLarge();
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of chunks) {
    bytes.set(part, at);
    at += part.length;
  }
  return json ? readJsonBody(media.schema, bytes) : { value: bytes, failures: [] };
}

function failed(path: string, message: string): ReadBody {
  return { value: undefined, failures: [{ in: "body", path, message }] };
}

function readJsonBody(schema: Schema | undefined, bytes: Uint8Array): ReadBody {
  let text: string;
  try {
    // A byte order mark is kept, for the reader to refuse it as `JSON.parse` does.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return failed("", "is not UTF-8");
  }
  const read = readJson(text, MAX_DEPTH);
  if (!read.ok) {
    const messages = { malformed: "is not JSON", "repeated-name": "repeats a name", "too-deep": "is nested too deeply" };
    return failed("", messages[read.reason]);
  }

  const judgement = schema === undefined ? undefined : judge(schema, read.root, { allErrors: true });
  const failures: FieldError[] =
    judgement?.valid === false ? judgement.failures.map(({ pointer, message }) => ({ in: "body", path: pointer, message })) : [];
  const pending: JsonNode[] = [read.root];
  // The list grows while it is gone through.
  for (const node of pending) {
    if (failures.length >= MAX_FAILURES) {
      break;
    }
    if (node.kind === "number" && isInexactWholeNumber(node.text)) {
      failures.push({ in: "body", path: pointerOf(node), message: "is a whole number too large to be held exactly" });
    }
    for (const child of childrenOf(node)) {
      pending.push(child);
    }
  }
  return { value: failures.length === 0 ? plainValue(read.root) : undefined, failures };
}
