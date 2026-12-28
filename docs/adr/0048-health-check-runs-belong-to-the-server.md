# Health check runs belong to the server, not to a request

The health endpoints need no credentials (ADR-0044), so a run per request lets anyone load what the checks reach. The HTTP server therefore has at most one run of each check inside its time limit, started by the request that finds none, and every other probe reads its outcome from memory. An outcome answers later probes for a second, or for the time the application gives that check.

- **A host hands over a way to keep a run alive.** Workers may end a request when its client disconnects, and the run with it, so `toWorker` passes on `waitUntil`. A run lost that way would delay every other probe. A host whose process outlives the request passes nothing.
- **A waiting probe polls on its own timer.** Awaiting the run's promise from another request fails in workerd once the request that made it has ended, and reading memory never does.
- **A run that never settles is replaced after a deadline past the time limit,** so a host that loses one delays probes and does not silence the check for good.
- **A run may start while one that timed out is still working.** Waiting for it would let a check that ignores its `AbortSignal` keep a recovered server down until it restarts.
- **The bound is per server instance.** Worker isolates share no memory, so each runs its own checks.

Running checks only for trusted callers would break the contract with the Go server, whose probes need no credentials. Leaving the limit to a proxy leaves a server without one exposed. Running checks on a timer is not possible on Workers, where nothing runs between requests.
