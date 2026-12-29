/** An object of a parsed document. Its members are read through {@link own}, since a name can be that of a prototype's member. */
export type JsonObject = { readonly [name: string]: unknown };

/** A value of a document and the JSON Pointer it is found at. */
export type Located<T = unknown> = { readonly value: T; readonly pointer: string };

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The own member `name` of `value`, or `undefined` when `value` is no object or has none. */
export function own(value: unknown, name: string): unknown {
  return isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
}

/** The members of `value`, and none when it is no object. */
export function named(value: unknown): [name: string, member: unknown][] {
  return isObject(value) ? Object.entries(value).filter(([, member]) => member !== undefined) : [];
}

/** The JSON Pointer of the member or element `token` of the value at `pointer`. */
export function child(pointer: string, token: string | number): string {
  return `${pointer}/${String(token).replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

/** The value a `$ref` names within `root`, or `undefined` when it names none there. An anchor is not looked up. */
export function resolveReference(root: unknown, ref: string): Located | undefined {
  const pointer = ref.startsWith("#/") ? decodeFragment(ref.slice(1)) : undefined;
  return pointer === undefined ? undefined : resolveTokens({ value: root, pointer: "" }, pointerTokens(pointer));
}

/** The text of a percent-encoded fragment, or `undefined` when its escapes are broken. */
export function decodeFragment(fragment: string): string | undefined {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return undefined;
  }
}

/** The names and indices of a JSON Pointer, which is empty or starts with a slash. */
export function pointerTokens(pointer: string): string[] {
  return pointer
    .split("/")
    .slice(1)
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/**
 * The value `tokens` lead to from `start`, or `undefined` when they lead to none. `pass` is given every value
 * on the way, the last one included.
 */
export function resolveTokens(start: Located, tokens: readonly string[], pass?: (value: unknown) => void): Located | undefined {
  let { value, pointer } = start;
  for (const token of tokens) {
    value = Array.isArray(value) ? elementOf(value, token) : own(value, token);
    pointer = child(pointer, token);
    pass?.(value);
  }
  return value === undefined || value === null ? undefined : { value, pointer };
}

function elementOf(values: readonly unknown[], name: string): unknown {
  return /^(?:0|[1-9]\d*)$/.test(name) ? values[Number(name)] : undefined;
}
