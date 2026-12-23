# The ExecutionContext holds its span and descends from one realm root

An `ExecutionContext` is the only source of a record's trace IDs, and every context descends from one Root Context per realm. This supersedes ADR-0021 and settles what ADR-0043 leaves open about sources that have no context to take.

- Trace IDs come from a span the context holds, run under it or attached to it. OpenTelemetry's global registry is not read when a record or event is written: an ambient span can belong to other work, which is the failure ADR-0043 removes ambient state to prevent. A span opened by other instrumentation appears only once it is attached.
- The realm has one Root Context, the same shape as Go's: a static value, never replaced, and the only context without a parent. There is no isolated execution; a new Unit of Work descends from the context it is begun on.
- The root is written at start-up: `ExecutionContext.start()` runs the application's initialiser and then freezes the root's properties. A property on the root reaches every record of the process, so no later code may change it.
- Global error handlers, automatic breadcrumbs and circuit-breaker transition logs record under it, so they need no wiring from the application and cannot be left without a context.
- The Breadcrumb trail follows the Runtime. In a browser page or web worker every context shares one trail, the page being the only Unit of Work. On a server, deriving a context continues its Unit of Work or begins a new one, and the Root Context's trail is never merged into another's: it holds lines from every request.
- A Security Context is established once on a context and inherited. A derived context may establish another only over a system principal, so a user never changes who it runs as. A context with a descendant holding its own Security Context takes a system principal but no user, whichever was authenticated first. The Root Context takes none.
