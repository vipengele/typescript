import type { JsonObject } from "../document/json";
import { resolveSchemas } from "../document/resolve-schemas";
import { JsonSchemaError, type SchemaProblem, type SchemaReport } from "../errors";
import { compileSchemas } from "./compile";
import type { Schema, SchemaObject } from "./schema";

/**
 * Compiles a parsed schema that is a document of its own, to which `#` refers.
 *
 * @throws {JsonSchemaError} when the schema does not compile, with every reason why.
 */
export function compileSchema(schema: unknown): Schema {
  const problems: SchemaProblem[] = [];
  const report: SchemaReport = (kind, pointer, message) => problems.push({ kind, pointer, message });
  const compiled = compileSchemas(resolveSchemas(schema, [{ value: schema, pointer: "" }], report), report);
  if (problems.length > 0) {
    throw new JsonSchemaError(problems);
  }
  return typeof schema === "boolean" ? schema : (compiled.get(schema as JsonObject) as SchemaObject);
}
