import type { DocumentSchemas } from "@vipengele/ts-core-jsonschema";
import { isJsonType, statesRule } from "../content";
import { isObject, type JsonObject, named, own } from "./json";
import type { DeclaredMediaType, ReadOperation } from "./operations";
import { mediaTypeOf, type Report } from "./walk";

/** The keywords that hold, by name, schemas a value or a part of it is judged by. */
const MAPS = ["properties", "patternProperties", "dependentSchemas"];
/**
 * Those that hold one such schema or a list of them. `not` is none of them: it accepts no value by its
 * schema, and a bound inside it would let longer values pass.
 */
const HOLDERS = [
  ...["allOf", "anyOf", "oneOf", "if", "then", "else", "prefixItems", "items", "contains", "unevaluatedItems"],
  ...["additionalProperties", "propertyNames", "unevaluatedProperties"],
];

/**
 * Reports an `unbounded_schema` for each schema that judges what a caller sends and names the type `string`
 * without a `maxLength` or `array` without a `maxItems`. Only the keywords beside `type` count: a bound that
 * another schema states for the same value does not.
 */
export function checkBounds(
  operations: readonly Pick<ReadOperation, "parameters" | "requestBody">[],
  { schemas, references }: DocumentSchemas,
  report: Report,
): void {
  const pointers = new Map(schemas.map(({ value, pointer }) => [value, pointer]));
  const referred = (schema: JsonObject) => references.get(schema) as JsonObject | boolean | undefined;
  const judgesJson = ({ mediaType, schema }: DeclaredMediaType): boolean => {
    const type = mediaTypeOf(mediaType);
    // A range whose schema states no rule takes bytes, which a bound would have it refuse.
    return (
      isJsonType(type) ||
      (type.endsWith("/*") && statesRule(schema?.value as JsonObject | boolean | undefined, (written) => written, referred))
    );
  };

  const reached = new Set<unknown>(
    operations
      .flatMap(({ parameters, requestBody }) => [...parameters, ...(requestBody?.content.filter(judgesJson) ?? [])])
      .map(({ schema }) => schema?.value),
  );
  // The set grows while it is gone through.
  for (const schema of reached) {
    if (!isObject(schema)) {
      continue;
    }
    for (const message of missingBounds(schema)) {
      report("unbounded_schema", pointers.get(schema) as string, message);
    }
    for (const subschema of [referred(schema), ...subschemas(schema)]) {
      reached.add(subschema);
    }
  }
}

function missingBounds(schema: JsonObject): string[] {
  const has = (keyword: string) => own(schema, keyword) !== undefined;
  if (has("enum") || has("const")) {
    return [];
  }
  const types = [own(schema, "type")].flat();
  const missing: string[] = [];
  if (types.includes("string") && !has("maxLength")) {
    missing.push("a string a caller sends needs a maxLength, an enum or a const in the same schema");
  }
  if (types.includes("array") && !has("maxItems") && own(schema, "items") !== false) {
    missing.push("an array a caller sends needs a maxItems, an enum, a const or items: false in the same schema");
  }
  return missing;
}

function subschemas(schema: JsonObject): unknown[] {
  return [
    ...MAPS.flatMap((keyword) => named(own(schema, keyword)).map(([, held]) => held)),
    ...HOLDERS.flatMap((keyword) => own(schema, keyword)),
  ];
}
