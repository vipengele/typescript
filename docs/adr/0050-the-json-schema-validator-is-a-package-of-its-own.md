# The JSON Schema validator is a package of its own

`@vipengele/ts-core-jsonschema` is the framework's JSON Schema 2020-12 validator. It is published, depends on `@vipengele/ts-core-common` alone and holds nothing of OpenAPI, and `@vipengele/ts-core-httpserver` depends on it. This amends `0047-the-http-server-owns-its-schema-engine-and-ships-as-one-package.md`, which keeps the engine inside the server and matches `pattern` by the runtime's `RegExp`. That the server and its host adapters are one package stands.

## What the framework needs

A service judges values that strangers write. So the work must grow with the size of the value times that of the schema and no faster, whatever either holds. The validator must also run in a Worker, which forbids generating code and has 128 MB of memory, and say where a value is refused.

## Why not a library

Ajv and ata-validator were run against the 126 active cases of the contract shared with the Go server, and all candidates against the official test suite for the draft.

- **Ajv 8, with re2js for `pattern`.** It passes 121 of the 126 cases. Two hang: a recursive schema whose `anyOf` leads to itself through two branches doubles the work at every level. Three expect several errors. It cannot compile at run time in a Worker, so it needs generated standalone code and a build step. `uniqueItems` takes over 20 seconds on 80,000 objects. Cases of `unevaluatedProperties`, `unevaluatedItems` and `__proto__` in the official suite come out wrong, and by default `multipleOf` refuses 19.99 for 0.01. The server grows from 42 to 126 KiB, minified and compressed.
- **ata-validator 1.66.2.** It runs in a Worker without a build step and passes the same 121 cases, and recursive branching is exponential here too. Listing all errors of a crafted 1 MiB body exhausts a heap of 128 MB, and the mode that stops early gives no location. Some patterns with `\p{...}` run on `RegExp`, for up to 18 seconds. Its code generator gives a wrong verdict in one case of the suite. It has one maintainer and 194 releases in nine months, with 2.0 a release candidate. The server grows from 42 to 108 KiB.
- **Validators that need no generated code**, run with code generation blocked. `@cfworker/json-schema`, TypeBox and json-schema-library hang on `^(a+)+$` with a string of 33 characters and overflow the stack on 1,000 levels of nesting. schemasafe cannot run. Of the 1,336 tests of the official suite, Zod's `fromJSONSchema` passes 650, Hyperjump 1,156 and Cabidela 910.

A library that passes the shared cases and bounds its work is a reason to revisit this.

## Why a package

- **Judging a value by a schema is a purpose of its own.** A queue consumer, a webhook or a configuration file needs it without a server, routes or OpenAPI.
- **The bound is easier to keep where it is all there is.** The package's invariants, its copy of the official suite and its place in the threat model are about one thing.
- **Rejected: a sub-path of `httpserver`.** That package is private, and a consumer would install a server to judge a value.
- **Rejected: a part of `common`.** Almost every package depends on `common`, and only the server judges a value.

## What it decides

- **The first failure ends a judgement**, and `allErrors` asks for the rest, up to 100. Most callers need a verdict and one reason, and a list costs the judging of everything after the first. The verdict is the same either way.
- **`pattern` is matched by the package**, which follows all ways to match at once, so the time grows with the length of the text times the size of the pattern. A `RegExp` backtracks, and refusing every pattern on which it can would refuse ordinary ones. Lookaround, backreferences and inline modifiers are refused.
- **A counted repeat is written out**, so more than 1,000 copies of a part, nested counts multiplied, are refused. An accepted pattern can still take seconds on a text of 1 MiB; the caller's limit on the text and a `maxLength` bound it.
- **It reads the JSON text itself.** `JSON.parse` rounds numbers and drops repeated names, and a refusal needs the location of a value.
- **A document's schemas are compiled from places the caller names.** The package so follows `$ref`, `$id` and `$anchor` across an OpenAPI document without knowing what an Operation is.
- **The compiled form is public**, because the server reads from it which types a parameter's text can be converted to. A change to it is a change of the package's interface.
- **`$dynamicRef`, `$vocabulary` and references to other documents are not supported**, and nothing is fetched.

## What it costs

The engine is ours to maintain, against the official suite less the omissions `suite.test.ts` lists, and against the shared cases, which run in the tests of the server.

Verdicts on a string, number, boolean, `null` or empty array or object are kept only while it is judged, since a large value holds many of them. So work on such values can grow with the square of the schema's size, though no faster than linearly with the value and never exponentially.
