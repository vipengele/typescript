import type { Decimal } from "../json/number";
import type { ValueSet } from "./equality";

export type JsonType = "null" | "boolean" | "number" | "integer" | "string" | "array" | "object";

/** `true` accepts every value and `false` none. */
export type Schema = boolean | SchemaObject;

/**
 * A schema of a document, ready to be judged by. A reference is the referred schema itself, so the graph can
 * have cycles, and the members can be filled in after the object is created. An absent member is an absent
 * keyword. Each is named after its keyword, but for `if`, `then` and `else`, which are `conditional`.
 */
export type SchemaObject = {
  $ref?: Schema;
  allOf?: readonly Schema[];
  anyOf?: readonly Schema[];
  oneOf?: readonly Schema[];
  not?: Schema;
  conditional?: { readonly test: Schema; readonly whenValid?: Schema; readonly whenInvalid?: Schema };
  dependentSchemas?: ReadonlyMap<string, Schema>;

  prefixItems?: readonly Schema[];
  items?: Schema;
  /** Between `min`, 1 unless `minContains` is given, and `max`, `Infinity` unless `maxContains` is, items match. */
  contains?: { readonly schema: Schema; readonly min: number; readonly max: number };
  properties?: ReadonlyMap<string, Schema>;
  /** No pattern has the flag `g` or `y`, with which a match depends on the one before. */
  patternProperties?: readonly { readonly pattern: RegExp; readonly schema: Schema }[];
  additionalProperties?: Schema;
  propertyNames?: Schema;
  unevaluatedItems?: Schema;
  unevaluatedProperties?: Schema;

  type?: ReadonlySet<JsonType>;
  enum?: ValueSet;
  /** The set of the one value. */
  const?: ValueSet;
  /** Greater than zero. */
  multipleOf?: Decimal;
  minimum?: Decimal;
  maximum?: Decimal;
  exclusiveMinimum?: Decimal;
  exclusiveMaximum?: Decimal;
  minLength?: number;
  maxLength?: number;
  /** Without the flags `g` and `y`, as in `patternProperties`. */
  pattern?: RegExp;
  /** Whether a string is of the format. */
  format?: (text: string) => boolean;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  minProperties?: number;
  maxProperties?: number;
  required?: readonly string[];
  dependentRequired?: ReadonlyMap<string, readonly string[]>;
};
