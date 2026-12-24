import type { ContextFields } from "../context-fields";
import { type KeyValue, toKeyValues } from "./any-value";

/**
 * The attributes a record's {@link ContextFields} are exported as, under their own names, the two
 * groups as a `kvlistValue` each. OTLP has no record field for them. A field the record lacks
 * writes no attribute.
 */
export function contextFieldAttributes(fields: Partial<ContextFields>): KeyValue[] {
  const { execution_context, correlation_id, request_id, upstream_id, upstream_service, security_context } = fields;
  return toKeyValues({ execution_context, correlation_id, request_id, upstream_id, upstream_service, security_context });
}
