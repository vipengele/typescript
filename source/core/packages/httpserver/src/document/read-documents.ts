import { compileSchemas, type SchemaObject } from "@vipengele/ts-core-jsonschema";
import type { StartupProblem } from "../errors";
import { createPlanner } from "../parameters";
import { checkBounds } from "./check-bounds";
import { isObject, type JsonObject, own } from "./json";
import { type DeclaredOperation, readOperations } from "./operations";
import { type Report, walk } from "./walk";

/** What the documents of a server declare, and everything that keeps them from being served. */
export type ReadDocuments = {
  /**
   * The operations of every document that can be read, in the order of the documents, without a later
   * document's duplicates. They may be served only when no problem is found, here or by a later check.
   */
  readonly operations: readonly DeclaredOperation[];
  /**
   * The {@link operationKey} of every declared operation, duplicates included. It is `undefined` when a
   * document could not be read, since what that one declares is unknown.
   */
  readonly declared: ReadonlySet<string> | undefined;
  /**
   * The compiled schemas of each document by the object it writes them as, and none of one that cannot be
   * read. A boolean schema is its own compiled form. They may be judged by only when no problem is found.
   */
  readonly schemas: readonly CompiledSchemas[];
  readonly problems: readonly StartupProblem[];
};

export type CompiledSchemas = ReadonlyMap<JsonObject, SchemaObject>;

/** Tells operations apart by method, in upper case, and by path as the document writes it. */
export function operationKey(method: string, path: string): string {
  return `${method} ${path}`;
}

/** How the documents are read. */
export type ReadOptions = {
  /** Whether a string or an array among what a caller sends is a problem when its schema does not bound it. */
  readonly requireBounds?: boolean;
};

/** Reads parsed OpenAPI 3.1 documents, which may hold anything, and lists every problem of all of them. */
export function readDocuments(documents: readonly unknown[], { requireBounds = false }: ReadOptions = {}): ReadDocuments {
  const problems: StartupProblem[] = [];
  const declared = new Set<string>();
  const operations = new Map<string, DeclaredOperation>();
  const schemas: CompiledSchemas[] = [];
  let complete = true;
  for (const [index, document] of documents.entries()) {
    const read = readDocument(document, index, requireBounds, problems);
    complete &&= read !== undefined;
    schemas.push(read?.schemas ?? new Map());
    for (const operation of read?.operations ?? []) {
      const { method, template, pointer } = operation;
      declared.add(operationKey(method, template.path));
      const key = operationKey(method, template.shape);
      const first = operations.get(key);
      if (first === undefined) {
        operations.set(key, operation);
      } else {
        const message = `${method} ${template.path} is declared by document ${first.document} as ${first.template.path}`;
        problems.push({ kind: "duplicate_operation", document: index, pointer, message });
      }
    }
  }
  return { operations: [...operations.values()], declared: complete ? declared : undefined, schemas, problems };
}

type ReadDocument = { readonly operations: readonly DeclaredOperation[]; readonly schemas: CompiledSchemas };

/** Returns `undefined` for a document that cannot be read: one that is invalid or that a `$ref` leaves. */
function readDocument(document: unknown, index: number, requireBounds: boolean, problems: StartupProblem[]): ReadDocument | undefined {
  const reported = new Set<string>();
  let readable = true;
  let compiles = true;
  // Paths that share an object lead to it more than once.
  const report: Report = (kind, pointer, message) => {
    const key = JSON.stringify([kind, pointer, message]);
    if (!reported.has(key)) {
      reported.add(key);
      problems.push({ kind, document: index, pointer, message });
    }
    readable &&= kind !== "invalid_document" && kind !== "external_ref";
    compiles &&= kind !== "invalid_schema";
  };

  if (!isObject(document)) {
    report("invalid_document", "", "a document must be a parsed object");
    return undefined;
  }
  const version = own(document, "openapi");
  if (typeof version !== "string" || !/^3\.1\.\d+(?:-.+)?$/.test(version)) {
    // The rules of another version are not those checked below.
    report("invalid_document", "/openapi", "the version must be 3.1, written such as 3.1.0");
    return undefined;
  }
  const found = walk(document, report);
  const operations = readOperations(document, index, report);
  if (!readable) {
    return undefined;
  }
  const schemas = compileSchemas(found, report);
  if (requireBounds) {
    checkBounds(operations, found, report);
  }
  const planned = createPlanner(compiles ? schemas : undefined, report);
  return { operations: operations.map((operation) => ({ ...operation, plans: planned(operation.parameters) })), schemas };
}
