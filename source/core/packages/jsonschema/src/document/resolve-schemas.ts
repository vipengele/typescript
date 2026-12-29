import type { SchemaReport } from "../errors";
import { child, isObject, type JsonObject, type Located, named, own } from "./json";
import { type Resource, SchemaResources } from "./schema-resources";

/** Where a document holds a schema that no other schema holds. */
export type SchemaPlace = Located & {
  /** Set where nothing is judged by the schema. Only a `$ref` that leaves the document and a `$dynamicRef` are problems there. */
  readonly unread?: boolean;
};

/** The schemas of a document, each once and with those that only `unread` places lead to left out. */
export type DocumentSchemas = {
  readonly schemas: readonly Located<JsonObject>[];
  /** What the `$ref` of each of them that has one leads to: an object among them, or a boolean. */
  readonly references: ReadonlyMap<JsonObject, unknown>;
};

/** The keywords that hold schemas by name. */
const MAPS = ["properties", "patternProperties", "$defs", "dependentSchemas"];
/** Those that hold one schema or a list of them. */
const HOLDERS = [
  ...["allOf", "anyOf", "oneOf", "prefixItems", "items", "additionalProperties", "unevaluatedItems", "unevaluatedProperties"],
  ...["contains", "propertyNames", "contentSchema", "not", "if", "then", "else"],
];

type Place = Located<JsonObject> & {
  /** What the references of the schema are resolved from. */
  readonly resource: Resource;
};

/** Visits a schema and has those it is told of visited later. */
type Visit = (place: Place, read: boolean, lead: (to: Place) => void) => void;

/**
 * Finds the schemas that the `places` of a parsed document lead to and what each `$ref` among them names, and
 * reports every `$ref` that names no schema of the document, every `$dynamicRef` and every wrong `$id` and
 * anchor. What the other keywords hold is left to `compileSchemas`.
 *
 * A parsed object is visited once, so neither a cycle of references nor one of the objects themselves is
 * endless, and the call stack does not grow with the nesting.
 */
export function resolveSchemas(document: unknown, places: readonly SchemaPlace[], report: SchemaReport): DocumentSchemas {
  const resources = new SchemaResources(document);
  for (const { value, pointer, unread } of places) {
    if (!unread && !isSchema(value)) {
      report("invalid_schema", pointer, "must be an object or a boolean");
    }
  }

  // A reference can come before what it names, so every name is known before the first is resolved.
  traverse(resources, places, (place, read, lead) => {
    const invalid = (at: string, message: string): void => {
      if (read) {
        report("invalid_schema", at, message);
      }
    };
    leadToSubschemas({ ...place, resource: resources.add(place, place.resource, invalid) }, lead);
  });

  const schemas: Located<JsonObject>[] = [];
  const references = new Map<JsonObject, unknown>();
  traverse(resources, places, (place, read, lead) => {
    const { value, pointer } = place;
    const from = { ...place, resource: resources.resourceOf(value, place.resource) };
    const target = resolve(from, resources, read, report, lead);
    if (read) {
      schemas.push({ value, pointer });
      references.set(value, target);
    }
    leadToSubschemas(from, lead);
  });
  return { schemas, references };
}

function traverse({ document }: SchemaResources, places: readonly SchemaPlace[], visit: Visit): void {
  const seen = new Set<JsonObject>();
  // The unread places come last: an object that a read one leads to as well is checked as read.
  for (const read of [true, false]) {
    const open: Place[] = [];
    for (const { value, pointer, unread = false } of places) {
      if (isObject(value) && unread !== read) {
        open.push({ value, pointer, resource: document });
      }
    }
    // The list grows while it is gone through.
    for (const place of open) {
      if (!seen.has(place.value)) {
        seen.add(place.value);
        visit(place, read, (to) => open.push(to));
      }
    }
  }
}

/** Returns what the `$ref` of the schema leads to, or `undefined` when it has none that can be used. */
function resolve(
  { value, pointer, resource }: Place,
  resources: SchemaResources,
  read: boolean,
  report: SchemaReport,
  lead: (to: Place) => void,
): unknown {
  if (own(value, "$dynamicRef") !== undefined) {
    report("dynamic_ref", child(pointer, "$dynamicRef"), "$dynamicRef is not supported");
  }
  const at = child(pointer, "$ref");
  const ref = own(value, "$ref");
  if (ref === undefined) {
    return undefined;
  }
  // No message quotes the reference, since a URL can hold credentials and problems are logged.
  const target = typeof ref === "string" ? resources.resolve(ref, resource) : "nothing";
  if (target === "outside") {
    report("external_ref", at, "$ref leaves the document");
  } else if (target === "nothing" || !isSchema(target.value)) {
    if (read) {
      report("invalid_ref", at, typeof ref === "string" ? "$ref does not point at a schema" : "$ref must be a string");
    }
  } else {
    if (isObject(target.value)) {
      lead({ value: target.value, pointer: target.pointer, resource: target.resource });
    }
    return target.value;
  }
  return undefined;
}

/** Leads to each object that stands where a schema can. The compiler reports a keyword that holds something else. */
function leadToSubschemas({ value, pointer, resource }: Place, lead: (to: Place) => void): void {
  const add = (held: unknown, at: string): void => {
    if (isObject(held)) {
      lead({ value: held, pointer: at, resource });
    }
  };
  for (const keyword of MAPS) {
    for (const [name, held] of named(own(value, keyword))) {
      add(held, child(child(pointer, keyword), name));
    }
  }
  for (const keyword of HOLDERS) {
    const held = own(value, keyword);
    const at = child(pointer, keyword);
    if (Array.isArray(held)) {
      for (const [index, element] of held.entries()) {
        add(element, child(at, index));
      }
    } else {
      add(held, at);
    }
  }
}

function isSchema(value: unknown): boolean {
  return isObject(value) || typeof value === "boolean";
}
