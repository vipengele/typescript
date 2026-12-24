import {
  type Attributes,
  type AttributesInput,
  type Clock,
  isLevel,
  type Level,
  normalizeAttributes,
  type SerializedError,
  type SerializeErrorOptions,
  serializeError,
  toJsonSafe,
} from "@vipengele/ts-core-common";
import {
  type Breadcrumb,
  contextBreadcrumbs,
  type ExecutionContext,
  isExecutionContext,
} from "@vipengele/ts-core-common/execution-context";
import { type Resource, Scope } from "@vipengele/ts-core-common/scope";
import type { RedactionPolicy } from "@vipengele/ts-core-redaction";
import { type ContextFields, contextAttributes, readContextFields } from "../context-fields";
import type { BreadcrumbTrail } from "../logger/record";
import { mergeAttributes } from "../merge-attributes";
import { type RedactionSetting, redactAttributes, redactError } from "../redaction";
import { type LogTrace, readSpanTrace } from "../trace";
import { createDeduper, type Deduper } from "./dedupe";
import type { ErrorEvent, ExceptionRecord, Mechanism, StackFrame } from "./event";
import { createEventId } from "./event-id";
import { markInApp } from "./stack/in-app";
import { createRateLimiter, DEFAULT_RATE_LIMIT, type RateLimiter, type RateLimitOptions } from "./rate-limit";
import { parseStack } from "./stack/parse-stack";
import type { Transport } from "./transport";

/**
 * What a caller hands the pipeline, plus its own level and attributes: a thrown value or a message
 * with the Execution Context it is captured under, or a Log Record's error, already serialized. A
 * `serialized-exception` runs every stage a thrown value does. Its `fields`, `trace` and `attributes`
 * are the record's, read from the context when the record was written, and `trail` is the breadcrumb
 * trail of that same context; no context is read again for them.
 */
export type CaptureInput =
  | {
      readonly kind: "exception";
      readonly context: ExecutionContext;
      readonly error: unknown;
      readonly level?: Level;
      readonly attributes?: AttributesInput;
    }
  | {
      readonly kind: "message";
      readonly context: ExecutionContext;
      readonly message: string;
      readonly level?: Level;
      readonly attributes?: AttributesInput;
    }
  | {
      readonly kind: "serialized-exception";
      readonly error: SerializedError;
      readonly level: Level;
      readonly attributes: AttributesInput;
      readonly fields: ContextFields;
      readonly trace?: LogTrace | undefined;
      readonly trail: BreadcrumbTrail;
    };

/** Whose execution an event describes: the context's fields and the span it holds. No later stage changes it. */
type Identity = ContextFields & { readonly trace?: LogTrace };

/** Runs one event through the pipeline and returns its id, whether or not the event reached the transport. Never throws. */
export type Capture = (input: CaptureInput, mechanism: Mechanism) => string;

/**
 * A stage between redaction and the transport: it returns the event to pass on, the one it was
 * handed or another, or `null` to drop it. Processors run in the order they were added, each on what
 * the previous one returned, and `beforeSend` runs once after all of them. Each sees the event after
 * redaction. A throw, or a result that is not an object, drops the event silently (ADR-0020). The
 * event's {@link ContextFields} and `trace` are put back on whatever it returns, so it can neither
 * remove nor change them.
 */
export type ErrorEventProcessor = (event: ErrorEvent) => ErrorEvent | null;

/** Everything one Reporter's pipeline reads for every event it runs. */
export interface Pipeline {
  readonly clock: Clock;
  readonly transport?: Transport | undefined;
  /** Run in this order, after redaction and before `beforeSend`. */
  readonly processors: readonly ErrorEventProcessor[];
  /** Run once, after every processor and before the transport; absent when none was set. */
  readonly beforeSend?: ErrorEventProcessor | undefined;
  /** What counts as in-app when frames are marked; every frame outside `node_modules` is in-app when absent. */
  readonly projectRoot?: string | undefined;
  /** Applied to every event between enrichment and the processors; no event is redacted when it is `null` or absent. */
  readonly redaction?: RedactionSetting | undefined;
  /**
   * The bounds every event is cut to: attributes and the exception chain through
   * `normalizeAttributes` and `serializeError`, `message` at `maxStringLength`, each link's
   * `frames` at `maxBreadth`. An absent option, or an absent object, takes `serializeError`'s default.
   */
  readonly limits?: Readonly<SerializeErrorOptions> | undefined;
  /**
   * The `deployment.environment.name` values events are sent for, checked before any stage runs.
   * Every environment is enabled when absent.
   */
  readonly enabledEnvironments?: readonly string[] | undefined;
  /**
   * The share of events kept, checked right after the environment gate: an event is kept when
   * `random()` returns less than it. Every event is kept when absent.
   */
  readonly sampleRate?: number | undefined;
  /** The source of the number every event is sampled with, in `[0, 1)`; `Math.random` when absent. */
  readonly random?: (() => number) | undefined;
  /**
   * Matched against every event after normalization and before enrichment; a match drops the event.
   * No event is dropped when absent.
   */
  readonly ignoreErrors?: readonly (string | RegExp)[] | undefined;
  /** Whether an event that duplicates the last one passed is dropped, after `beforeSend`. On when absent. */
  readonly dedupe?: boolean | undefined;
  /**
   * The token bucket events pass after deduplication, or `false` for none. A burst of 60 refilled at
   * 60 tokens per minute when absent.
   */
  readonly rateLimit?: false | Readonly<RateLimitOptions> | undefined;
  /** The most breadcrumbs an event carries, the newest kept; 0 attaches none. 100 when absent. */
  readonly maxBreadcrumbs?: number | undefined;
  /**
   * Run on a copy of each crumb of the trail, oldest first, before the newest `maxBreadcrumbs` are
   * kept. A throw, `null` or a result that is not an object drops that crumb alone. Every crumb is
   * kept as it is when absent.
   */
  readonly beforeBreadcrumb?: ((crumb: Breadcrumb) => Breadcrumb | null) | undefined;
}

/** The state one capture function keeps across the events it runs; a stage turned off has none. */
interface PipelineState {
  readonly deduper: Deduper | undefined;
  readonly limiter: RateLimiter | undefined;
}

/** `serializeError`'s default `maxBreadth`, which `frames` take when no `maxBreadth` is set. */
const DEFAULT_MAX_BREADTH = 100;

/** The most breadcrumbs an event carries when the pipeline sets no `maxBreadcrumbs`. */
const DEFAULT_MAX_BREADCRUMBS = 100;

/** An event after normalization, before enrichment: the payload a caller handed over, and nothing else. */
type NormalizedPayload = Pick<ErrorEvent, "message" | "exception">;

/** Anything that is not one of the six levels becomes `"error"`. */
function toLevel(level: unknown): Level {
  return isLevel(level) ? level : "error";
}

/**
 * Lifts a serialized error to an {@link ExceptionRecord}, giving every link of its `cause`/`errors`
 * chain its own `frames`. Each link is a new object whose fields are copied shallowly, so a link's
 * `data` is the one object the record shares with `serialized`; `detach` deep-copies it, for an
 * error a caller owns and may hold frozen.
 */
function toExceptionRecord(serialized: SerializedError, pipeline: Pipeline, detach: boolean): ExceptionRecord {
  const { cause, errors, ...rest } = serialized;
  const record: ExceptionRecord = { ...rest, frames: markInApp(boundFrames(parseStack(serialized.stack), pipeline), pipeline.projectRoot) };
  if (detach && rest.data !== undefined) {
    record.data = structuredClone(rest.data);
  }
  if (cause !== undefined) {
    record.cause = toExceptionRecord(cause, pipeline, detach);
  }
  if (errors !== undefined) {
    record.errors = errors.map((link) => toExceptionRecord(link, pipeline, detach));
  }
  return record;
}

/**
 * The first `maxBreadth` frames, the throw site first, with no marker for the rest: a frame list
 * is read as frames, and a marker entry would be one more frame to a consumer.
 */
function boundFrames(frames: StackFrame[], pipeline: Pipeline): StackFrame[] {
  const maxBreadth = pipeline.limits?.maxBreadth ?? DEFAULT_MAX_BREADTH;
  return frames.length > maxBreadth ? frames.slice(0, maxBreadth) : frames;
}

/**
 * Stage 3: the caller's thrown value, serialized error or message, in the Error Event's shape. A
 * serialized error is not serialized again, only lifted to an {@link ExceptionRecord} like a thrown
 * value's, each link's `data` deep-copied on the way so the event shares no object with the
 * caller, which may hold the error frozen. A message longer than `maxStringLength` is cut and suffixed by the same engine, and with
 * the same `"…[truncated]"` marker, as every string inside the attributes and the exception chain.
 */
function normalize(input: CaptureInput, pipeline: Pipeline): NormalizedPayload {
  switch (input.kind) {
    case "exception":
      return { exception: toExceptionRecord(serializeError(input.error, pipeline.limits), pipeline, false) };
    case "serialized-exception":
      return { exception: toExceptionRecord(input.error, pipeline, true) };
    case "message":
      return { message: toJsonSafe(input.message, { maxStringLength: pipeline.limits?.maxStringLength }) as string };
  }
}

/** The {@link Identity} of the event `input` becomes: its context's now, or the one its Log Record was written with. */
function identityOf(input: CaptureInput): Identity {
  const fields = input.kind === "serialized-exception" ? input.fields : readContextFields(input.context);
  const trace = input.kind === "serialized-exception" ? input.trace : readSpanTrace(input.context.span);
  return trace === undefined ? fields : { ...fields, trace };
}

/** `event` with `identity` in place of whatever context fields and `trace` it holds. */
function withIdentity(event: ErrorEvent, identity: Identity): ErrorEvent {
  const {
    execution_context: _executionContext,
    correlation_id: _correlationId,
    request_id: _requestId,
    upstream_id: _upstreamId,
    upstream_service: _upstreamService,
    security_context: _securityContext,
    trace: _trace,
    ...rest
  } = event;
  return { ...rest, ...identity };
}

/**
 * The attributes an event is enriched with. A serialized exception's are its Log Record's, which
 * already hold the context's properties as they were when the record was built, so the context is not
 * read again and a key a log processor stripped from the record stays out. Any other input has its
 * context's properties beneath its own attributes, its own winning on a shared key, each side cut to
 * the pipeline's `limits` on its own so a context holding many properties cannot push an input
 * attribute past the breadth bound.
 */
function attributesOf(input: CaptureInput, pipeline: Pipeline): Attributes {
  if (input.kind === "serialized-exception") {
    return normalizeAttributes(input.attributes, pipeline.limits);
  }
  return mergeAttributes([contextAttributes(input.context, pipeline.limits), normalizeAttributes(input.attributes ?? {}, pipeline.limits)]);
}

/** `hook`'s result for a copy of `crumb`, or `null` when it throws, returns `null` or returns anything but an object. */
function applyBreadcrumbHook(hook: (crumb: Breadcrumb) => Breadcrumb | null, crumb: Breadcrumb): Breadcrumb | null {
  try {
    const result: unknown = hook(structuredClone(crumb));
    return typeof result === "object" ? (result as Breadcrumb | null) : null;
  } catch {
    return null;
  }
}

/** `crumb` as a new object whose `data` is cut to the pipeline's `limits`; a `data` that is not an object is left out. */
function boundBreadcrumb(crumb: Breadcrumb, pipeline: Pipeline): Breadcrumb {
  const { data, ...rest } = crumb;
  return typeof data === "object" && data !== null ? { ...rest, data: normalizeAttributes(data, pipeline.limits) } : rest;
}

/**
 * The trail `input` was captured in, as an event carries it: each crumb, oldest first, through
 * `beforeBreadcrumb` when one is set, then the newest `maxBreadcrumbs` of what survives, each one's
 * `data` cut to `limits` as the event's attributes are. `undefined` when nothing is left. The trail
 * is only read, never cleared: every Reporter attaches from the same one. A `trail` that is not an
 * Execution Context can be recorded into but not read, and attaches nothing.
 */
function trailOf(input: CaptureInput, pipeline: Pipeline): Breadcrumb[] | undefined {
  const max = pipeline.maxBreadcrumbs ?? DEFAULT_MAX_BREADCRUMBS;
  if (max === 0) {
    return undefined;
  }
  const hook = pipeline.beforeBreadcrumb;
  const source = input.kind === "serialized-exception" ? input.trail : input.context;
  let trail = isExecutionContext(source) ? contextBreadcrumbs(source) : [];
  if (hook !== undefined) {
    trail = trail.map((crumb) => applyBreadcrumbHook(hook, crumb)).filter((crumb): crumb is Breadcrumb => crumb !== null);
  }
  const kept = trail.slice(-max).map((crumb) => boundBreadcrumb(crumb, pipeline));
  return kept.length === 0 ? undefined : kept;
}

/** Stage 2: whether the event is inside the sample, drawing one number for it when a `sampleRate` is set. */
function isSampled(pipeline: Pipeline): boolean {
  return pipeline.sampleRate === undefined || (pipeline.random ?? Math.random)() < pipeline.sampleRate;
}

/**
 * Whether `pattern` matches `text`: a string as a substring, a RegExp tested from index 0, so a `g`
 * or `y` flag never carries a position from one test to the next.
 */
function matchesPattern(pattern: string | RegExp, text: string): boolean {
  if (typeof pattern === "string") {
    return text.includes(pattern);
  }
  pattern.lastIndex = 0;
  return pattern.test(text);
}

/**
 * Stage 4: whether any `ignoreErrors` pattern matches the normalized event. An exception is matched
 * through its top exception, the outermost link of the chain, as `"<type>: <message>"` and as its
 * message alone, so a RegExp anchored to the start of the message matches too; a captured message
 * is matched as its text.
 */
function isIgnored(payload: NormalizedPayload, pipeline: Pipeline): boolean {
  const texts =
    payload.exception === undefined
      ? [payload.message as string]
      : [`${payload.exception.type}: ${payload.exception.message}`, payload.exception.message];
  return pipeline.ignoreErrors?.some((pattern) => texts.some((text) => matchesPattern(pattern, text))) === true;
}

/**
 * Stage 5: stamps what the pipeline knows about the event rather than what the caller handed over.
 * The attributes come from `attributesOf` and the context fields and `trace` from `identity`; a
 * context holding no valid span leaves `trace` out. Every input carries the trail of its own context
 * as `breadcrumbs` (`trailOf`); an empty trail leaves the key out.
 */
function enrich(
  payload: NormalizedPayload,
  input: CaptureInput,
  identity: Identity,
  mechanism: Mechanism,
  id: string,
  pipeline: Pipeline,
): ErrorEvent {
  const event: ErrorEvent = {
    id,
    time: pipeline.clock(),
    level: toLevel(input.level),
    ...payload,
    mechanism,
    attributes: attributesOf(input, pipeline),
    ...identity,
  };
  const trail = trailOf(input, pipeline);
  if (trail !== undefined) {
    event.breadcrumbs = trail;
  }
  return event;
}

/**
 * The Resource an event is gated on and sent with, read from `Scope.resource()` once per event,
 * before any stage runs. A throw while
 * reading it yields a Resource whose keys are all `undefined`, and the event still goes out:
 * an event is worth more than its Resource. The logger drops a record on the same throw instead.
 */
function eventResource(): Resource {
  try {
    return Scope.resource();
  } catch {
    return Object.freeze({
      "service.name": undefined,
      "service.version": undefined,
      "service.dist": undefined,
      "deployment.environment.name": undefined,
      "process.runtime.name": undefined,
      "process.runtime.version": undefined,
      "os.type": undefined,
      "os.version": undefined,
      "browser.name": undefined,
      "browser.version": undefined,
      "device.type": undefined,
    });
  }
}

/**
 * Whether `resource`'s `deployment.environment.name` is one the pipeline sends events for. Every
 * environment is enabled without an allow-list. With one, an unset environment is enabled, and a set
 * one — the empty string included — only when the list holds it. A `Scope.resource()` that throws
 * reaches here as a Resource with every key unset, so its event is enabled: a Resource that cannot
 * be read says nothing about the environment, and an event is worth more than its Resource.
 */
function isEnvironmentEnabled(resource: Resource, pipeline: Pipeline): boolean {
  const environment = resource["deployment.environment.name"];
  return pipeline.enabledEnvironments === undefined || environment === undefined || pipeline.enabledEnvironments.includes(environment);
}

/**
 * Stage 6, between enrichment and the processors: a copy of `event` whose `attributes`, `mechanism.data`,
 * each breadcrumb's `data` and `message`, and every link of its exception chain are redacted by `policy`,
 * the links as the logger redacts a record's error. The event's `message` and every link's `stack` and `frames`, are kept as they are, as are its context fields and `trace`. A throwing policy throws out of here, and the event is dropped like any stage's.
 */
function redactEvent(event: ErrorEvent, policy: RedactionPolicy): ErrorEvent {
  const redacted: ErrorEvent = { ...event, attributes: redactAttributes(event.attributes, policy) };
  if (event.exception !== undefined) {
    redacted.exception = redactError(event.exception, policy);
  }
  if (event.mechanism.data !== undefined) {
    redacted.mechanism = { ...event.mechanism, data: redactAttributes(event.mechanism.data, policy) };
  }
  if (event.breadcrumbs !== undefined) {
    redacted.breadcrumbs = event.breadcrumbs.map((crumb) => redactBreadcrumb(crumb, policy));
  }
  return redacted;
}

/**
 * `crumb` with its `message` redacted as an attribute value under the key `message`, so the policy's
 * value detectors scan it, and its `data` redacted as attributes. `category` and `level` are kept.
 * A replacement that is not a string is read as its text, so `message` stays a string.
 */
function redactBreadcrumb(crumb: Breadcrumb, policy: RedactionPolicy): Breadcrumb {
  const message = String(redactAttributes({ message: crumb.message }, policy).message);
  return crumb.data === undefined ? { ...crumb, message } : { ...crumb, message, data: redactAttributes(crumb.data, policy) };
}

/**
 * `processor`'s result for `event`, carrying `identity` whatever the processor did to it, or `null`
 * when it drops the event or returns anything but an object.
 */
function applyProcessor(processor: ErrorEventProcessor, event: ErrorEvent, identity: Identity): ErrorEvent | null {
  const result: unknown = processor(event);
  return typeof result === "object" && result !== null ? withIdentity(result as ErrorEvent, identity) : null;
}

/**
 * Stage 7: every processor in the order added, each on what the previous one returned. Returns
 * `null`, and runs no processor after it, once one drops the event.
 */
function runProcessors(event: ErrorEvent, identity: Identity, pipeline: Pipeline): ErrorEvent | null {
  let current = event;
  for (const processor of pipeline.processors) {
    const next = applyProcessor(processor, current, identity);
    if (next === null) {
      return null;
    }
    current = next;
  }
  return current;
}

/**
 * Runs one event through ADR-0020's eleven stages in order, returning at the first one that drops
 * it: the environment gate, sampling, normalize, `ignoreErrors`, enrich, redaction, the processors,
 * `beforeSend`, deduplication, the rate limit and the transport. The transport receives `resource` —
 * the Resource the environment gate read, so a `Scope.setResource` made while the event runs through
 * the stages never changes what it is sent with.
 *
 * Deduplication and the rate limit run on the event `beforeSend` returned, and skip an event whose
 * capture `mechanism` says it was not handled: such an event is never a duplicate, takes no token,
 * and never becomes the event the next one is compared with. The rate limit refills from the time
 * enrichment stamped, so the clock is read once per event.
 */
function run(input: CaptureInput, mechanism: Mechanism, id: string, pipeline: Pipeline, state: PipelineState): void {
  // Stage 1: the environment gate.
  const resource = eventResource();
  if (!isEnvironmentEnabled(resource, pipeline)) {
    return;
  }
  // Stage 2: sampling.
  if (!isSampled(pipeline)) {
    return;
  }
  // Stage 3: normalize.
  const payload = normalize(input, pipeline);
  // Stage 4: ignoreErrors.
  if (isIgnored(payload, pipeline)) {
    return;
  }
  // Stage 5: enrich.
  const identity = identityOf(input);
  const enriched = enrich(payload, input, identity, mechanism, id, pipeline);
  // Stage 6: redaction.
  const policy = pipeline.redaction ?? null;
  const redacted = policy === null ? enriched : redactEvent(enriched, policy);
  // Stage 7: processors.
  const processed = runProcessors(redacted, identity, pipeline);
  if (processed === null) {
    return;
  }
  // Stage 8: beforeSend.
  const sent = pipeline.beforeSend === undefined ? processed : applyProcessor(pipeline.beforeSend, processed, identity);
  if (sent === null) {
    return;
  }
  const bypass = mechanism.handled === false;
  // Stage 9: deduplication. An event that passes here is the one the next event is compared with,
  // whether or not the rate limit then drops it.
  if (!bypass && state.deduper?.isDuplicate(sent) === true) {
    return;
  }
  // Stage 10: the rate limit.
  if (!bypass && state.limiter?.take(enriched.time) === false) {
    return;
  }
  // Stage 11: the transport.
  pipeline.transport?.send(sent, resource);
}

/**
 * Creates the function every capture goes through — `captureException`, `captureMessage`, and any
 * handler that hands the reporter an error with its own {@link Mechanism}. It reads the Resource
 * once and drops the event before any stage when its environment is not enabled; otherwise it runs
 * sampling, normalize, `ignoreErrors`, enrich, redaction, the processors, `beforeSend`,
 * deduplication, the rate limit and the transport, in that order. The deduper's last event and the
 * rate limit's bucket belong to the returned function alone, so two capture functions never share
 * them. A stage or a `transport.send` that throws drops the event silently, as does an event outside
 * the sample, one an `ignoreErrors` pattern matches, one a processor or `beforeSend` returns `null`
 * for, a duplicate, one that finds the bucket empty, or one captured without an Execution Context: the id is returned either way, since a
 * transport is fire-and-forget and the caller learns nothing of delivery (ADR-0010, ADR-0020).
 */
export function createCapture(pipeline: Pipeline): Capture {
  const state: PipelineState = {
    deduper: pipeline.dedupe === false ? undefined : createDeduper(),
    limiter: pipeline.rateLimit === false ? undefined : createRateLimiter(pipeline.rateLimit ?? DEFAULT_RATE_LIMIT),
  };
  return (input, mechanism) => {
    const id = createEventId();
    try {
      run(input, mechanism, id, pipeline, state);
    } catch {
      // The event is dropped; a capture never throws.
    }
    return id;
  };
}
