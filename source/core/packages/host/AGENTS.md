# @vipengele/ts-core-host

The Host: configuration, logging, the Root Context and Hosted Services. One entry point, `.` (`Host`,
`HostError`, its guard, and the types). Run commands from `source/core` (`pnpm build`,
`pnpm type-check`, `pnpm test`, `pnpm lint`, `pnpm format:check`). ADR-0047
(`docs/adr/0047-a-host-runs-a-service-and-a-worker-host-sets-up-on-its-first-request.md`) records the
decisions.

## Invariants

- Set-up is synchronous, and configuring the logger is its last step, inside `ExecutionContext.start`:
  a set-up that throws leaves logging as it was and can be repeated.
- `Host.forWorker` generates no ID, starts no timer and reads nothing until `handle`, which workerd
  requires of module scope.
- `run()` settles with every signal listener removed and no rejection unhandled, whatever the order
  of signals, failures, a pending `start` and the grace period.
- The Host never calls `process.exit` and sets no exit code.
- `Sink` and the logger provider have no `flush`; the Host takes the sinks from the settings
  `configure` returns and flushes those that have one. It closes none.
- The Host formats and prints nothing itself. A failed flush and a Worker's failed set-up are log
  records of a provider that has only a console sink (`src/console-logger.ts`), so bounds, escaping and
  layout are the logger's.
- Such a report carries no value under a key of the application's: no Root Context property, no
  property of an error but its `code`, no content of a thrown value that is not an `Error`. It
  therefore reads no redaction or processor of the application, whose private keys cannot be known when
  set-up fails.
- A Worker's failed set-up is answered with a 500 that carries nothing of the error.
- The package depends on no server and no server adapter.
- Dependencies are `@vipengele/ts-core-common`, `-config` and `-observability`, resolved through their
  built `dist/`. `src/shutdown.node.test.ts` and `src/workerd.node.test.ts` run this package's built
  `dist/`, so tests run after `build`.

## Layout

- `src/host.ts` holds both factories.
- `src/set-up.ts` loads the configuration, starts the root and configures the logger.
- `src/console-logger.ts` creates the logger for what the application's logging cannot carry.
- `src/service-run.ts` is one `run()`: start, wait, stop.
- `src/flush-sinks.ts` flushes the sinks.
