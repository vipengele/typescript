# Using `@vipengele/ts-core-host`

A guide to running a service under one Host, which loads the configuration, sets up logging and
starts the Root Context. The [package README](../../source/core/packages/host/README.md) is the
reference for options, methods and errors. The umbrella `@vipengele/ts` does not re-export this
package.

## A Node service

A Hosted Service is `name`, `start`, `done` and `stop`. This one puts `node:http` under a Host:

```ts
import { createServer } from "node:http";
import { Host, type Service } from "@vipengele/ts-core-host";

const host = Host.create({ defaults: { server: { port: 8080 } }, envPrefix: "APP" });
const log = host.logger("orders.http");

function httpService(port: number): Service {
  const server = createServer((_request, response) => response.end("ok\n"));
  const done = new Promise<void>((resolve, reject) => {
    server.on("close", resolve);
    server.on("error", reject);
  });
  return {
    name: "http",
    done,
    start: (ctx) =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, () => {
          log.info(ctx, "listening", { port });
          resolve();
        });
      }),
    stop: (forced) => {
      server.close();
      if (forced.aborted) {
        server.closeAllConnections();
      } else {
        forced.addEventListener("abort", () => server.closeAllConnections(), { once: true });
      }
      return done;
    },
  };
}

host.add(httpService(host.configuration().server.port));
await host.run();
log.info(host.executionContext(), "stopped");
```

`APP_SERVER_PORT=9090 node main.ts` listens on 9090. On SIGINT or SIGTERM the server stops taking
connections, finishes the requests in flight, and `run()` resolves.

- `start` resolves when the service is ready. Services start in the order added and stop in reverse.
  `ctx` is the Root Context.
- `done` resolves when the service has finished and rejects when it has failed. It settles after
  `stop`. A finished service is not stopped, and `run()` resolves when all have finished.
- `stop(forced)` drains. `forced` aborts when the service must close at once. `stop` may be called
  while `start` is pending, or with `forced` already aborted. A service still starting when shutdown
  begins is stopped too.

A rejected `start`, a rejected `done` or a signal begins shutdown. All services share one grace
period, `gracePeriodMs`, 10 000 by default. A second signal ends it early. A first signal that
arrives while a failure is shutting the Host down forces nothing; the next one does.

A SIGINT or SIGTERM within 500 ms of the first signal counts as the same signal and is ignored. Under
`npm run`, one Ctrl-C reaches the process twice: from the terminal, and forwarded by npm. The window
does not extend the grace period: a `gracePeriodMs` below 500 still ends on time.

## An HTTP server

[`@vipengele/ts-core-httpserver`](httpserver.md#under-a-host) puts its server under a Host, so a service writes
no `Service` of its own for it. `server` is an `HttpServer` the application builds in `server.ts`.

In a Node process, with Fastify:

```ts
import { Host } from "@vipengele/ts-core-host";
import { fastifyBuilder } from "@vipengele/ts-core-httpserver/fastify";
import { server } from "./server";

const host = Host.create({ defaults: { server: { port: 8080 } }, envPrefix: "APP" });

fastifyBuilder(server)
  .hostedBy(host)
  .listen({ port: host.configuration().server.port, host: "0.0.0.0" })
  .build();

await host.run();
```

Without `host`, the server listens on `localhost`, which no other machine reaches.

In a Cloudflare Worker:

```ts
import { Host } from "@vipengele/ts-core-host";
import { workerBuilder } from "@vipengele/ts-core-httpserver/cloudflare";
import { server } from "./server";

const host = Host.forWorker({ defaults: {}, envPrefix: "APP" });

export default workerBuilder(server).hostedBy(host).build();
```

The server writes its records to the Host's logger unless it is given one. The
[server's guide](httpserver.md#under-a-host) has how it drains and what a failed set-up answers.

## Configuration

A later source wins, key by key:

1. `defaults`
2. `file`, a layer such as `yamlFileLayer("config.yaml")` from `@vipengele/ts-core-config/file`
3. the environment, with `envPrefix`: `APP` reads `server.port` from `APP_SERVER_PORT`
4. the arguments: `--server.port=9090`

`envPrefix` has no trailing underscore. [Using `@vipengele/ts-core-config`](config.md) describes keys,
values and errors. `env`, `args` and `signals` come from the process on Node only. On Deno and Bun,
pass them.

The Host declares `logging.level` (`info`) and `logging.format` (`auto`), also set by `--log-level`
and `--log-format`. The level is a logger level or `off`, and the format is `text`, `json` or `auto`.
Another value is a `ConfigurationError` that names the key, the source and the allowed values,
without quoting the value.

`Host.create` refuses a top-level `logLevel` or `logFormat` in the defaults, since
its argument would have the same name.

For log levels, lowest first:

1. `logging.level`, for every category
2. the levels the `logging` callback adds
3. `VPG_LOG` in the Host's environment, per category: `VPG_LOG="orders:debug"` beats `--log-level`
4. `Logging.override` and the console handle, set while the service runs

## Log sinks

Without a `logging` callback the Host writes to the console. With one, the callback adds every sink.
`consoleSink` is the Host's console sink, in the format `logging.format` asks for:

```ts
import { Host } from "@vipengele/ts-core-host";
import { createOtlpLogSink } from "@vipengele/ts-core-observability/logger";

export const host = Host.create({
  defaults: { otlp: { url: "http://localhost:4318/v1/logs" } },
  envPrefix: "APP",
  logging: (builder, { configuration, consoleSink }) => {
    builder.addSink(createOtlpLogSink({ url: configuration.otlp.url })).addSink(consoleSink);
  },
});
```

Before `run()` settles, the Host flushes the sinks given to `addSink` that have a `flush` function,
for up to 2 seconds in all. It does not close them, so the application can still log. A sink
wrapped inside another is not flushed by the Host.

A failed or incomplete flush does not change the outcome. The Host writes it to its console sink as an
`error` record under `vipengele.host`, whatever the log level, and even when the callback did not add
that sink. The record goes to no other sink, and none of the callback's `redaction` or processors
applies to it.

The record shows the type, code, message and stack of the error, of its `cause` chain and of its
`errors`. It leaves out every other property of an error, the content of a thrown value that is not an
`Error`, a string included, and the Root Context's properties, since any of them may be private. Error
messages and stacks are not scanned for secrets, so keep secrets out of them. Throw an `Error`, and put
what the operator needs in its message.

## Exiting and error reporting

The Host never calls `process.exit` and sets no exit code. A `run()` rejection left uncaught ends the
process with code 1. A forced stop can leave connections open, which keep the process running, so an
application that catches the rejection exits itself.

An error reporter is the application's to flush, after `run()`:

```ts
import { Host, type Service } from "@vipengele/ts-core-host";
import { createConsoleTransport, createReporter } from "@vipengele/ts-core-observability/errors";

const host = Host.create({ defaults: {}, envPrefix: "APP" });
const reporter = createReporter((builder) => builder.transport(createConsoleTransport()));

export async function main(service: Service): Promise<void> {
  host.add(service);
  let failed = false;
  try {
    await host.run();
  } catch (error) {
    failed = true;
    reporter.captureException(host.executionContext(), error);
  }
  await reporter.close(2_000);
  if (failed) {
    process.exit(1);
  }
}
```

`run()` rejects with the first failure: a service's own error, or a `HostError` with code
`host.grace-expired` or `host.interrupted`. Later failures are logged at `error` under
`vipengele.host`.

## A Worker

Declare the Host at module scope and give each request to `handle`:

```ts
import { Host } from "@vipengele/ts-core-host";

const host = Host.forWorker({ defaults: { greeting: "Hello" }, envPrefix: "APP" });
const log = host.logger("greeter");

export default {
  fetch(_request: Request, env: object): Promise<Response> {
    return host.handle(env, () => {
      log.info(host.executionContext(), "greeting");
      return new Response(host.configuration().greeting);
    });
  },
};
```

The first call sets the Host up from its bindings, which are the environment. There is no file and no
command line. A number, a boolean or an array of these is read as [Workers](config.md#workers)
describes, and `VPG_LOG` counts only as a string. `configuration()` and `executionContext()` throw a
`HostError` with code `host.not-ready` before that call. `logger()` works from the start.

When set-up fails, the Host answers 500 with a problem body that says nothing of the error, and tries
again on the next call. It writes the error to the console as an `error` record under
`vipengele.host`, in the format that suits the runtime. The record shows and leaves out what that of a
[failed flush](#log-sinks) does, so the properties `initialise` has set are not in it. An error from
your handler passes through.

A Worker's Host has no `run()` and flushes no sink. A sink that holds records back, such as the OTLP
or batching sink, can lose them when the isolate stops, so log to the console on Workers.

## A second Host

A Host with `default: false` has a logger provider of its own. It neither starts the Root Context nor
needs it started, and takes no `initialise`. Create the default Host first: until it is created, the
Root Context holds none of the properties `initialise` sets.

```ts
import { Host } from "@vipengele/ts-core-host";
import { contextKey } from "@vipengele/ts-core-common/execution-context";

const region = contextKey<string>("region");

export const host = Host.create({
  defaults: {},
  envPrefix: "APP",
  initialise: (root) => root.set(region, "eu-west"),
});
export const audit = Host.create({ defaults: {}, envPrefix: "AUDIT", default: false });
```
