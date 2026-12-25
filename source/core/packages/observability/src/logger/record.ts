import type { Attributes, Clock, Level, SerializedError } from "@vipengele/ts-core-common";
import type { ExecutionContext } from "@vipengele/ts-core-common/execution-context";
import type { Resource } from "@vipengele/ts-core-common/scope";
import type { ContextFields } from "../context-fields";
import type { RedactionSetting } from "../redaction";
import type { LogPolicy } from "./policy";
import type { LogTrace } from "../trace";

/**
 * One emitted log entry, the shape every {@link Sink} receives (ADR-0007). Its attributes merge
 * from least to most specific: the properties of the Execution Context the call was given, then the
 * bindings of the Logger that emitted it, then the attributes of the call, so a key the call passes
 * always wins. Its {@link ContextFields} and `trace` name that context and its span; a processor can
 * neither remove nor change them.
 */
export interface LogRecord extends ContextFields {
  /** Epoch milliseconds with a sub-millisecond fraction, read from the {@link Clock} in force. */
  readonly time: number;
  readonly level: Level;
  /** The Category of the Logger that emitted the record. */
  readonly category: string;
  readonly message: string;
  /**
   * The call's attributes over the Logger's bindings over the Execution Context's properties,
   * redacted when a {@link RedactionSetting} policy is in force.
   */
  readonly attributes: Attributes;
  /**
   * The ID the called server gave the HTTP request the record describes: the valid
   * `downstream_request_id` among the attributes, taken out of them. Like the
   * {@link ContextFields} it is never redacted, and no processor can remove or change it.
   */
  readonly downstream_request_id?: string;
  /** The thrown value passed to the call, with its whole `cause`/`errors` chain, when there is one. */
  readonly error?: SerializedError;
  /**
   * The span the Execution Context holds, when it holds a valid one (ADR-0045). A span that is
   * only active in OpenTelemetry is not read. It is never redacted.
   */
  readonly trace?: LogTrace;
}

/** The breadcrumb trail of the Unit of Work a record was written in, for a {@link Sink} to record into. */
export type BreadcrumbTrail = Pick<ExecutionContext, "addBreadcrumb">;

/**
 * A destination for {@link LogRecord}s. It is an object so that it can grow lifecycle methods
 * without changing what a sink is.
 *
 * `write` receives the record, the {@link Resource} in force when it was emitted and the trail of
 * the Execution Context it was emitted under; that `(record, resource, trail)` arity is part of the
 * `vipengele.logger.provider.v2` protocol (ADR-0005).
 * Whatever `write` returns is ignored: a returned promise is not awaited, and a rejection is not
 * observed. A synchronous throw is caught per sink and reported through
 * {@link EmitSettings.onSinkError}; it never reaches the caller of the Logger and never stops
 * another sink from receiving the record.
 */
export interface Sink {
  write(record: LogRecord, resource: Resource, trail: BreadcrumbTrail): void;
}

/**
 * A stage between a record and the sinks: it returns the record to pass on, the one it was handed
 * or another, or `null` to drop it. Processors run in the order they were added, each on what the
 * previous one returned. A global processor (`addProcessor`) sees every record ahead of every
 * sink, and its `null` drops the record for all of them; a per-sink processor (`addSink`'s
 * `processors`) runs after the global ones, ahead of its own sink alone, and its `null` drops the
 * record for that sink only. A processor sees the record after built-in redaction.
 */
export type LogProcessor = (record: LogRecord) => LogRecord | null;

/** A sink as a build carries it: the sink and the processors that run ahead of it alone, in order. */
export interface SinkRegistration {
  readonly sink: Sink;
  readonly processors: readonly LogProcessor[];
}

export type { RedactionSetting };

/**
 * Everything a Logger needs to turn a call into a record and deliver it. A Logger reads these on
 * every call, so what it emits through follows the configuration in force, not the one at its
 * creation.
 *
 * Where each part comes from:
 *
 * - `sinks`, `processors`, `clock`, `redaction` and `random` are builder state, carried by
 *   `LoggingBuild` alongside the level layers. A `configure` replaces the sinks; it never appends to those of an earlier one.
 *   A provider made by `createProvider` owns its sinks alone and shares none with the default
 *   provider.
 * - `resource` and `onSinkError` are provider settings, not builder state. They are wired in
 *   from `logging.ts`, because `logger.ts` cannot import `logging.ts` (logging, provider,
 *   logger and logging again would be an import cycle).
 * - `policy` is the provider's: the sampling and rate-limit rules of every layer in force, with the
 *   state of each rate-limit rule, which outlives a commit that leaves the rule unchanged.
 *
 * `createLogger` in `logger.ts` takes them as a third argument, after the category and the level
 * resolver:
 *
 * ```ts
 * createLogger(category: string, resolve: LevelResolver, emit: () => EmitSettings): Logger
 * ```
 *
 * `emit` is read on every call that passes the level check. A call with a sink then meets the
 * sampling rule and the rate limit, and only one that passes both builds a record. Building the
 * record (reading the clock unless the rate limit already did, serializing the error, redacting) happens inside one `try`/`catch`: a throwing clock or
 * redaction policy drops that record, delivers it to no sink and does not reach the caller. The
 * global processors run next, then delivery runs per sink: the sink's own processors, then its
 * `write` in its own `try`/`catch`. A failing processor or `write` is reported to `onSinkError`.
 */
export interface EmitSettings {
  /**
   * The sinks that receive each record, in order, each with its own processors. Every sink is
   * tried even when one throws.
   */
  readonly sinks: readonly SinkRegistration[];

  /** The processors every record passes through, in order, ahead of every sink's own. */
  readonly processors: readonly LogProcessor[];

  /** The source of {@link LogRecord.time}. */
  readonly clock: Clock;

  /** Redaction applied to a record's attributes and error chain; `null` disables it. */
  readonly redaction: RedactionSetting;

  /**
   * The sampling and rate-limit rules in force and the state of each rate-limit rule, local to the
   * provider. When absent, no call is sampled or rate-limited.
   */
  readonly policy?: LogPolicy;

  /**
   * The source of the number a sampling rule draws against, returning a value in `[0, 1)`. When
   * absent, `Math.random`.
   */
  readonly random?: () => number;

  /**
   * The {@link Resource} handed to every sink. It is a function, `Scope.resource` or a stand-in
   * for it, called once per record: the resource is only known once an application supplies it,
   * which can be after the Logger was created, so a value captured at creation would go stale.
   */
  readonly resource: () => Resource;

  /**
   * Called with the thrown value of a `Sink.write` that failed, with that sink as `source`, and
   * with the thrown value of a processor that failed — the `TypeError` for a return that is
   * neither a record nor `null`, or the error freezing its return raised — with that processor as
   * `source`. Each failure on each path is reported: a sink registered twice that throws twice is
   * reported twice, and whether a source is reported again is the provider's decision. It is
   * itself guarded: a throw from `onSinkError` is swallowed, so reporting a failure can never
   * break the call that emitted the record.
   */
  readonly onSinkError: (error: unknown, source: Sink | LogProcessor) => void;
}
