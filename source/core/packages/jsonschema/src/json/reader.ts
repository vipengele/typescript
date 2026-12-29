/** Where a node is: the array or object holding it and its index or name there. The root has neither. */
type Place = { readonly parent: JsonContainer | undefined; readonly token: string | number | undefined };

export type JsonNull = Place & { readonly kind: "null" };
export type JsonBoolean = Place & { readonly kind: "boolean"; readonly value: boolean };
/** A number keeps the text it is written as, since a JavaScript number can round it. */
export type JsonNumber = Place & { readonly kind: "number"; readonly text: string };
export type JsonString = Place & { readonly kind: "string"; readonly value: string };
export type JsonArray = Place & { readonly kind: "array"; readonly items: JsonNode[] };
/** The members are in the order of the text. */
export type JsonObjectNode = Place & { readonly kind: "object"; readonly members: Map<string, JsonNode> };
export type JsonContainer = JsonArray | JsonObjectNode;
export type JsonNode = JsonNull | JsonBoolean | JsonNumber | JsonString | JsonContainer;

/** An array or object that is still read. */
type Open = (Omit<JsonArray, "items"> & { items: JsonNode[] }) | (Omit<JsonObjectNode, "members"> & { members: Map<string, JsonNode> });

/** Of every object without members, since a `Map` of its own takes many times the two bytes of `{}`. Nothing is added to it. */
const NO_MEMBERS = new Map<string, JsonNode>();

/** Why a text is refused. None of them quotes the text, which must not reach a log. */
export type ReadRefusal = "malformed" | "repeated-name" | "too-deep";
export type ReadResult = { readonly ok: true; readonly root: JsonNode } | { readonly ok: false; readonly reason: ReadRefusal };

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const LITERALS = ["true", "false", "null"] as const;

/**
 * Reads `text` as JSON, refusing what `JSON.parse` refuses, an object that repeats a name, and more than
 * `maxDepth` levels of arrays and objects (`[]` is one). The call stack does not grow with the nesting, and
 * the time is linear in the length of the text.
 *
 * A text too deep is refused as that where the limit is passed. A repeated name is reported only for a text
 * that is otherwise read to its end, so that the other refusals do not depend on where the name is.
 */
export function readJson(text: string, maxDepth: number): ReadResult {
  let at = 0;
  let depth = 0;
  let repeated = false;
  let root: JsonNode | undefined;
  let open: Open | undefined;
  let token: string | number | undefined;

  const skipSpace = (): void => {
    while (text[at] === " " || text[at] === "\n" || text[at] === "\r" || text[at] === "\t") {
      at++;
    }
  };

  /** The string starting here, decoded and checked by `JSON.parse`, or `undefined` when none does. */
  const readString = (): string | undefined => {
    if (text[at] !== '"') {
      return undefined;
    }
    let end = at + 1;
    while (end < text.length && text[end] !== '"') {
      end += text[end] === "\\" ? 2 : 1;
    }
    try {
      const value = JSON.parse(text.slice(at, end + 1)) as string;
      at = end + 1;
      return value;
    } catch {
      return undefined;
    }
  };

  const readScalar = (): JsonNode | undefined => {
    if (text[at] === '"') {
      const value = readString();
      return value === undefined ? undefined : { kind: "string", value, parent: open, token };
    }
    const literal = LITERALS.find((word) => text.startsWith(word, at));
    if (literal !== undefined) {
      at += literal.length;
      return literal === "null"
        ? { kind: "null", parent: open, token }
        : { kind: "boolean", value: literal === "true", parent: open, token };
    }
    NUMBER.lastIndex = at;
    const number = NUMBER.exec(text)?.[0];
    if (number === undefined) {
      return undefined;
    }
    at += number.length;
    return { kind: "number", text: number, parent: open, token };
  };

  const malformed: ReadResult = { ok: false, reason: "malformed" };

  for (;;) {
    skipSpace();
    const opener = text[at] === "[" || text[at] === "{";
    let node: Open | JsonNode | undefined;
    if (opener) {
      if (depth >= maxDepth) {
        return { ok: false, reason: "too-deep" };
      }
      node =
        text[at] === "[" ? { kind: "array", items: [], parent: open, token } : { kind: "object", members: NO_MEMBERS, parent: open, token };
      at++;
    } else {
      node = readScalar();
      if (node === undefined) {
        return malformed;
      }
    }

    root ??= node;
    if (open?.kind === "array") {
      open.items.push(node);
    } else if (open?.kind === "object") {
      // A member of an object always has its name as its token.
      const name = token as string;
      repeated ||= open.members.has(name);
      if (open.members.size === 0) {
        open.members = new Map();
      }
      open.members.set(name, node);
    }
    if (opener) {
      open = node as Open;
      depth++;
    }

    // Closes what ends here, up to the comma or the opening that the next value follows.
    let first = opener;
    for (;;) {
      skipSpace();
      if (open === undefined) {
        if (at < text.length) {
          return malformed;
        }
        return repeated ? { ok: false, reason: "repeated-name" } : { ok: true, root };
      }
      if (text[at] !== (open.kind === "array" ? "]" : "}")) {
        break;
      }
      at++;
      depth--;
      if (open.kind === "array") {
        // An array that grew by `push` keeps room for 16 more items, and a copy keeps none.
        open.items = open.items.slice();
      }
      open = open.parent as Open | undefined;
      first = false;
    }
    if (!first) {
      if (text[at] !== ",") {
        return malformed;
      }
      at++;
    }

    if (open.kind === "array") {
      token = open.items.length;
    } else {
      skipSpace();
      token = readString();
      skipSpace();
      if (token === undefined || text[at] !== ":") {
        return malformed;
      }
      at++;
    }
  }
}

/**
 * The value `JSON.parse` gives for the text of `node`: a member named `__proto__` is an own property, never
 * the prototype. It recurses once per level, so `node` has to be of a bounded depth; 1000 levels are safe.
 */
export function plainValue(node: JsonNode): unknown {
  switch (node.kind) {
    case "null":
      return null;
    case "boolean":
    case "string":
      return node.value;
    case "number":
      return Number(node.text);
    case "array":
      return node.items.map(plainValue);
    case "object":
      return Object.fromEntries(Array.from(node.members, ([name, member]) => [name, plainValue(member)]));
  }
}
