import type { Attributes, NormalizeAttributesOptions } from "@vipengele/ts-core-common";
import {
  contextProperties,
  type ExecutionContext,
  requestIdKey,
  type SecurityContext,
  upstreamIdKey,
  upstreamServiceKey,
} from "@vipengele/ts-core-common/execution-context";

/**
 * What a record says of the Execution Context it was written under: which execution, which
 * operation, which caller and which principal. They sit beside a record's attributes, never among
 * them, and are never redacted (ADR-0043).
 */
export interface ContextFields {
  readonly execution_context: {
    /** The Execution ID. */
    readonly id: string;
    /** The Execution IDs from the root to this context, itself last, joined by `,`. */
    readonly chain: string;
    readonly entry_point: string;
  };
  /** Absent outside a Unit of Work. */
  readonly correlation_id?: string;
  /** The ID of the inbound HTTP request at this server, when the context holds one. */
  readonly request_id?: string;
  /** The Execution ID of the context that sent the call being served, when there is one. */
  readonly upstream_id?: string;
  /** The service name of the context that sent the call being served, when there is one. */
  readonly upstream_service?: string;
  /** The Security Context in force, absent when none is. */
  readonly security_context?: Pick<SecurityContext, "id" | "principal_kind" | "principal_id">;
}

/** The {@link ContextFields} of `context` as they are now, as a frozen copy sharing no object with it. */
export function readContextFields(context: ExecutionContext): ContextFields {
  const { id, chain, entryPoint, correlationId, security } = context;
  const requestId = context.get(requestIdKey);
  const upstreamId = context.get(upstreamIdKey);
  const upstreamService = context.get(upstreamServiceKey);
  return Object.freeze({
    execution_context: Object.freeze({ id, chain: chain.join(","), entry_point: entryPoint }),
    ...(correlationId === undefined ? {} : { correlation_id: correlationId }),
    ...(requestId === undefined ? {} : { request_id: requestId }),
    ...(upstreamId === undefined ? {} : { upstream_id: upstreamId }),
    ...(upstreamService === undefined ? {} : { upstream_service: upstreamService }),
    ...(security === undefined
      ? {}
      : {
          security_context: Object.freeze({
            id: security.id,
            principal_kind: security.principal_kind,
            principal_id: security.principal_id,
          }),
        }),
  });
}

/**
 * The properties `context` and its ancestors hold, normalized within `limits`, without the three
 * the framework sets itself, which {@link readContextFields} reads.
 */
export function contextAttributes(context: ExecutionContext, limits?: NormalizeAttributesOptions): Attributes {
  const {
    [requestIdKey.name]: _requestId,
    [upstreamIdKey.name]: _upstreamId,
    [upstreamServiceKey.name]: _upstreamService,
    ...attributes
  } = contextProperties(context, limits);
  return attributes;
}
