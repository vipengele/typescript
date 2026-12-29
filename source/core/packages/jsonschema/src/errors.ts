import { VipengeleError } from "@vipengele/ts-core-common";

/** The `code` every {@link JsonSchemaError} carries. */
export const JSON_SCHEMA_ERROR_CODE = "jsonschema.invalid";

/**
 * What keeps a schema from being judged by:
 *
 * - `invalid_schema`: a keyword holds a value it cannot have, or the schema leads back to itself at the same value.
 * - `invalid_ref`: a `$ref` that is no string or leads to no schema.
 * - `external_ref`: a `$ref` that leaves the document.
 * - `dynamic_ref`: a use of `$dynamicRef`.
 */
export type SchemaProblemKind = "invalid_schema" | "invalid_ref" | "external_ref" | "dynamic_ref";

/** One reason a schema does not compile. */
export type SchemaProblem = {
  readonly kind: SchemaProblemKind;
  /** The JSON Pointer of the fault within the document. */
  readonly pointer: string;
  /** Quotes no value of the document. */
  readonly message: string;
};

/** Records one problem of the schemas of a document. */
export type SchemaReport<Kind extends SchemaProblemKind = SchemaProblemKind> = (kind: Kind, pointer: string, message: string) => void;

/** Raised when a schema does not compile, with every reason why. */
export class JsonSchemaError extends VipengeleError {
  readonly code = JSON_SCHEMA_ERROR_CODE;
  readonly problems: readonly SchemaProblem[];

  constructor(problems: readonly SchemaProblem[]) {
    const lines = problems.map(({ kind, pointer, message }) => `${kind}${pointer === "" ? "" : ` at ${pointer}`}: ${message}`);
    super([`the schema does not compile: ${problems.length} problem(s)`, ...lines].join("\n- "));
    this.problems = problems;
  }
}

/** Narrows `value` to a {@link JsonSchemaError}; matches on `code`, not class identity. */
export function isJsonSchemaError(value: unknown): value is JsonSchemaError {
  return value instanceof Error && (value as Partial<VipengeleError>).code === JSON_SCHEMA_ERROR_CODE;
}
