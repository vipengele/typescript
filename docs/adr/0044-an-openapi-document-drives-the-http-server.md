# An OpenAPI document drives the HTTP server

The HTTP server exposes the Operations of the OpenAPI documents bound to it and its health endpoints, and nothing else: everything else is not found. Start-up fails on an Operation without a handler and no `catchAll`, a handler without an Operation, a duplicate, or declared security with no authenticator, and requests and responses are checked against the document. The behaviour is one contract with the Go server (vipengele/go), checked by shared cases that live in this repository.

- The server generates no code and a handler's types are its author's claim. Generating types or validators is left to applications.
- Routing and rules live in `@vipengele/ts-core-httpserver`, which has no third-party dependency. Each host is its own package with its own Schema Validator: `-cloudflare` on `@cfworker/json-schema`, since a Worker may not generate code during a request, and `-fastify` on Ajv, which Fastify already ships. Two engines can disagree, so both run one conformance suite.
- A caller without valid credentials reaches only Operations the document leaves open, the health endpoints and CORS preflight; everything else is 401, so an anonymous caller cannot map which paths exist. Otherwise an unknown path is 404 and an undeclared method is 405.
- `catchAll` serves declared Operations that have no handler, and nothing outside the documents, so declared security still applies to it.
- A document is one bundled file: an external `$ref` fails start-up, since a Worker has no filesystem and a document must behave the same on every host.
