import { childPointer as child, type JsonObject, type Located, resolveReference } from "@vipengele/ts-core-jsonschema";

export { child, type JsonObject, type Located, resolveReference };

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

/** The members of an object that takes extensions beside its names, without the extensions. */
export function withoutExtensions(value: unknown): [name: string, member: unknown][] {
  return named(value).filter(([name]) => !name.startsWith("x-"));
}

/** The member `name` of a located value, whose own value is `undefined` when there is none. */
export function member(of: Located, name: string): Located {
  return { value: own(of.value, name), pointer: child(of.pointer, name) };
}

/** The objects from `start` through each `$ref`, and whether the references lead back to one of them. */
export function follow(root: unknown, start: Located): { readonly chain: readonly Located<JsonObject>[]; readonly cyclic: boolean } {
  const chain: Located<JsonObject>[] = [];
  const seen = new Set<unknown>();
  let next: Located | undefined = start;
  while (next !== undefined && isObject(next.value)) {
    if (seen.has(next.value)) {
      return { chain, cyclic: true };
    }
    seen.add(next.value);
    chain.push({ value: next.value, pointer: next.pointer });
    const ref = own(next.value, "$ref");
    next = typeof ref === "string" ? resolveReference(root, ref) : undefined;
  }
  return { chain, cyclic: false };
}

/** The object `start` is or refers to, or `undefined` when its references lead to none. */
export function dereference(root: unknown, start: Located): Located<JsonObject> | undefined {
  const end = follow(root, start).chain.at(-1);
  return own(end?.value, "$ref") === undefined ? end : undefined;
}
