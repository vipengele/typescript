import { type Breadcrumb, type BreadcrumbInput, recordBreadcrumb } from "../execution-context/breadcrumbs";
import { BREADCRUMBS, type Scope } from "./root";

export type { Breadcrumb, BreadcrumbInput } from "../execution-context/breadcrumbs";

type BreadcrumbNode = { readonly [BREADCRUMBS]?: unknown };

/** The buffer `scope` holds, or `undefined` when it holds none — a node another copy built without the slot. */
function bufferOf(scope: Scope): Breadcrumb[] | undefined {
  const buffer = (scope as BreadcrumbNode)[BREADCRUMBS];
  return Array.isArray(buffer) ? (buffer as Breadcrumb[]) : undefined;
}

/**
 * Records `input` into the breadcrumb buffer `scope` holds, evicting the oldest entry once the
 * buffer holds 100. It never throws: an input without a string `message`, an input whose fields
 * throw when read and a scope holding no buffer all leave the buffer as it was.
 *
 * Framework-internal, not for application use; an application calls `Scope.addBreadcrumb`.
 */
export function addBreadcrumb(scope: Scope, input: BreadcrumbInput): void {
  try {
    const buffer = bufferOf(scope);
    if (buffer !== undefined) {
      recordBreadcrumb(buffer, input);
    }
  } catch {
    // A slot that throws on read drops the entry.
  }
}

/**
 * The breadcrumbs `scope`'s buffer holds, oldest first, as a new array the caller may change
 * without touching the buffer. A scope holding no buffer, or one whose slot fails to read, reads as
 * an empty trail.
 *
 * Framework-internal, not for application use.
 */
export function breadcrumbs(scope: Scope): Breadcrumb[] {
  try {
    return bufferOf(scope)?.slice() ?? [];
  } catch {
    return [];
  }
}
