import { child } from "../document/json";
import type { JsonNode } from "./reader";

/** The most UTF-8 bytes a pointer to a value of a body has. */
export const MAX_POINTER_BYTES = 1024;

const encoder = new TextEncoder();

/**
 * The JSON Pointer (RFC 6901) of `node`, or, when that is longer than 1024 bytes, that of the innermost
 * value around it whose pointer fits. A lone surrogate counts as the three bytes of U+FFFD. The work grows
 * with the depth of `node` alone, however long its names are.
 */
export function pointerOf(node: JsonNode): string {
  const tokens: (string | number)[] = [];
  for (let at: JsonNode = node; at.parent !== undefined; at = at.parent) {
    // Only the root has no token.
    tokens.push(at.token as string | number);
  }
  let pointer = "";
  let bytes = 0;
  for (const token of tokens.reverse()) {
    // A string has at least as many UTF-8 bytes as UTF-16 units, so this spares encoding a long name.
    if (typeof token === "string" && token.length >= MAX_POINTER_BYTES - bytes) {
      break;
    }
    const segment = child("", token);
    bytes += encoder.encode(segment).length;
    if (bytes > MAX_POINTER_BYTES) {
      break;
    }
    pointer += segment;
  }
  return pointer;
}
