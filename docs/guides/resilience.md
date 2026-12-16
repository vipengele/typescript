# Using `@vipengele/ts-core-resilience`

A guide to choosing policies, building them from a registry and a config file, composing them,
watching their events and testing them without waiting. The package README is the reference for every
option; this guide says how the parts fit. The umbrella `@vipengele/ts` re-exports the root of
`@vipengele/ts-core-resilience`.

## The five policies

Every policy has a `name` and `execute(op, options?)`, and wraps one operation. They answer different
questions:

| Policy | Factory | Use it when | It refuses with |
|--------|---------|-------------|-----------------|
| Retry | `createRetry` | a failure is transient and the operation is safe to repeat | the last attempt's own error |
| Timeout | `createTimeout` | a slow call is worse than a failed one | `OperationTimeoutError` |
| Circuit breaker | `createCircuitBreaker` | a dependency that keeps failing should be left alone for a while | `CircuitOpenError` |
| Rate limiter | `createRateLimiter` | you must stay under a quota, yours or the dependency's | `RateLimitExceededError` |
| Bulkhead | `createBulkhead` | one slow dependency must not use up every concurrent slot | `BulkheadFullError` |

The operation receives `{ attempt, signal }` and has to pass `signal` on to whatever it awaits: a
timeout stops waiting for work that ignores it, it cannot stop the work.

```ts
import { createTimeout } from "@vipengele/ts-core-resilience/timeout";

const timeout = createTimeout("profile.fetch", { durationMs: 2_000 });

const response = await timeout.execute(({ signal }) => fetch("https://example.com/profile", { signal }));
```

Each policy is also a sub-path (`./retry`, `./timeout`, `./circuit-breaker`, `./rate-limiter`,
`./bulkhead`), so a bundler keeps only the ones imported.

## A registry holds named policies

Creating policies one by one repeats their settings at every call site. `createRegistry` holds one
instance per kind and name, built from layered configuration, so the same name gives the same policy
everywhere.

```ts
import { createRegistry } from "@vipengele/ts-core-resilience/registry";

const registry = createRegistry((builder) =>
  builder
    .defaults("timeout", { durationMs: 5_000 })
    .defaults("retry", { maxAttempts: 4 })
    .configure("retry", "profile.api", { maxAttempts: 6 })
    .configure("timeout", "profile.api", { durationMs: 2_000 }),
);

const retry = registry.retry("profile.api");
const timeout = registry.timeout("profile.api");
const same = registry.retry("profile.api");
```

A policy's config is built from four layers, each a shallow merge over the one before:

1. `builtInDefaults`, the package's own numbers;
2. `defaults(kind, config)`, for every name of that kind;
3. `configure(kind, name, config)`, for one name;
4. the override passed to the call that creates the policy.

Here `registry.retry("profile.api")` gets `maxAttempts: 6` (layer 3 over layer 2) and the built-in
backoff. A nested object such as `slidingWindow` or `backoff` is replaced whole, and a field set to
`undefined` is skipped, so it cannot unset a value an earlier layer set.

The override of layer 4 is accepted only by the call that creates the policy. Once a kind and name
exist, any override other than `undefined` throws, so two callers cannot quietly disagree about a
policy they share:

```ts
const creating = registry.bulkhead("profile.db", { maxConcurrent: 5, maxQueue: 10 });
const reading = registry.bulkhead("profile.db");
```

## Configuration from a file

The package never reads a file: the consumer parses YAML or JSON, and `parseRegistryConfig` validates
the result into a layer for the builder's `fromConfig`. Durations are strings such as `"500ms"`, with
a unit of `ms`, `s`, `m` or `h`.

```yaml
# resilience.yaml
defaults:
  timeout: { duration: 5s }
retry:
  profile.api:
    maxAttempts: 4
    backoff: { type: exponential, initial: 200ms, max: 5s, jitter: full }
timeout:
  profile.api:
    duration: 500ms
circuitBreaker:
  profile.api:
    slidingWindow: { type: time, size: 1m }
    waitDurationInOpen: 30s
```

```ts
import { readFileSync } from "node:fs";
import { createRegistry, parseRegistryConfig, type RegistryConfig } from "@vipengele/ts-core-resilience/registry";
import { parse } from "yaml";

const config = parse(readFileSync("resilience.yaml", "utf8")) as RegistryConfig;
const registry = createRegistry((builder) => builder.fromConfig(parseRegistryConfig(config)));
```

A file cannot hold a function, so a predicate such as `shouldRetry` or `isFailure` is rejected there.
Set it in code with `configure`, after `fromConfig` so it layers on top of the parsed config.

An invalid key or value throws a `ResilienceConfigError` whose `path` lists the keys down to it, so a
bad file points at the line to fix:

```ts
import { isResilienceConfigError } from "@vipengele/ts-core-resilience/errors";

try {
  parseRegistryConfig({ retry: { "profile.api": { backoff: { type: "fixed", initial: "soon" } } } });
} catch (error) {
  if (isResilienceConfigError(error)) {
    console.error(error.path); // ["retry", "profile.api", "backoff", "initial"]
    console.error(error.message); // Invalid retry.profile.api.backoff.initial: ...
  }
}
```

Parsing checks the shape and each duration. A rule that spans fields, such as a `failureRateThreshold`
above 100, is left to the policy factories: it throws a `ResilienceConfigError` without a `path` when
the policy is first created, not when the config is parsed.

## Composing policies

`compose(...policies)` nests policies into one, the first outermost. Order is a design choice: it
decides what each policy sees.

```ts
import { compose } from "@vipengele/ts-core-resilience/compose";

const guarded = compose(retry, timeout);

const body = await guarded.execute(({ signal }) => fetch("https://example.com/profile", { signal }).then((r) => r.text()));
```

With `retry` outside `timeout`, each attempt gets its own deadline and the default `shouldRetry`
retries the `OperationTimeoutError`. Reversed, one deadline would bound all the attempts together.

`registry.pipeline(name)` composes the policies called `name` for you, in one fixed order, outermost
first: retry, circuit breaker, rate limiter, timeout, bulkhead. The order in which you configured them
or list `kinds` does not matter.

```ts
const pipeline = registry.pipeline("profile.api");
const only = registry.pipeline("profile.api", { kinds: ["retry", "timeout"] });

const profile = await pipeline.execute(({ signal }) => fetch("https://example.com/profile", { signal }));
```

That order puts the retry around everything, so each attempt is counted by the breaker and the rate
limiter and gets its own timeout. A refusal from the breaker, the limiter or the bulkhead is not
retried by the default `shouldRetry`, so an open circuit ends the retries at once. Without `kinds` a
pipeline takes every kind with a `configure` entry for the name, or an instance already created under
it; a `defaults` entry alone does not count. `registry.kinds(name)` lists them and creates nothing.

## Events

Each policy has an `events` listenable, and `registry.events` merges those of every policy the registry
created, including ones created after the listener was added:

```ts
const unsubscribe = registry.events.on((event) => {
  console.warn(event.kind, event.name);
});

unsubscribe();
```

`event.kind` tells the policies apart (`retry`, `retry-exhausted`, `timeout`, `circuit-state-changed`,
`circuit-call-not-permitted`, `rate-limit-exceeded`, `rate-limit-waited`, `bulkhead-rejected`), and
every event carries the policy's `name` and the time it happened, `at`. A listener that throws does not
reach the operation.

## The shared default registry

`defaultRegistry` is one registry per realm, held behind a `globalThis` slot, so every resolved copy of
the package in an application uses the same policies. The first call creates it, and may take a builder
callback; after that a call without a callback returns it and a call with one throws.

```ts
import { defaultRegistry } from "@vipengele/ts-core-resilience/registry";

defaultRegistry((builder) => builder.configure("timeout", "profile", { durationMs: 2_000 }));

const shared = defaultRegistry().timeout("profile");
```

Configure it once, at startup, before anything reads it. It always runs on the system clock and
scheduler, so its builder's `clock()` and `scheduler()` throw. A test that needs a controlled clock
builds its own registry with `createRegistry`.

## HTTP clients

`HttpClient.builder().resilience(registry, name)` from `@vipengele/ts-core-http` turns the policies a
registry holds for `name` into filters of an HTTP client. Where they sit in the filter chain, and how
retry decides what to repeat, is in the [HTTP guide](./http.md#resilience-from-a-registry).

## Testing

A registry takes a `clock` and a `scheduler`, and `createManualTime` from
`@vipengele/ts-core-common/testing` is both on a virtual timeline, so a retry backoff or a timeout
elapses by `advance` and not by waiting.

```ts
import { createManualTime } from "@vipengele/ts-core-common/testing";
import { isOperationTimeoutError } from "@vipengele/ts-core-resilience/errors";
import { createRegistry } from "@vipengele/ts-core-resilience/registry";
import { expect, test, vi } from "vitest";

test("a failed attempt is retried after its backoff", async () => {
  const time = createManualTime();
  const registry = createRegistry((builder) =>
    builder
      .clock(time.clock)
      .scheduler(time.scheduler)
      .configure("retry", "profile", { maxAttempts: 2 }),
  );
  let calls = 0;

  const pending = registry.retry("profile").execute(async () => {
    calls += 1;
    if (calls === 1) {
      throw new Error("flaky");
    }
    return "ok";
  });
  await vi.waitFor(() => expect(time.pendingSleeps).toBe(1));
  await time.advance(500);

  await expect(pending).resolves.toBe("ok");
  expect(calls).toBe(2);
});

test("a slow call is abandoned at its deadline", async () => {
  const time = createManualTime();
  const registry = createRegistry((builder) =>
    builder
      .clock(time.clock)
      .scheduler(time.scheduler)
      .configure("timeout", "profile", { durationMs: 2_000 }),
  );

  const pending = registry.timeout("profile").execute(() => new Promise<never>(() => {}));
  const outcome = pending.catch((error: unknown) => error);
  await vi.waitFor(() => expect(time.pendingSleeps).toBe(1));
  await time.advance(2_000);

  expect(isOperationTimeoutError(await outcome)).toBe(true);
});
```

The retry waits `builtInDefaults`' 500 ms fixed backoff. `advance` fires only the sleeps already
registered, so each test waits for its sleep to exist first. Do not combine `createManualTime` with
`vi.useFakeTimers()`. The circuit breaker takes a clock only, since it never sleeps; the rate limiter
and the bulkhead take both.
