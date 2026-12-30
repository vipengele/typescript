# The HTTP server owns its schema engine and ships as one package

Status: amended by `0050-the-json-schema-validator-is-a-package-of-its-own.md`: the engine is the package
`@vipengele/ts-core-jsonschema`, which matches `pattern` itself in linear time, and the comparison with
libraries there replaces the one here. One package for the server and its adapters stands.

`@vipengele/ts-core-httpserver` judges requests and responses with a JSON Schema 2020-12 engine of its own, and both hosts are sub-paths of that one package: `./cloudflare`, and `./fastify` with Fastify as an optional peer. This supersedes the part of ADR-0044 that gave each host its own package and third-party validator.

## Why not a library

The contract shared with the Go server requires that the work of judging a body grows with its size times the schema's size. A document may hold a recursive schema whose `anyOf` or `allOf` reaches the same schema through two branches; an engine that does not remember its verdicts doubles its work at every level, so a request of about 2 KB stops the server for everyone.

- **Ajv and `@cfworker/json-schema` fail the contract.** Run against its cases, on the three that hold such a schema Ajv did not finish in 15 seconds on any, and `@cfworker/json-schema` overflowed the stack on two and did not finish the third.
- **No alternative documents a bound.** ata-validator, Hyperjump, z-schema, Cabidela, schemasafe, jetio and Blaze were compared by their documentation, not run. None says it remembers verdicts. ata-validator is the closest, with an interpreter that needs no code generation, and has one maintainer. schemasafe and jetio generate code at run time, which a Worker forbids; Cabidela lacks `format`, `uniqueItems` and `if`; Blaze is AGPL or commercial.
- **Much of the contract is outside a validator.** A repeated name in a JSON object is refused, numbers are compared as written and not as rounded, and a parameter's text is read by the types its schema names or implies. Each needs the document's text or a walk of the schema that no library exposes.
- **Two engines can disagree.** They differ in which location they report, and one engine answers the same on every host by construction.

A library that documents and passes the shared cases would be a reason to revisit this.

## What it costs

- The engine is ours to maintain. It is checked by the shared cases and by the official JSON Schema test suite for the draft, less what this server does not do (`$dynamicRef`, `$vocabulary`, references to other documents, formats as mere annotations).
- `pattern` runs on the runtime's own `RegExp`, which can backtrack. Start-up refuses lookaround, backreferences and a repeated group in which the next character can be matched in more than one way, such as `(a+)+` or `(a|aa)*`. This also refuses some patterns that match every text in one way, which have to be rewritten. A group whose every step is decided by the next character, such as `(-[a-z]+)*`, is accepted. No accepted pattern therefore takes time exponential in the text's length; it can still be slower than linear, and outside repeated groups the ways to match multiply with the pattern's own length.
- A whole number in a request, written with digits only, that a JavaScript number cannot hold exactly is never rounded: it is refused with 400, or read as a string in a parameter that may be one.

## One package

The adapters hold no rule about a request: they translate a host's request and response and, under a Host, start, drain and stop the platform's server. So nothing third-party separates them any more. One package keeps the core and an adapter at one version and leaves the contract between them internal.
