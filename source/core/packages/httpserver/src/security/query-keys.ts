import type { DeclaredOperation } from "../document";
import { dereference, member, own } from "../document/json";

/** The query parameters that carry the key of an `apiKey` security scheme in effect, by operation. */
export type QueryKeys = ReadonlyMap<DeclaredOperation, ReadonlySet<string>>;

/** Reads the query keys of the operations of `documents`, which have no problem. */
export function readQueryKeys(documents: readonly unknown[], operations: readonly DeclaredOperation[]): QueryKeys {
  return new Map(
    operations.map((operation) => {
      const root = documents[operation.document];
      const schemes = member({ value: own(root, "components"), pointer: "/components" }, "securitySchemes");
      const names = operation.security
        .flatMap(Object.keys)
        .map((scheme) => dereference(root, member(schemes, scheme))?.value)
        .filter((scheme) => own(scheme, "type") === "apiKey" && own(scheme, "in") === "query")
        .map((scheme) => own(scheme, "name") as string);
      return [operation, new Set(names)];
    }),
  );
}
