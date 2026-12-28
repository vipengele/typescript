/** What the request and the response side share: the media types of a `content`, and a JSON body. */
import { readJson, type ReadRefusal, type ReadResult, type Schema } from "@vipengele/ts-core-jsonschema";
import { isObject } from "./document/json";
import type { DeclaredMediaType } from "./document/operations";
import type { CompiledSchemas } from "./document/read-documents";
import { mediaTypeOf } from "./document/walk";

/** A type and a subtype, each a token of RFC 9110, in lower case. */
const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;

/** What the body of the media type of one content key is judged by. */
export type ContentPlan = { readonly schema: Schema | undefined };

/** The entries of a `content`, by media type or range, without parameters and in lower case. */
export function planContent(
  schemas: readonly CompiledSchemas[],
  document: number,
  content: readonly DeclaredMediaType[],
): Map<string, ContentPlan> {
  return new Map(
    content.map(({ mediaType, schema }) => {
      const value = schema?.value;
      const compiled = isObject(value) ? schemas[document]?.get(value) : (value as boolean | undefined);
      return [mediaTypeOf(mediaType), { schema: compiled }];
    }),
  );
}

/** The entry of `content` for a body of `type`: the type itself, else its `type/*`, else `*\/*`. */
export function matchMedia<T>(content: ReadonlyMap<string, T> | undefined, type: string): T | undefined {
  if (!MEDIA_TYPE.test(type)) {
    return undefined;
  }
  return content?.get(type) ?? content?.get(`${type.slice(0, type.indexOf("/"))}/*`) ?? content?.get("*/*");
}

/** Whether a body of `type` is read as JSON and checked against its schema. */
export function isJsonType(type: string): boolean {
  return type === "application/json" || type.endsWith("+json");
}

export type ReadBytes = ReadResult | { readonly ok: false; readonly reason: ReadRefusal | "not-utf8" };

/** `readJson` of the text that `bytes` are in UTF-8. */
export function readJsonBytes(bytes: Uint8Array, maxDepth: number): ReadBytes {
  let text: string;
  try {
    // A byte order mark is kept, for the reader to refuse it as `JSON.parse` does.
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, reason: "not-utf8" };
  }
  return readJson(text, maxDepth);
}
