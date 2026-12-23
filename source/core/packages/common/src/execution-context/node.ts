import type { Attributes } from "../attributes/attribute-value";
import { type NormalizeAttributesOptions, normalizeAttributes } from "../attributes/normalize-attributes";
import { detectRuntime } from "../runtime/identity";
import { type Breadcrumb, type BreadcrumbInput, recordBreadcrumb } from "./breadcrumbs";
import { InvalidEntryPointError, RootContextStartedError, SecurityContextError } from "./errors";
import { newId } from "./id";
import { type ContextKey, upstreamIdKey, upstreamServiceKey } from "./key";
import { assertValidPrincipal, type Principal, type SecurityContext } from "./security";
import { isValidCorrelationId, isValidServiceName } from "./validation";

/** The part of an OpenTelemetry `Span` a context reads. Any OpenTelemetry span satisfies it. */
export interface SpanLike {
  spanContext(): { readonly traceId: string; readonly spanId: string; readonly traceFlags: number };
}

/** What a derived context may be given of its own. */
export interface DeriveOptions {
  /**
   * The service name the context and its descendants read. One `isValidServiceName` refuses is
   * ignored, leaving the inherited name. It does not change the Resource.
   */
  readonly serviceName?: string | undefined;
}

/** What a calling service sent of its own context, as received. Each value is used only when valid. */
export interface Upstream {
  readonly correlationId?: string | undefined;
  /** The Execution ID of the context that sent the call. */
  readonly upstreamId?: string | undefined;
  /** The service name of the context that sent the call. */
  readonly upstreamService?: string | undefined;
}

/** One execution — a request, a job, a start-up — passed explicitly to whatever logs, reports or calls out. */
export interface ExecutionContext {
  /** The Execution ID: 32 lowercase hexadecimal characters. */
  readonly id: string;
  /** The ID of the operation this execution takes part in; `undefined` until a Unit of Work starts one. */
  readonly correlationId: string | undefined;
  /** The Execution IDs from the root to this context, itself last. Frozen. */
  readonly chain: readonly string[];
  /** What this execution is, as named by the code that started it. */
  readonly entryPoint: string;
  /** This context's own service name or its nearest ancestor's; `undefined` when none named one. */
  readonly serviceName: string | undefined;
  /**
   * The Security Context established on this context or its nearest ancestor holding one, read at
   * call time.
   */
  readonly security: SecurityContext | undefined;
  /** The span this context holds. */
  readonly span: SpanLike | undefined;
  /**
   * A context continuing this one's Unit of Work: the same correlation ID, the same breadcrumb trail
   * and the span this one holds.
   *
   * @throws {InvalidEntryPointError} when `entryPoint` is empty.
   */
  child(entryPoint: string, options?: DeriveOptions): ExecutionContext;
  /**
   * A context beginning a new Unit of Work beneath this one: a new correlation ID, no span, and
   * outside a browser page or web worker a breadcrumb trail of its own.
   *
   * @throws {InvalidEntryPointError} when `entryPoint` is empty.
   */
  newUnitOfWork(entryPoint: string, options?: DeriveOptions): ExecutionContext;
  /**
   * A context beginning a new Unit of Work beneath this one that continues the operation of the
   * service that called. A valid `correlationId` is adopted, otherwise a new one is started; a valid
   * `upstreamId` joins the chain ahead of the new context and is held under `upstreamIdKey`; a valid
   * `upstreamService` is held under `upstreamServiceKey`. An invalid value is ignored, never thrown for.
   *
   * @throws {InvalidEntryPointError} when `entryPoint` is empty.
   */
  continueFrom(upstream: Upstream, entryPoint: string, options?: DeriveOptions): ExecutionContext;
  /**
   * Sets `key` on this context; its descendants see the value, its ancestors do not. The value is
   * stored as given.
   *
   * @throws {RootContextStartedError} on the root once `ExecutionContext.start` has run.
   */
  set<T>(key: ContextKey<T>, value: T): void;
  /** The value of `key` on this context or its nearest ancestor holding it, read at call time. */
  get<T>(key: ContextKey<T>): T | undefined;
  /**
   * Establishes the Security Context this execution runs under. It belongs where the principal's
   * identity has just been verified.
   *
   * @throws {SecurityContextError} on the root, on a context that already has its own, on one
   * inheriting a `user` principal, and for a `user` principal above a context that has established a
   * Security Context.
   * @throws {InvalidPrincipalError} when `principal` names no valid user or system.
   */
  authenticate(principal: Principal): void;
  /**
   * The same execution holding `span`. The two share everything else: a `set`, `authenticate` or
   * `addBreadcrumb` on either is seen by both.
   */
  withSpan(span: SpanLike): ExecutionContext;
  /**
   * Records a breadcrumb into the trail of this context's Unit of Work, which keeps the newest 100.
   * It never throws: an input without a string `message` is dropped.
   */
  addBreadcrumb(input: BreadcrumbInput): void;
}

/** What one execution is, shared by every view of it. */
interface ExecutionState {
  readonly parent: ExecutionState | undefined;
  readonly id: string;
  readonly correlationId: string | undefined;
  readonly chain: readonly string[];
  readonly entryPoint: string;
  readonly serviceName: string | undefined;
  /**
   * Own properties by key name, in a prototype-less bag, so a name like `__proto__` is stored as a
   * property and `Object.hasOwn` is the whole existence check. The root's is frozen once started.
   */
  readonly properties: Record<string, unknown>;
  /** Shared by reference between every context of one Unit of Work. */
  readonly trail: Breadcrumb[];
  /** The Security Context established here, never an inherited one. */
  security: SecurityContext | undefined;
  /** Whether a context beneath this one has established a Security Context. */
  descendantAuthenticated: boolean;
}

// A node's state lives under `Symbol.for` keys rather than `#private` fields: every copy of the
// package in the realm shares the root, so one copy's code reads contexts another copy created,
// which a `#private` field would reject with a TypeError. Neither key is part of `ExecutionContext`.
const STATE: unique symbol = Symbol.for("vipengele:execution-context:state");
const SPAN: unique symbol = Symbol.for("vipengele:execution-context:span");

function stateOf(context: ExecutionContext): ExecutionState {
  return (context as ContextNode)[STATE];
}

function securityOf(state: ExecutionState): SecurityContext | undefined {
  for (let node: ExecutionState | undefined = state; node !== undefined; node = node.parent) {
    if (node.security !== undefined) {
      return node.security;
    }
  }
  return undefined;
}

function emptyProperties(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

/**
 * The trail a new Unit of Work beneath `parent` records into. A browser page or web worker is a
 * single Unit of Work, so there every context shares the one trail the root began.
 */
function trailOfNewUnit(parent: ExecutionState): Breadcrumb[] {
  const runtime = detectRuntime();
  return runtime === "browser" || runtime === "worker" ? parent.trail : [];
}

interface Derivation {
  readonly correlationId: string | undefined;
  readonly trail: Breadcrumb[];
  /** The Execution ID, in another service, that stands between the parent and the new context. */
  readonly upstreamId?: string | undefined;
}

function derive(parent: ExecutionState, entryPoint: string, options: DeriveOptions | undefined, derivation: Derivation): ExecutionState {
  if (typeof entryPoint !== "string" || entryPoint === "") {
    throw new InvalidEntryPointError("An execution context needs a non-empty entry point.");
  }
  const id = newId();
  const { correlationId, trail, upstreamId } = derivation;
  const serviceName = options?.serviceName;
  return {
    parent,
    id,
    correlationId,
    chain: Object.freeze([...parent.chain, ...(upstreamId === undefined ? [] : [upstreamId]), id]),
    entryPoint,
    serviceName: isValidServiceName(serviceName) ? serviceName : parent.serviceName,
    properties: emptyProperties(),
    trail,
    security: undefined,
    descendantAuthenticated: false,
  };
}

/** A view of one execution: its shared state, and the span this view holds. */
class ContextNode implements ExecutionContext {
  readonly [STATE]: ExecutionState;
  readonly [SPAN]: SpanLike | undefined;

  constructor(state: ExecutionState, span?: SpanLike) {
    this[STATE] = state;
    this[SPAN] = span;
  }

  get id(): string {
    return this[STATE].id;
  }

  get correlationId(): string | undefined {
    return this[STATE].correlationId;
  }

  get chain(): readonly string[] {
    return this[STATE].chain;
  }

  get entryPoint(): string {
    return this[STATE].entryPoint;
  }

  get serviceName(): string | undefined {
    return this[STATE].serviceName;
  }

  get security(): SecurityContext | undefined {
    return securityOf(this[STATE]);
  }

  get span(): SpanLike | undefined {
    return this[SPAN];
  }

  child(entryPoint: string, options?: DeriveOptions): ExecutionContext {
    const { correlationId, trail } = this[STATE];
    return new ContextNode(derive(this[STATE], entryPoint, options, { correlationId, trail }), this[SPAN]);
  }

  newUnitOfWork(entryPoint: string, options?: DeriveOptions): ExecutionContext {
    return this.continueFrom({}, entryPoint, options);
  }

  continueFrom(upstream: Upstream, entryPoint: string, options?: DeriveOptions): ExecutionContext {
    const { correlationId, upstreamId, upstreamService } = upstream;
    const adoptedUpstreamId = isValidCorrelationId(upstreamId) ? upstreamId : undefined;
    const context = new ContextNode(
      derive(this[STATE], entryPoint, options, {
        correlationId: isValidCorrelationId(correlationId) ? correlationId : newId(),
        trail: trailOfNewUnit(this[STATE]),
        upstreamId: adoptedUpstreamId,
      }),
    );
    if (adoptedUpstreamId !== undefined) {
      context.set(upstreamIdKey, adoptedUpstreamId);
    }
    if (isValidServiceName(upstreamService)) {
      context.set(upstreamServiceKey, upstreamService);
    }
    return context;
  }

  set<T>(key: ContextKey<T>, value: T): void {
    const { properties } = this[STATE];
    if (Object.isFrozen(properties)) {
      throw new RootContextStartedError(`Cannot set "${key.name}": the root context's properties are fixed once it has started.`);
    }
    properties[key.name] = value;
  }

  get<T>(key: ContextKey<T>): T | undefined {
    for (let node: ExecutionState | undefined = this[STATE]; node !== undefined; node = node.parent) {
      if (Object.hasOwn(node.properties, key.name)) {
        return node.properties[key.name] as T;
      }
    }
    return undefined;
  }

  authenticate(principal: Principal): void {
    const state = this[STATE];
    if (state.parent === undefined) {
      throw new SecurityContextError("The root context takes no Security Context: every execution of the process would inherit it.");
    }
    if (state.security !== undefined) {
      throw new SecurityContextError("This execution context already has a Security Context of its own.");
    }
    if (securityOf(state)?.principal_kind === "user") {
      throw new SecurityContextError("This execution context runs as a user, and a user never changes who it runs as.");
    }
    assertValidPrincipal(principal);
    if (principal.kind === "user" && state.descendantAuthenticated) {
      throw new SecurityContextError("A context beneath this one has its own Security Context, and a user never changes who it runs as.");
    }
    state.security = Object.freeze({
      id: newId(),
      principal_kind: principal.kind,
      principal_id: principal.id,
      executionContextId: state.id,
    });
    for (let node: ExecutionState | undefined = state.parent; node !== undefined; node = node.parent) {
      node.descendantAuthenticated = true;
    }
  }

  withSpan(span: SpanLike): ExecutionContext {
    return new ContextNode(this[STATE], span);
  }

  addBreadcrumb(input: BreadcrumbInput): void {
    recordBreadcrumb(this[STATE].trail, input);
  }
}

/** The one kind of context without a parent. */
export function createRootContext(): ExecutionContext {
  const id = newId();
  return new ContextNode({
    parent: undefined,
    id,
    correlationId: undefined,
    chain: Object.freeze([id]),
    entryPoint: "root",
    serviceName: undefined,
    properties: emptyProperties(),
    trail: [],
    security: undefined,
    descendantAuthenticated: false,
  });
}

/**
 * Freezes the properties of `root`. The frozen bag is itself the mark that the root has started, so
 * every copy of the package reads it.
 */
export function freezeProperties(root: ExecutionContext): void {
  Object.freeze(stateOf(root).properties);
}

/** Whether {@link freezeProperties} has run on `root`. */
export function hasFrozenProperties(root: ExecutionContext): boolean {
  return Object.isFrozen(stateOf(root).properties);
}

/**
 * Whether `value` is an Execution Context, whichever copy of the package created it. Cloudflare's
 * `ExecutionContext`, the `waitUntil` handle, is not one.
 */
export function isExecutionContext(value: unknown): value is ExecutionContext {
  return typeof value === "object" && value !== null && typeof (value as Partial<ContextNode>)[STATE] === "object";
}

/**
 * The properties `context` and its ancestors hold, the root's among them, merged into one record
 * with the nearest holder of a key winning, and normalized within `options`. A key set to
 * `undefined` hides an ancestor's value, exactly as `get` does, and is absent from the record.
 *
 * Framework-internal, not for application use.
 */
export function contextProperties(context: ExecutionContext, options?: NormalizeAttributesOptions): Attributes {
  const merged = emptyProperties();
  for (let node: ExecutionState | undefined = stateOf(context); node !== undefined; node = node.parent) {
    for (const [name, value] of Object.entries(node.properties)) {
      if (!Object.hasOwn(merged, name)) {
        merged[name] = value;
      }
    }
  }
  return normalizeAttributes(merged, options);
}

/**
 * The trail `context` records into, oldest first, as a new array the caller may change without
 * touching the trail.
 *
 * Framework-internal, not for application use.
 */
export function contextBreadcrumbs(context: ExecutionContext): Breadcrumb[] {
  return stateOf(context).trail.slice();
}
