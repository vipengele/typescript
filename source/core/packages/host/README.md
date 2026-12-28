# @vipengele/ts-core-host

One Host per service: it loads the configuration, sets up logging and starts the Root Context.
`Host.create` sets up at once and runs Hosted Services. `Host.forWorker` sets up on a Worker's first
request.

```sh
pnpm add @vipengele/ts-core-host
```

ESM only, side-effect free. An application that reads a configuration file also depends on
`@vipengele/ts-core-config`, for `yamlFileLayer`.

A Node service, a Worker, log sinks and shutdown are in the
[usage guide](https://github.com/vipengele/typescript/blob/main/docs/guides/host.md).

## `Host.create` and `Host.forWorker`

```ts
import { Host } from "@vipengele/ts-core-host";

const host = Host.create({ defaults: { server: { port: 8080 } }, envPrefix: "APP" });

host.configuration().server.port; // 8080
host.logger("orders").info(host.executionContext(), "ready");
```

| Option | Meaning |
|--------|---------|
| `defaults` | declares every configuration key and its type |
| `envPrefix` | required, without a trailing underscore; `""` for none |
| `default` | `true` unless set: the Host starts the Root Context and configures the process-wide logger |
| `initialise(root)` | sets properties on the Root Context; not with `default: false` |
| `logging(builder, { configuration, consoleSink })` | adds every log sink; without it the Host adds its console sink |
| `file` | `Host.create` only: the configuration file layer |
| `gracePeriodMs` | `Host.create` only: above 0 and at most 2 147 483 647, else a `RangeError`; 10 000 |
| `env`, `args`, `signals` | `Host.create` only: the process's own on Node; none elsewhere unless given |

The defaults, the file, the environment and the arguments are loaded in that order, a later one
winning. The Host declares `logging.level` (`info`) and `logging.format` (`auto`), also set by
`--log-level` and `--log-format`. `VPG_LOG` wins over the level per category, and `Logging.override`
wins over both.

`Host.create` throws a `ConfigurationError` when the configuration cannot be loaded, and a
`RootContextStartedError` when a default Host finds the root started. A failed set-up leaves logging
as it was.

| Method | On | Meaning |
|--------|----|---------|
| `logger(category)` | both | a Logger; one taken before set-up follows it |
| `configuration()` | both | the loaded configuration, deeply frozen |
| `executionContext()` | both | the Root Context |
| `add(service)` | `NodeHost` | adds a Hosted Service, before `run` |
| `run()` | `NodeHost` | runs the services until they finish, one fails or the process is signalled |
| `handle(bindings, next)` | `WorkerHost` | sets up on the first call, then answers with `next` |

## Services and `run()`

A `Service` has a `name`, `start(ctx)`, a `done` promise and `stop(forced)`. Services start in the
order added and stop in reverse, within one grace period. A second signal, or the end of that period,
aborts `forced`, and `run()` rejects without waiting for the services left. A signal within 500 ms of
the first counts as the same one and is ignored: `npm run` forwards a Ctrl-C the process already got.

`run()` resolves when every service finished, or stopped without error after a signal. It rejects
with the first failure. Sinks that have a `flush` function are flushed first, for up to 2 seconds,
and stay open. The Host never calls `process.exit`.

## What the Host writes to the console

A failed flush, and a Worker's failed set-up, are written to the console as log records under
`vipengele.host`. They show the type, code, message and stack of the error, of its `cause` chain and
of its `errors`. They never show another property of an error, the content of a thrown value that is not
an `Error`, a string included, or a Root Context property, so none of your `redaction` or processors is
applied. Error messages and stacks are not scanned for secrets, so keep secrets out of them. Throw an
`Error`, and put what the operator needs in its message. The Worker's caller gets a 500 that says
nothing of the error.

## Errors

A `HostError`, tested with `isHostError`, has one of these codes:

| Code | Meaning |
|------|---------|
| `host.not-ready` | a Worker's Host was read before its set-up |
| `host.no-service` | `run` with no service; call `add` and `run` again |
| `host.already-running` | `add` or a second `run` after `run` |
| `host.grace-expired` | the services did not all stop within the grace period |
| `host.interrupted` | a second signal, more than 500 ms after the first, arrived before the services had stopped |
