import { isLevel, type Threshold } from "@vipengele/ts-core-common";
import { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import { detectCapability } from "@vipengele/ts-core-common/runtime";
import { ConfigurationError, type ConfigurationLayer, type ConfigurationProblem, loadConfiguration } from "@vipengele/ts-core-config";
import {
  ansiFormatter,
  createConsoleSink,
  type Formatter,
  jsonLinesFormatter,
  type Logger,
  type LoggerProvider,
  type LoggingSettings,
  plainFormatter,
  type Sink,
} from "@vipengele/ts-core-observability/logger";
import { createConsoleLogger } from "./console-logger";
import type { HostConfiguration, HostDefaults, Loaded, WorkerHostOptions } from "./options";

/** A sink that can hand on what it holds back. A flush that resolves to `false` did not hand on everything. */
export type FlushableSink = Sink & { flush(timeoutMs?: number): Promise<unknown> };

/** What a completed set-up leaves. */
export interface SetUp<T> {
  readonly configuration: HostConfiguration<T>;
  readonly root: ExecutionContext;
  /** The sinks the Host was given that have a `flush` function, in the order they were added. */
  readonly flushable: readonly FlushableSink[];
  /**
   * Writes to the Host's console sink alone, whether or not the application added that sink, with the
   * redaction and the processors the application's records meet on their way to it.
   */
  readonly consoleLogger: Logger;
}

/** Where the configuration and the level spec of one set-up come from. */
export interface SetUpSources {
  /** Lowest precedence first. */
  readonly layers: readonly ConfigurationLayer[];
  /** The value of `VPG_LOG` in the Host's environment. */
  readonly levelSpec: string | undefined;
}

/** The formatter of each format; `auto` has none, which leaves the choice to the console sink. */
const FORMATTERS: ReadonlyMap<string, () => Formatter | undefined> = new Map<string, () => Formatter | undefined>([
  ["text", () => (detectCapability("ansiColour") ? ansiFormatter : plainFormatter)],
  ["json", () => jsonLinesFormatter],
  ["auto", () => undefined],
]);

function isThreshold(value: string): value is Threshold {
  return isLevel(value) || value === "off";
}

function isFlushable(sink: Sink): sink is FlushableSink {
  return typeof (sink as Partial<FlushableSink>).flush === "function";
}

/** Loads the configuration and checks the logging keys, whose allowed values the loader does not know. */
function load<T extends HostDefaults>(defaults: T, layers: readonly ConfigurationLayer[]) {
  const { value, sources } = loadConfiguration({ ...defaults, logging: { level: "info", format: "auto", ...defaults.logging } }, ...layers);
  const configuration = value as unknown as HostConfiguration<Loaded<T>>;
  const { level, format } = configuration.logging;
  const formatter = FORMATTERS.get(format);
  if (isThreshold(level) && formatter !== undefined) {
    return { configuration, level, formatter: formatter() };
  }
  const problems: ConfigurationProblem[] = [];
  const refuse = (key: string, expected: string): void => {
    const source = sources.get(key) as string;
    problems.push({ key, source, message: `${key}: expected ${expected} from ${source}` });
  };
  if (!isThreshold(level)) {
    refuse("logging.level", "trace, debug, info, warn, error, fatal or off");
  }
  if (formatter === undefined) {
    refuse("logging.format", "text, json or auto");
  }
  throw new ConfigurationError(problems);
}

/**
 * Loads the configuration, starts the Root Context for a default Host and configures `logger`. It is
 * synchronous, and configuring the logger is its last step, inside the start of the root: `start`
 * refuses a started root before that step and freezes the root only after it, so a set-up that throws
 * leaves the logger as it was and can be repeated.
 */
export function setUp<T extends HostDefaults>(
  options: WorkerHostOptions<T>,
  logger: Pick<LoggerProvider, "configure">,
  { layers, levelSpec }: SetUpSources,
): SetUp<Loaded<T>> {
  const { configuration, level, formatter } = load(options.defaults, layers);
  const consoleSink = createConsoleSink({ formatter });

  const configureLogger = (): LoggingSettings =>
    logger.configure((builder) => {
      builder.ignoreEnvironment().addLevels({ "*": level });
      if (options.logging === undefined) {
        builder.addSink(consoleSink);
      } else {
        options.logging(builder, { configuration, consoleSink });
      }
      if (levelSpec !== undefined) {
        builder.addSpec(levelSpec);
      }
    });

  let settings!: LoggingSettings;
  let root: ExecutionContext;
  if (options.default === false) {
    settings = configureLogger();
    root = ExecutionContext.root();
  } else {
    root = ExecutionContext.start((starting) => {
      options.initialise?.(starting);
      settings = configureLogger();
    });
  }
  const { sinks, processors, redaction } = settings;
  const consoleProcessors = sinks.find(({ sink }) => sink === consoleSink)?.processors ?? [];
  return {
    configuration,
    root,
    flushable: sinks.map(({ sink }) => sink).filter(isFlushable),
    consoleLogger: createConsoleLogger((builder) =>
      builder.redaction(redaction).addSink(consoleSink, { processors: [...processors, ...consoleProcessors] }),
    ),
  };
}
