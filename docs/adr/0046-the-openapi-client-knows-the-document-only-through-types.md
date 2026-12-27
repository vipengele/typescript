# The OpenAPI client knows the document only through types

`@vipengele/ts-core-openapi-client` calls an API through types the application generated from its OpenAPI 3.1 document. The framework generates nothing (ADR-0044) and the document is not loaded at run time, since a browser app would ship the whole of it and the types and the document could come from different versions. Types are erased, so the running client cannot tell what the document declares, and a call states whatever it needs to know.

- **A call names the refusals it handles**, `.handle(409)`, and only statuses the document declares for the Operation compile. It returns the 2xx Answers and the named ones, typed by status, and throws everything else. Returning every status would type a proxy's 502 as something the document says cannot happen. Throwing every refusal would lose its type, since a `catch` receives `unknown`.
- **A call names an answer that is not JSON**, `.accept("image/svg+xml")`. JSON is expected otherwise, so an HTML page sent with status 200 is thrown and never passes for the typed body.
- **Parameters are written in OpenAPI's default styles**, and the application states each exception once, when it creates the client. The generated types do not carry `style` or `explode`, so the type checker cannot notice a missing exception.
- **The client reads the package's own API Shape**, and `FromOpenApiTypescript` maps the output of openapi-typescript onto it, so another generator needs an adapter type and no change to the client. The alternative, reading openapi-typescript's `paths` directly, would make one tool's output format the package's public contract.
- **A call is a builder over an `HttpClient` the application built**, with its filters, and the package has no `fetch` and no filters of its own. `send` is callable only once every required part has been given.
- **The umbrella re-exports the root of the package**, as it does for http and resilience (ADR-0036).

The types of an answer are a claim: nothing checks it at run time, so an unknown field or enumeration value reaches the caller and an installed app survives an added one.
