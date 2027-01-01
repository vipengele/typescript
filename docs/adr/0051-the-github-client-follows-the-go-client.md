# The GitHub client follows the Go client

`@vipengele/ts-core-github` takes the shape of `go.vipengele.org/github`, so that code and people move between the two frameworks: its operation names, its read and write client types, the `./app` entry point that alone reaches the App credential, an Installation that holds and renews its own narrowed token, retries that are on unless turned off, and the rule that reads a rate limit. It is built over an `HttpClient` the application gives it, and replaces that client's `retry` filter so that attempts never multiply.

It differs from the Go client where Workers or the rest of this framework require it:

- A token exchange in progress is never shared between calls, only its result, and a token due for renewal is renewed by the call that needs it, not beside it: workerd lets no request await I/O another started, and ends work nothing awaits.
- Correlation headers are not sent to GitHub.
- Errors carry a `code` and a type-guard (ADR-0002), and every call takes an `ExecutionContext` (ADR-0043).

It also has what the Go client lacks: creating and editing issues, listing installations and their repositories, and telling a suspended installation from a missing one.

A client that makes no retries at all was rejected: a caller that cannot wait, such as a Worker, turns them off.
