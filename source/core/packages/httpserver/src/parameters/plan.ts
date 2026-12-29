import type { Schema, SchemaObject } from "@vipengele/ts-core-jsonschema";
import { child, type JsonObject } from "../document/json";
import type { DeclaredParameter } from "../document/operations";
import type { ParameterLocation, Report } from "../document/walk";
import type { TextPlan } from "./readings";
import { type ItemSchemas, MAX_ARRAYS, Surveyor } from "./survey";

/** How each item of an array is read: by the plan of its position, or by `rest` past those. */
export type ArrayPlan = {
  readonly prefix: readonly TextPlan[];
  readonly rest: TextPlan;
  /** The most items its schemas allow, infinite without a `maxItems`. */
  readonly maxItems: number;
};

/** How what a request sends of one parameter is converted. */
export type ParameterPlan = {
  readonly name: string;
  readonly in: ParameterLocation;
  readonly required: boolean;
  /** How the text is read as a value that is no array. Its schema judges an array too. */
  readonly value: TextPlan;
  /** The arrays to try, in their order. Empty for a parameter that cannot be an array. */
  readonly arrays: readonly ArrayPlan[];
  /** Whether the parameter is given once for each item. Otherwise commas separate the items. */
  readonly repeated: boolean;
};

const STYLES = { path: "simple", query: "form", header: "simple", cookie: "form" } as const;

/**
 * Returns what plans the parameters of an operation, reporting an `unsupported_style` for each that is not
 * converted, and leaving it out.
 *
 * `schemas` are those of the document, or `undefined` when one of them does not compile. The parameters then
 * have no plans and only their serialisation is judged.
 */
export function createPlanner(
  schemas: ReadonlyMap<JsonObject, SchemaObject> | undefined,
  report: Report,
): (parameters: readonly DeclaredParameter[]) => ParameterPlan[] {
  const surveyor = new Surveyor(schemas ?? new Map());

  const planText = (schema: Schema): TextPlan => {
    const { named, implied } = surveyor.of(schema);
    return { schema, named, implied };
  };
  const planItem = (itemSchemas: ReadonlySet<Schema>): TextPlan => planText({ allOf: [...itemSchemas] });
  const planArray = ({ prefix, rest, maxItems }: ItemSchemas): ArrayPlan => ({
    prefix: prefix.map(planItem),
    rest: planItem(rest),
    maxItems,
  });

  const plan = (parameter: DeclaredParameter): ParameterPlan | undefined => {
    const { name, in: place, required, schema: declared, pointer } = parameter;
    const unsupported = (at: string, message: string): undefined => {
      report("unsupported_style", at, message);
    };
    if (declared === undefined) {
      return unsupported(child(pointer, "content"), "a parameter described by content is not converted: give it a schema");
    }
    const { style = STYLES[place], explode = style === "form" } = parameter;
    if (style !== STYLES[place]) {
      const message = `the style ${JSON.stringify(style)} is not converted: a ${place} parameter has the style "${STYLES[place]}"`;
      return unsupported(child(pointer, "style"), message);
    }
    if (schemas === undefined) {
      return undefined;
    }
    const schema = typeof declared.value === "boolean" ? declared.value : (schemas.get(declared.value as JsonObject) as SchemaObject);
    const survey = surveyor.of(schema);
    if (survey.allowed.size > 0 && [...survey.allowed].every((kind) => kind === "object" || kind === "null")) {
      return unsupported(declared.pointer, "no text converts to a value the schema allows: it is no string, number, boolean or array");
    }
    const arrays = survey.named.has("array") ? survey.arrays : [];
    if (arrays === undefined) {
      return unsupported(declared.pointer, `the anyOf and oneOf of the schema allow more than ${MAX_ARRAYS} arrays with different items`);
    }
    if (arrays.length > 0 && explode && place === "cookie") {
      return unsupported(pointer, "an array in a cookie is converted only with explode set to false");
    }
    return { name, in: place, required, value: planText(schema), arrays: arrays.map(planArray), repeated: explode && place === "query" };
  };

  return (parameters) => parameters.map(plan).filter((planned) => planned !== undefined);
}
