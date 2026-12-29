# @vipengele/ts-core-jsonschema

A JSON Schema 2020-12 validator for values that a caller you do not trust can choose. It generates no
code, so it runs in Workers. The work of judging a value grows with its size times that of the schema for
the arrays and objects that hold something. On strings, numbers, booleans, `null` and empty arrays and
objects it can grow with the square of the schema's size. It grows no faster than linearly with the value,
and never exponentially.

```sh
pnpm add @vipengele/ts-core-jsonschema
```

ESM only, side-effect free. It runs in Node 24+, the browser and workerd (without `nodejs_compat`), and
has one entry point.

```ts
import { compileSchema, judge, readJson } from "@vipengele/ts-core-jsonschema";

const pet = compileSchema({
  type: "object",
  required: ["name"],
  properties: { name: { type: "string", maxLength: 80 }, age: { type: "integer", minimum: 0 } },
  additionalProperties: false,
});

const read = readJson('{"age":-1,"nick":"Rex"}', 100);
if (read.ok) {
  judge(pet, read.root);
  // { valid: false, failures: [{ pointer: "", keyword: "required", message: 'lacks the property "name"' }] }
}
```

Listing all failures, documents that hold many schemas and the limits a service needs are in the
[usage guide](https://github.com/vipengele/typescript/blob/main/docs/guides/jsonschema.md).

## What it exports

| Name | What it does |
|------|--------------|
| `compileSchema(schema)` | Compiles one parsed schema, to which `#` refers. Throws `JsonSchemaError`. |
| `resolveSchemas(document, places, report)`, `compileSchemas(found, report)` | The same for the schemas at several places of a parsed document, in two steps, with each problem given to `report`. |
| `readJson(text, maxDepth)` | Reads a JSON text into a `JsonNode`, or says why it is refused: `malformed`, `repeated-name` or `too-deep`. |
| `judge(schema, node, { allErrors })` | Judges a value and gives the first failure found, or with `allErrors` up to 100. |
| `plainValue(node)` | The value `JSON.parse` gives for the text of `node`. It recurses, so read the text with a `maxDepth` of at most 1000. |
| `pointerOf(node)`, `childrenOf(node)` | The JSON Pointer of a value, of at most 1024 bytes, and what an array or object holds. |
| `childPointer`, `pointerTokens`, `resolveReference` | JSON Pointers (RFC 6901) of a parsed document: one written, one taken apart, and what a `$ref` such as `#/$defs/a` names. |
| `parseNumber`, `compareNumbers`, `isWholeNumber`, `isInexactWholeNumber` | Numbers by the text they are written as, which a JavaScript number can round. |
| `JsonSchemaError`, `JSON_SCHEMA_ERROR_CODE`, `isJsonSchemaError` | The error of `compileSchema`, its `code` (`jsonschema.invalid`) and its guard. |

The compiled form, `Schema`, is exported as a type and can be read: each member is named after its
keyword, and a reference is the schema it leads to.

## Schemas

A schema is a parsed value, such as `JSON.parse` or a YAML parser gives. A number in it has already been
rounded to a JavaScript number.

Every keyword of the draft is enforced but for `$dynamicRef`, which is refused, and `$vocabulary`, which
is ignored. An unknown keyword is ignored. `format` is enforced for `date-time`, `date`, `time`, `email`,
`uuid`, `uri`, `ipv4`, `ipv6` and `hostname`, and ignored for any other name.

`JsonSchemaError` lists every problem in its message and in `problems`, each with a `kind`, a JSON Pointer
and a message that quotes no value of the schema.

| `kind` | The problem |
|--------|-------------|
| `invalid_schema` | A keyword holds a value it cannot have, two schemas share an `$id` or an anchor, a `pattern` is refused, or a schema leads back to itself at the same value. |
| `invalid_ref` | A `$ref` is no string or leads to no schema. |
| `external_ref` | A `$ref` leaves the document. Nothing is ever fetched. |
| `dynamic_ref` | A use of `$dynamicRef`. |

## Patterns

A `pattern` is an ECMAScript regular expression with the flag `u`, matched by the package itself and never by
the runtime's `RegExp`. The time grows with the length of the text times the size of the pattern. Refused are
lookaround, backreferences, inline modifiers, syntax the package does not know, and more than 1,000 copies of
a part by counted repeats, the counts of nested ones multiplied.

## Values

- Numbers are compared as they are written: `9007199254740993` is not `9007199254740992`, `1.0` is an
  integer, and `19.99` is a multiple of `0.01`. A number of more than 1,000 characters or with an exponent
  of more than three digits is a multiple of nothing.
- An object that repeats a name is refused by `readJson`, where `JSON.parse` keeps the last member.
- A member named `__proto__` is a member like any other.

## Failures

A failure has the `pointer` of the value that is refused, the `keyword` that refuses it (`false` for the
schema `false`) and a `message`, which quotes the schema and never the value. The pointer holds the names
that lead to the value, which whoever wrote it chose.

- A missing property is reported at the object that lacks it, and an undeclared one at the property.
- `anyOf`, `oneOf`, `not` and `contains` are reported at the value they judge, never inside it.
- With `allErrors`, each location is listed once, the nearest to the value judged first.
