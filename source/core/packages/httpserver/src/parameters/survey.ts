import type { JsonNode, JsonType, Schema, SchemaObject } from "@vipengele/ts-core-jsonschema";
import { type JsonObject, own } from "../document/json";
import { type TextPlan, typeOfValue } from "./readings";

/** The most arrays that a text is read as. */
export const MAX_ARRAYS = 16;

/** The schemas for the items of an array: those of each first position, and those of every position after. */
export type ItemSchemas = {
  readonly prefix: readonly ReadonlySet<Schema>[];
  readonly rest: ReadonlySet<Schema>;
  /**
   * The smallest limit of the schemas that apply together, infinite without one. A schema limits the items by
   * `maxItems`, by the longest array of its `enum` and by the array of its `const`.
   */
  readonly maxItems: number;
};

/** One for each choice of branches that allows an array, or `undefined` when they are more than {@link MAX_ARRAYS}. */
type Arrays = readonly ItemSchemas[] | undefined;

type Kind = JsonNode["kind"];

/** What a schema says of a value through itself, `$ref`, `allOf`, `anyOf` and `oneOf`. */
export type Survey = Pick<TextPlan, "named" | "implied"> & {
  /** The kinds of value that no `type`, `enum` or `const` rules out. */
  readonly allowed: ReadonlySet<Kind>;
  readonly arrays: Arrays;
};

const NONE: ReadonlySet<never> = new Set();
const NUMBER: ReadonlySet<JsonType> = new Set(["number"]);
const NO_ITEMS: ItemSchemas = { prefix: [], rest: NONE, maxItems: Number.POSITIVE_INFINITY };
const EVERY_KIND: ReadonlySet<Kind> = new Set(["null", "boolean", "number", "string", "array", "object"]);
const ANYTHING: Survey = { named: NONE, implied: NONE, allowed: EVERY_KIND, arrays: [NO_ITEMS] };
const NOTHING: Survey = { named: NONE, implied: NONE, allowed: NONE, arrays: [] };

/**
 * Surveys the schemas of one document, each once. It joins what is known of the subschemas of each, and
 * no list of arrays grows past the limit, so the work is not exponential in the nesting of `anyOf`. The
 * call stack does not grow with it either.
 *
 * No schema may lead back to itself at the same value, which the compiler of schemas reports.
 *
 * A choice counts towards the limit within the subschema it is in: more than 16 there are too many even
 * where the schemas around it name every one of their item schemas too, which makes the choices equal.
 */
export class Surveyor {
  readonly #surveys = new Map<SchemaObject, Survey>();
  readonly #ids = new Map<Schema, number>();
  /** What the document writes each schema as. */
  readonly #written: ReadonlyMap<SchemaObject, JsonObject>;

  constructor(compiled: ReadonlyMap<JsonObject, SchemaObject>) {
    this.#written = new Map(Array.from(compiled, ([written, schema]) => [schema, written]));
  }

  of(schema: Schema): Survey {
    const open = [schema];
    for (let next = open.at(-1); next !== undefined; next = open.at(-1)) {
      const missing = this.#known(next) === undefined ? inPlace(next as SchemaObject).filter((sub) => this.#known(sub) === undefined) : [];
      if (missing.length > 0) {
        for (const subschema of missing) {
          open.push(subschema);
        }
        continue;
      }
      if (this.#known(next) === undefined) {
        this.#surveys.set(next as SchemaObject, this.#survey(next as SchemaObject));
      }
      open.pop();
    }
    return this.#known(schema) as Survey;
  }

  #known(schema: Schema): Survey | undefined {
    if (typeof schema === "boolean") {
      return schema ? ANYTHING : NOTHING;
    }
    return this.#surveys.get(schema);
  }

  /** The survey of a schema whose subschemas are known. */
  #survey(schema: SchemaObject): Survey {
    const known = (subschema: Schema): Survey => this.#known(subschema) as Survey;
    const { $ref = true, allOf = [], type } = schema;
    const every = [$ref, ...allOf].map(known);
    const branches = [schema.anyOf, schema.oneOf].filter((list) => list !== undefined).map((list) => list.map(known));
    const parts = [...every, ...branches.flat()];

    const written = this.#written.get(schema);
    const constant = own(written, "const");
    const listed = [own(written, "enum") as unknown[] | undefined, constant === undefined ? undefined : [constant]].filter(
      (list) => list !== undefined,
    );
    const values = listed.map((list) => new Set(list.map(typeOfValue)));

    const allowed = intersection([
      EVERY_KIND,
      ...[type, ...values].filter((types) => types !== undefined).map(kindsOf),
      ...every.map((part) => part.allowed),
      ...branches.map((list) => union(list.map((branch) => branch.allowed))),
    ]);
    const factors = [...every.map(({ arrays }) => arrays), ...branches.map((list) => this.#either(list.map(({ arrays }) => arrays)))];
    return {
      named: union([type ?? NONE, ...parts.map((part) => part.named)]),
      implied: union([...values, hasNumericKeyword(schema) ? NUMBER : NONE, ...parts.map((part) => part.implied)]),
      allowed,
      arrays: allowed.has("array") ? factors.reduce<Arrays>((all, factor) => this.#both(all, factor), [itemsOf(schema, listed)]) : [],
    };
  }

  #either(lists: readonly Arrays[]): Arrays {
    return lists.includes(undefined) ? undefined : this.#distinct((lists as readonly ItemSchemas[][]).flat());
  }

  /** Each of `a` with each of `b`, those of the first of `a` first. */
  #both(a: Arrays, b: Arrays): Arrays {
    return a && b && this.#distinct(a.flatMap((first) => b.map((second) => join(first, second))));
  }

  /** Of arrays with the same schemas at every position, the one that can hold the most items stands for all. */
  #distinct(arrays: readonly ItemSchemas[]): Arrays {
    const distinct = new Map<string, ItemSchemas>();
    for (const array of arrays) {
      const key = this.#keyOf(array);
      if (array.maxItems > (distinct.get(key)?.maxItems ?? -1)) {
        // The place in the order stays that of the first.
        distinct.set(key, array);
      }
    }
    return distinct.size > MAX_ARRAYS ? undefined : [...distinct.values()];
  }

  /** Equal exactly for arrays with the same schemas at every position. */
  #keyOf({ prefix, rest }: ItemSchemas): string {
    const last = this.#idsOf(rest);
    const positions = prefix.map((schemas) => this.#idsOf(schemas));
    while (positions.at(-1) === last) {
      positions.pop();
    }
    return [...positions, last].join(";");
  }

  #idsOf(schemas: ReadonlySet<Schema>): string {
    const ids = Array.from(schemas, (schema) => {
      const id = this.#ids.get(schema) ?? this.#ids.size;
      this.#ids.set(schema, id);
      return id;
    });
    return ids.sort((a, b) => a - b).join();
  }
}

/** The subschemas whose types and items count as the schema's own. */
function inPlace(schema: SchemaObject): Schema[] {
  const { $ref = true, allOf = [], anyOf = [], oneOf = [] } = schema;
  return [$ref, ...allOf, ...anyOf, ...oneOf];
}

function hasNumericKeyword({ multipleOf, minimum, maximum, exclusiveMinimum, exclusiveMaximum }: SchemaObject): boolean {
  return [multipleOf, minimum, maximum, exclusiveMinimum, exclusiveMaximum].some((held) => held !== undefined);
}

function kindsOf(types: ReadonlySet<JsonType>): ReadonlySet<Kind> {
  return new Set(Array.from(types, (type) => (type === "integer" ? "number" : type)));
}

/** `listed` holds the values of the schema's `enum` and that of its `const`, each where it has one. */
function itemsOf(
  { prefixItems = [], items, maxItems = NO_ITEMS.maxItems }: SchemaObject,
  listed: readonly (readonly unknown[])[],
): ItemSchemas {
  const limit = listed.reduce((smallest, values) => Math.min(smallest, longestArray(values)), maxItems);
  return { prefix: prefixItems.map(only), rest: items === undefined ? NONE : only(items), maxItems: limit };
}

/** The length of the longest array among the values. */
function longestArray(values: readonly unknown[]): number {
  return values.filter(Array.isArray).reduce((longest, array) => Math.max(longest, array.length), 0);
}

/** The set of one schema, or of none for `true`. A schema that is but a reference is the one it refers to. */
function only(schema: Schema): ReadonlySet<Schema> {
  let referred = schema;
  while (typeof referred === "object" && referred.$ref !== undefined && Object.values(referred).filter(isPresent).length === 1) {
    referred = referred.$ref;
  }
  return referred === true ? NONE : new Set([referred]);
}

function isPresent(value: unknown): boolean {
  return value !== undefined;
}

function join(a: ItemSchemas, b: ItemSchemas): ItemSchemas {
  const prefix = Array.from({ length: Math.max(a.prefix.length, b.prefix.length) }, (_, index) =>
    union([a.prefix[index] ?? a.rest, b.prefix[index] ?? b.rest]),
  );
  return { prefix, rest: union([a.rest, b.rest]), maxItems: Math.min(a.maxItems, b.maxItems) };
}

/** Shares a set that has it all, so that a chain of schemas that add nothing copies none. */
function union<T>(sets: readonly ReadonlySet<T>[]): ReadonlySet<T> {
  const filled = new Set(sets.filter(({ size }) => size > 0));
  const [first = NONE] = filled;
  return filled.size > 1 ? new Set([...filled].flatMap((set) => [...set])) : first;
}

function intersection<T>([first, ...others]: readonly [ReadonlySet<T>, ...ReadonlySet<T>[]]): ReadonlySet<T> {
  return new Set([...first].filter((element) => others.every((set) => set.has(element))));
}
