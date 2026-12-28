import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { detectRuntime } from "@vipengele/ts-core-common/runtime";
import { argumentsLayer, environmentLayer } from "@vipengele/ts-core-config";
import { type Logger, type LoggerProvider, Logging } from "@vipengele/ts-core-observability/logger";
import { HostError } from "./errors";
import type { HostConfiguration, HostDefaults, HostOptions, Loaded, WorkerHostOptions } from "./options";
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
export interface NodeHost<T> extends Host<T> {}

/** A Host that sets up on its first request. */
export interface WorkerHost<T> extends Host<T> {
  /**
   * Sets the Host up on the first call, with `bindings` as the environment, then answers with
   * `next`, whose errors pass through. A number, a boolean or an array of these is read as
   * `environmentLayer` reads it, a binding of another kind sets nothing, and `VPG_LOG` counts only as
   * a string. When set-up fails, the error is written to the console, the answer is a 500 that says
   * nothing of it, and the next call tries again.
   */
  handle(bindings: object, next: () => Response | Promise<Response>): Promise<Response>;
}

/** Structural, since the package type-checks without `@types/node`. */
interface ProcessSource {
  readonly process: { readonly env: Readonly<Record<string, string | undefined>>; readonly argv: readonly string[] };
}

const ARGUMENT_ALIASES = { "log-level": "logging.level", "log-format": "logging.format" };

/** The environment and arguments of the Node process; both empty in any other runtime. */
function processSources(): { env: Readonly<Record<string, string | undefined>>; args: readonly string[] } {
  if (detectRuntime() !== "node") {
    return { env: {}, args: [] };
  }
  const { env, argv } = (globalThis as unknown as ProcessSource).process;
  return { env, args: argv.slice(2) };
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
 */
function create<T extends HostDefaults>(options: HostOptions<T>): NodeHost<Loaded<T>> {
  const own = processSources();
  const env = options.env ?? own.env;
  const logger = loggerOf(options);
  const { configuration, root } = setUp(options, logger, {
    layers: [
      ...(options.file === undefined ? [] : [options.file]),
      environmentLayer(options.envPrefix, env),
      argumentsLayer(options.args ?? own.args, { aliases: ARGUMENT_ALIASES }),
    ],
    levelSpec: env.VPG_LOG,
  });
  return {
    logger: (category) => logger.logger(category),
    configuration: () => configuration,
    executionContext: () => root,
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
          console.error(error);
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
