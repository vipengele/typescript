# The ExecutionContext is passed explicitly and required to log

An `ExecutionContext` is a Scope with an Execution ID, handed by argument to every logging call, error capture and HTTP client send, in servers, browser applications and the framework's own code. This mirrors the Go libraries (vipengele/go ADR-0056), where a Go and a TypeScript service calling each other keep one correlation and one shape: `newUnitOfWork` starts a correlation ID, `child` inherits it, and the root has none.

- The context is the only source of a record's attributes, breadcrumbs and trace IDs; there is no ambient Scope. A Worker without async context falls back to a synchronous stack, which loses ambient state at the first `await` and mixes concurrent requests; an argument cannot be lost. This supersedes the ambient, shared Scope tree of ADR-0006.
- A source that has no argument to take, such as a browser's automatic breadcrumbs, records on the root context.
- There is no context-less overload and no optional form: a forgotten context would silently start a new chain.
- The wire contract is Go's. `X-Correlation-Id` names one operation: the first participant creates it and every service forwards it unchanged, so one search reaches the whole operation and not only direct neighbours. `X-Upstream-Id` is the sender's Execution ID and `X-Upstream-Service` its service name. The client sends them to every host; a server takes exactly one valid value of each, ignores anything else, and never decides access by them. `X-Request-Id` identifies one request at one server and is a different value. Log fields have Go's names.
- A correlation ID is started by an explicit call, never inferred from the context tree. The root has none, so unrelated work of one process never shares one.
- A browser sends these headers only when asked to, since a custom header turns a simple cross-origin call into a preflighted one.
