# An OpenAPI document drives the HTTP server

The HTTP server exposes the Operations of the OpenAPI documents bound to it and its health endpoints, and nothing else: everything else is not found. Start-up fails on an Operation without a handler and no `catchAll`, a handler without an Operation, or a duplicate, and requests and responses are checked against the document. The behaviour is one contract with the Go server (vipengele/go), checked by shared cases that live in this repository.

- The server generates no code and a handler's types are its author's claim. Generating types or validators is left to applications.
- Every rule about a request lives in the core of `@vipengele/ts-core-httpserver`, which has no third-party runtime dependency. A host adapter translates requests and responses and, under a Host, also starts, drains and stops the platform's server (ADR-0047).
- A caller without valid credentials reaches only Operations the document leaves open, the health endpoints and CORS preflight; everything else is 401, so an anonymous caller cannot map which paths exist. Otherwise an unknown path is 404 and an undeclared method is 405.
- The server does not interpret security schemes or scopes. An Authenticator says who the caller is and an Authorizer, given the Operation and its declared security, whether they may run it. Asking the principal for the declared scopes would let every caller into an Operation that declares none.
- Declared security with no Authenticator or no Authorizer does not fail start-up: those Operations answer 401 and a warning is logged, since nobody is let in and the open Operations can be served.
- `catchAll` serves declared Operations that have no handler, and nothing outside the documents, so declared security still applies to it.
- A document is one bundled file: an external `$ref` fails start-up, since a Worker has no filesystem and a document must behave the same on every host.
