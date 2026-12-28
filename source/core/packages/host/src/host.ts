import { type Scheduler, systemScheduler } from "@vipengele/ts-core-common";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { detectRuntime } from "@vipengele/ts-core-common/runtime";
import { argumentsLayer, environmentLayer } from "@vipengele/ts-core-config";
import { createConsoleSink, type Logger, type LoggerProvider, Logging } from "@vipengele/ts-core-observability/logger";
import { createConsoleLogger } from "./console-logger";
import { HostError } from "./errors";
import type { HostConfiguration, HostDefaults, HostOptions, Loaded, WorkerHostOptions } from "./options";
import type { Service, SignalSource } from "./service";
import { type AddedService, ServiceRun } from "./service-run";
import { type SetUp, setUp } from "./set-up";

/** What a service's code is passed to reach its configuration, logging and Root Context. */
export interface Host<T> {
  /** A Logger for `category`. One obtained before the Host has set up follows the set-up. */
  logger(category: string): Logger;
  /** The loaded configuration, deeply frozen. Throws a {@link HostError} `host.not-ready` before the Host has set up. */
  configuration(): HostConfiguration<T>;
  /** The Root Context. Throws a {@link HostError} `host.not-ready` before the Host has set up. */
  executionContext(): ExecutionContext;
}

/** A Host that has set up by the time it is returned. */
export interface NodeHost<T> extends Host<T> {
  /**
   * Adds a service for `run` to start after those added before it. Throws a {@link HostError}
   * `host.already-running` once `run` has been called.
   */
  add(service: Service): void;
  /**
   * Starts the services one by one and waits until all have finished. A failure, a SIGINT or a SIGTERM
   * stops them in reverse order within the grace period, whose end, like a second signal, forces those
   * left to close and waits for none of them. A signal of either kind within 500 ms of the first
   * counts as the same one and is ignored.
   *
   * Resolves when every service finished, or stopped without error after a signal. Rejects otherwise
   * with the first failure: a service's own error, or a {@link HostError} `host.grace-expired` or
   * `host.interrupted`; later failures are logged. The log sinks are flushed first, for up to 2
   * seconds, and stay open; one that fails to flush is reported on the console alone. The process's
   * exit code is never set and the process never ended.
   *
   * Rejects with `host.no-service` when no service was added, after which one can be added and `run`
   * called again, and with `host.already-running` on any call after the one that ran.
   */
  run(): Promise<void>;
}

/** A Host that sets up on its first request. */
export interface WorkerHost<T> extends Host<T> {
  /**
   * Sets the Host up on the first call, with `bindings` as the environment, then answers with
   * `next`, whose errors pass through. A number, a boolean or an array of these is read as
   * `environmentLayer` reads it, a binding of another kind sets nothing, and `VPG_LOG` counts only as
   * a string. When set-up fails, the error is written to the console as a log record redacted with
   * `secretKeys`, whose error messages and stacks are not scanned for secrets; the answer is a 500
   * that says nothing of it, and the next call tries again.
   */
  handle(bindings: object, next: () => Response | Promise<Response>): Promise<Response>;
}

/** Structural, since the package type-checks without `@types/node`. */
interface ProcessSource {
  readonly process: { readonly env: Readonly<Record<string, string | undefined>>; readonly argv: readonly string[] } & SignalSource;
}

const ARGUMENT_ALIASES = { "log-level": "logging.level", "log-format": "logging.format" };

interface ProcessSources {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly args: readonly string[];
  readonly signals?: SignalSource;
}

const DEFAULT_GRACE_PERIOD_MS = 10_000;
/** The longest delay `setTimeout` honours; a longer one fires at once, which would leave no grace period at all. */
const MAX_GRACE_PERIOD_MS = 2_147_483_647;

/** The environment, arguments and signals of the Node process; none of them in any other runtime. */
function processSources(): ProcessSources {
  if (detectRuntime() !== "node") {
    return { env: {}, args: [] };
  }
  const { process } = globalThis as unknown as ProcessSource;
  return { env: process.env, args: process.argv.slice(2), signals: process };
}

/** The logger a Host configures: the process-wide one, or an unconfigured provider of its own. */
function loggerOf(options: { readonly default?: boolean }): Pick<LoggerProvider, "configure" | "logger"> {
  return options.default === false ? Logging.createProvider() : Logging;
}

/**
 * Creates a Host and sets it up at once: loads the defaults, the file, the environment and the
 * arguments, a later one winning, then configures logging and starts the Root Context.
 *
 * @throws ConfigurationError when the configuration cannot be loaded, or `logging.level` or
 * `logging.format` holds a value the logger does not have.
 * @throws RootContextStartedError when the Host is the default one and the Root Context has started.
 * @throws RangeError when `gracePeriodMs` is not above 0 and at most 2 147 483 647.
 */
function create<T extends HostDefaults>(options: HostOptions<T>): NodeHost<Loaded<T>> {
  return createHost(options, systemScheduler);
}

/** What `Host.create` does, with the timers of `run` on `scheduler`. */
export function createHost<T extends HostDefaults>(options: HostOptions<T>, scheduler: Scheduler): NodeHost<Loaded<T>> {
  const { gracePeriodMs = DEFAULT_GRACE_PERIOD_MS } = options;
  if (!(gracePeriodMs > 0 && gracePeriodMs <= MAX_GRACE_PERIOD_MS)) {
    throw new RangeError(`gracePeriodMs must be above 0 and at most ${MAX_GRACE_PERIOD_MS}, got ${gracePeriodMs}.`);
  }
  const own = processSources();
  const env = options.env ?? own.env;
  const logger = loggerOf(options);
  const { configuration, root, flushable, consoleLogger } = setUp(options, logger, {
    layers: [
      ...(options.file === undefined ? [] : [options.file]),
      environmentLayer(options.envPrefix, env),
      argumentsLayer(options.args ?? own.args, { aliases: ARGUMENT_ALIASES }),
    ],
    levelSpec: env.VPG_LOG,
  });
  const added: AddedService[] = [];
  let ran = false;

  function refuseAfterRun(): void {
    if (ran) {
      throw new HostError("host.already-running", "The host has already been run: add every service first, and call `run` once.");
    }
  }

  return {
    logger: (category) => logger.logger(category),
    configuration: () => configuration,
    executionContext: () => root,
    add(service) {
      refuseAfterRun();
      const { done } = service;
      // A `done` that rejects before `run` is reported by the run; until then nothing else handles it.
      done.catch(() => {});
      added.push({ service, done });
    },
    async run() {
      refuseAfterRun();
      if (added.length === 0) {
        throw new HostError("host.no-service", "The host has no service to run: call `add` before `run`.");
      }
      ran = true;
      await new ServiceRun(added, {
        context: root,
        logger: logger.logger("vipengele.host"),
        consoleLogger,
        signals: options.signals ?? own.signals,
        gracePeriodMs,
        scheduler,
        flushable,
      }).execute();
    },
  };
}

/** Creates a Worker's Host. At module scope it generates no ID, starts no timer and reads nothing. */
function forWorker<T extends HostDefaults>(options: WorkerHostOptions<T>): WorkerHost<Loaded<T>> {
  const logger = loggerOf(options);
  let done: SetUp<Loaded<T>> | undefined;

  function ready(): SetUp<Loaded<T>> {
    if (done === undefined) {
      throw new HostError("host.not-ready", "The host has not set up yet: a Worker's host does so on its first `handle`.");
    }
    return done;
  }

  return {
    logger: (category) => logger.logger(category),
    configuration: () => ready().configuration,
    executionContext: () => ready().root,
    async handle(bindings, next) {
      if (done === undefined) {
        const variables = bindings as Readonly<Record<string, unknown>>;
        const levelSpec = typeof variables.VPG_LOG === "string" ? variables.VPG_LOG : undefined;
        try {
          done = setUp(options, logger, { layers: [environmentLayer(options.envPrefix, variables)], levelSpec });
        } catch (error) {
          createConsoleLogger((builder) => builder.addSink(createConsoleSink())).error(
            ExecutionContext.root(),
            "The host failed to set up.",
            error,
          );
          const problem = { type: "about:blank", title: "Internal Server Error", status: 500 };
          return new Response(JSON.stringify(problem), { status: 500, headers: { "Content-Type": "application/problem+json" } });
        }
      }
      return next();
    },
  };
}

/** Creates a Host: `create` for a process, which sets up at once, `forWorker` for a Worker, which sets up on its first request. */
export const Host = Object.freeze({ create, forWorker });
