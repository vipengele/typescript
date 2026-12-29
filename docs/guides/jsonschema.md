# Using `@vipengele/ts-core-jsonschema`

A guide to judging JSON that somebody else wrote by a JSON Schema 2020-12. The
[package README](../../source/core/packages/jsonschema/README.md) is the reference for keywords, patterns
and failures, and ADR [0050](../adr/0050-the-json-schema-validator-is-a-package-of-its-own.md) says why the
framework has a validator. The umbrella `@vipengele/ts` does not re-export this package.

## Judge a text

Compile the schema once, at start-up, so a wrong one stops the application and not a request. Then read
each text and judge what it holds:

```ts
import { compileSchema, judge, plainValue, readJson } from "@vipengele/ts-core-jsonschema";

const order = compileSchema({
  type: "object",
  required: ["sku", "count"],
  properties: {
    sku: { type: "string", maxLength: 40, pattern: "^[A-Z]+-[0-9]+$" },
    count: { type: "integer", minimum: 1 },
  },
  additionalProperties: false,
});

function parseOrder(text: string): { sku: string; count: number } {
  const read = readJson(text, 100);
  if (!read.ok) {
    throw new Error(`the order is ${read.reason}`);
  }
  const judgement = judge(order, read.root);
  if (!judgement.valid) {
    const [failure] = judgement.failures;
    throw new Error(`the order at "${failure?.pointer}" ${failure?.message}`);
  }
  return plainValue(read.root) as { sku: string; count: number };
}

parseOrder('{"sku":"A-1","count":2}'); // { sku: "A-1", count: 2 }
parseOrder('{"sku":"A-1","count":0}'); // Error: the order at "/count" does not satisfy "minimum"
```

`readJson` takes the text and not a parsed value, because `JSON.parse` rounds numbers and drops a repeated
name. Its second argument is the most levels of arrays and objects a text may have.

## List every failure

`judge` stops at the first failure it finds, which is all a yes or no needs and costs the least. To show a
caller everything to correct, ask for all:

```ts
const read = readJson('{"sku":"a","count":0,"note":""}', 100);
if (read.ok) {
  judge(order, read.root, { allErrors: true });
  // { valid: false, failures: [
  //   { pointer: "/sku", keyword: "pattern", message: 'does not satisfy "pattern"' },
  //   { pointer: "/count", keyword: "minimum", message: 'does not satisfy "minimum"' },
  //   { pointer: "/note", keyword: "false", message: "is not allowed" },
  // ] }
}
```

At most 100 are listed, each location once. The verdict is the same with and without `allErrors`.

A failure quotes nothing of the value, but its `pointer` holds the member names that lead there, and whoever
wrote the value chose them. Decide whether they may reach a log.

## Schemas that do not compile

`compileSchema` throws a `JsonSchemaError` with every problem of the schema:

```ts
import { isJsonSchemaError } from "@vipengele/ts-core-jsonschema";

try {
  compileSchema({ type: "text", items: { $ref: "other.json" } });
} catch (error) {
  if (isJsonSchemaError(error)) {
    error.problems;
    // [
    //   { kind: "external_ref", pointer: "/items/$ref", message: "$ref leaves the document" },
    //   { kind: "invalid_schema", pointer: "/type", message: "must be a type of JSON Schema or an array of different ones" },
    // ]
  }
}
```

A schema is one document: nothing is fetched, so a `$ref` to another file is refused. Put what it needs
under `$defs`.

## A document that holds many schemas

An OpenAPI document or a configuration file can hold schemas in several places that refer to each other. Say
where they are, and look each up by the object the document writes it as:

```ts
import { compileSchemas, judge, resolveSchemas, type SchemaProblem, type SchemaReport } from "@vipengele/ts-core-jsonschema";

const document = {
  schemas: {
    pet: { type: "object", properties: { owner: { $ref: "#/schemas/owner" } } },
    owner: { type: "object", required: ["name"] },
  },
};

const problems: SchemaProblem[] = [];
const report: SchemaReport = (kind, pointer, message) => problems.push({ kind, pointer, message });
const places = Object.entries(document.schemas).map(([name, value]) => ({ value, pointer: `/schemas/${name}` }));

const compiled = compileSchemas(resolveSchemas(document, places, report), report);
if (problems.length > 0) {
  throw new Error("the document does not compile");
}
const pet = compiled.get(document.schemas.pet);
```

`compiled` also holds the schemas inside those, and is one to judge by only when nothing was reported. A
boolean is its own compiled form and is not in it. Set `unread: true` on a place by whose schemas nothing is
judged: its names can still be referred to, and only a `$ref` that leaves the document and a `$dynamicRef`
are problems there.

## Bound what a stranger can cost you

The work grows no faster than linearly with the size of the value, and never exponentially, so what is left to
bound is that size. For arrays and objects that hold something it grows with the value's size times the
schema's. On strings, numbers, booleans, `null` and empty arrays and objects it can grow with the square of the
schema's size:

- Limit the length of a text before `readJson`. The package has no limit of its own.
- Put a `maxLength` beside a `pattern`. It is checked first, so a longer text is not matched. It has to be in
  the same schema object: one in a branch of `allOf` does not spare the pattern of another. A `maxLength` bounds
  one string only, so an array of strings needs a `maxItems` too.
- Put a `propertyNames` with a `maxLength` beside `patternProperties`. The names are judged by it first, and a
  name it refuses is matched by no pattern.
- Leave `allErrors` unset. With it, the patterns of the subschemas still run on a string over its `maxLength`,
  and those of `patternProperties` on a name `propertyNames` refuses.
- A counted repeat such as `a{1000}` counts as that many copies in the size of a pattern. The limit of 1,000
  copies holds for each counted part, and parts one after another add up without a limit. One part of 1,000 can
  take 3 to 13 seconds on a text of 1 MiB, and a pattern with several can take minutes.
