import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Configuration, ConfigurationLayer } from "@vipengele/ts-core-config";
import type { LoggingBuilder, Sink } from "@vipengele/ts-core-observability/logger";
import type { SignalSource } from "./service";

/**
 * The defaults a Host accepts: any object, whose `logging.level` and `logging.format`, where it
 * declares them, are strings. Each `object &` keeps a type that declares neither from being refused
 * for having no property in common.
 */
export type HostDefaults = object & {
  readonly logging?: object & { readonly level?: string; readonly format?: string };
};

/** What the defaults `T` are loaded as. */
export type Loaded<T> = Configuration<T>["value"];

/** The configuration `T` of a service, with the logging keys the Host declares. */
export type HostConfiguration<T> = T & { readonly logging: { readonly level: string; readonly format: string } };

/** What the `logging` callback is given beside the builder. */
export interface LoggingInput<T> {
  readonly configuration: HostConfiguration<T>;
  /**
   * The Host's own console sink, in the format `logging.format` asks for. The callback adds it
   * for log records to reach the console. The Host reports a sink that fails to flush here, added or not.
   */
  readonly consoleSink: Sink;
}

/** Whether the Host is the realm's default one. Only that Host starts the Root Context, so only it takes `initialise`. */
type RootOptions =
  | {
      /** `true` unless set: the Host starts the Root Context and configures the process-wide logger. */
      readonly default?: true;
      /** Sets properties on the Root Context, synchronously, before it starts. It runs again when a failed set-up is repeated. */
      readonly initialise?: (root: ExecutionContext) => void;
    }
  | {
      /** The Host has a logger provider of its own, and neither starts the Root Context nor needs it started. */
      readonly default: false;
      readonly initialise?: never;
    };

export type WorkerHostOptions<T extends HostDefaults> = RootOptions & {
  /**
   * Declares every configuration key and its type. The Host declares `logging.level` (`info`) and
   * `logging.format` (`auto`) where the defaults do not.
   */
  readonly defaults: T;
  /** The prefix of the environment variables the configuration is read from; `""` for none. */
  readonly envPrefix: string;
  /**
   * Composes the logger's configuration, and adds every sink, the console included. The builder
   * already holds the level of `logging.level` for `*`; `VPG_LOG` is applied after the callback.
   */
  readonly logging?: (builder: LoggingBuilder, input: LoggingInput<Loaded<T>>) => void;
};

export type HostOptions<T extends HostDefaults> = WorkerHostOptions<T> & {
  /** The configuration file, a layer from `@vipengele/ts-core-config/file`. */
  readonly file?: ConfigurationLayer;
  /** The environment variables; the process's own unless given. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The command-line arguments; the process's own unless given. */
  readonly args?: readonly string[];
  /** How long all the services together may take to stop, above 0 and at most 2 147 483 647; 10 000 unless given. */
  readonly gracePeriodMs?: number;
  /** Where `run` listens for SIGINT and SIGTERM; the process itself unless given. */
  readonly signals?: SignalSource;
};
