import type { ParameterPlan } from "../parameters";
import { child, dereference, follow, isObject, type JsonObject, type Located, member, named, own, withoutExtensions } from "./json";
import { type PathTemplate, parsePathTemplate } from "./path-template";
import { isParameterLocation, METHODS, type ParameterLocation, type Report } from "./walk";

/** The scopes needed by the name of their security scheme, as the document writes them. */
export type SecurityRequirement = { readonly [scheme: string]: readonly string[] };

/** One method of one path, as its document declares it. A schema is left as written, its `$ref` included. */
export type DeclaredOperation = {
  /** The index of the document. */
  readonly document: number;
  /** The JSON Pointer of the Operation Object, which a `$ref` of the path can put outside of `/paths`. */
  readonly pointer: string;
  /** The operationId, when there is one. */
  readonly id: string | undefined;
  /** The method, in upper case. */
  readonly method: string;
  readonly template: PathTemplate;
  /** The alternatives in effect. Only an empty list opens the operation: an empty requirement in it still asks for credentials. */
  readonly security: readonly SecurityRequirement[];
  /** The parameters of the path item, each replaced by the operation's of its name and place, then the operation's others. */
  readonly parameters: readonly DeclaredParameter[];
  /** How each of the parameters is converted. One that is not converted is missing, and a problem of the document. */
  readonly plans: readonly ParameterPlan[];
  readonly requestBody: DeclaredRequestBody | undefined;
  readonly responses: readonly DeclaredResponse[];
  /** The examples of the response bodies, ordered by status, media type and name. */
  readonly examples: readonly DeclaredExample[];
};

/** An operation before its parameters are planned, which takes the compiled schemas. */
export type ReadOperation = Omit<DeclaredOperation, "plans">;

export type DeclaredParameter = {
  readonly name: string;
  readonly in: ParameterLocation;
  readonly required: boolean;
  readonly style: string | undefined;
  readonly explode: boolean | undefined;
  /** Absent when the parameter is described by `content`. */
  readonly schema: Located | undefined;
  readonly pointer: string;
};

export type DeclaredRequestBody = {
  readonly required: boolean;
  readonly content: readonly DeclaredMediaType[];
  readonly pointer: string;
};

export type DeclaredResponse = {
  /** A status, a range such as `2XX`, or `default`. */
  readonly status: string;
  readonly content: readonly DeclaredMediaType[];
  readonly pointer: string;
};

export type DeclaredMediaType = {
  /** The key of the content, as the document writes it. */
  readonly mediaType: string;
  readonly schema: Located | undefined;
  readonly pointer: string;
};

export type DeclaredExample = {
  /** The key of the response: a status, a range such as `2XX`, or `default`. */
  readonly status: string;
  /** The key of the content, as the document writes it. */
  readonly mediaType: string;
  /** The name within `examples`, or `undefined` for `example`. */
  readonly name: string | undefined;
  readonly value: unknown;
};

// OpenAPI has header parameters of these names ignored.
const ignoredHeaders = new Set(["accept", "content-type", "authorization"]);

/**
 * Returns the operations of a document and reports the rules that take more than one object to judge.
 * It passes over what {@link walk} reports, so its result is complete only for a document without a problem.
 */
export function readOperations(root: JsonObject, document: number, report: Report): ReadOperation[] {
  const operations: ReadOperation[] = [];
  const pointersById = new Map<string, string>();
  for (const [path, item] of withoutExtensions(own(root, "paths"))) {
    const template = parsePathTemplate(path);
    if (typeof template === "string") {
      continue;
    }
    // The members of a Path Item come before those its $ref leads to, but for an empty list.
    const items = follow(root, { value: item, pointer: child("/paths", path) }).chain;
    const shared = items.map((layer) => member(layer, "parameters")).filter((list) => elements(list).length > 0);
    for (const method of METHODS) {
      const operation = items.map((layer) => member(layer, method)).find(({ value }) => isObject(value));
      if (operation === undefined) {
        continue;
      }
      const { pointer } = operation;
      const id = own(operation.value, "operationId");
      if (typeof id === "string") {
        const first = pointersById.get(id) ?? pointer;
        if (first !== pointer) {
          report("invalid_document", child(pointer, "operationId"), `operationId ${JSON.stringify(id)} is that of ${first} too`);
        }
        pointersById.set(id, first);
      }
      const parameters = readParameters(root, [...shared.slice(0, 1), member(operation, "parameters")], report);
      checkPathParameters(template, parameters, `${method.toUpperCase()} ${path}`, pointer, report);
      operations.push({
        document,
        pointer,
        id: typeof id === "string" ? id : undefined,
        method: method.toUpperCase(),
        template,
        security: (own(operation.value, "security") ?? own(root, "security") ?? []) as readonly SecurityRequirement[],
        parameters,
        requestBody: readRequestBody(root, member(operation, "requestBody")),
        responses: withoutExtensions(own(operation.value, "responses")).flatMap(([status]) =>
          readResponse(root, status, member(member(operation, "responses"), status)),
        ),
        examples: readExamples(root, own(operation.value, "responses")),
      });
    }
  }
  return operations;
}

/** The elements of a located array, and none for any other value. */
function elements({ value, pointer }: Located): Located[] {
  return Array.isArray(value) ? value.map((element, index) => ({ value: element, pointer: child(pointer, index) })) : [];
}

function readParameters(root: JsonObject, lists: readonly Located[], report: Report): DeclaredParameter[] {
  const effective = new Map<string, DeclaredParameter>();
  for (const parameters of lists) {
    const listed = new Set<string>();
    for (const entry of elements(parameters)) {
      const parameter = dereference(root, entry);
      const name = own(parameter?.value, "name");
      const place = own(parameter?.value, "in");
      if (parameter === undefined || typeof name !== "string" || !isParameterLocation(place)) {
        continue;
      }
      const comparable = place === "header" ? name.toLowerCase() : name;
      const key = `${place} ${comparable}`;
      if (listed.has(key)) {
        report("invalid_document", entry.pointer, `the ${place} parameter ${JSON.stringify(name)} is listed twice`);
      }
      listed.add(key);
      if (place === "header" && ignoredHeaders.has(comparable)) {
        continue;
      }
      effective.set(key, {
        name,
        in: place,
        required: own(parameter.value, "required") === true,
        style: own(parameter.value, "style") as string | undefined,
        explode: own(parameter.value, "explode") as boolean | undefined,
        schema: present(member(parameter, "schema")),
        pointer: parameter.pointer,
      });
    }
  }
  return [...effective.values()];
}

function checkPathParameters(
  { names }: PathTemplate,
  parameters: readonly DeclaredParameter[],
  operation: string,
  pointer: string,
  report: Report,
): void {
  const declared = parameters.filter((parameter) => parameter.in === "path");
  for (const name of names) {
    if (!declared.some((parameter) => parameter.name === name)) {
      report("invalid_document", pointer, `${operation} does not declare its path parameter ${JSON.stringify(name)}`);
    }
  }
  for (const { name, pointer: at } of declared) {
    if (!names.includes(name)) {
      report("invalid_document", at, `the path of ${operation} has no parameter ${JSON.stringify(name)}`);
    }
  }
}

function present(value: Located): Located | undefined {
  return value.value === undefined ? undefined : value;
}

function readRequestBody(root: JsonObject, declared: Located): DeclaredRequestBody | undefined {
  const body = dereference(root, declared);
  return body && { required: own(body.value, "required") === true, content: readContent(body), pointer: body.pointer };
}

function readResponse(root: JsonObject, status: string, declared: Located): DeclaredResponse[] {
  const response = dereference(root, declared);
  return response === undefined ? [] : [{ status, content: readContent(response), pointer: response.pointer }];
}

function readContent(owner: Located): DeclaredMediaType[] {
  const content = member(owner, "content");
  return named(content.value).map(([mediaType]) => {
    const media = member(content, mediaType);
    return { mediaType, schema: present(member(media, "schema")), pointer: media.pointer };
  });
}

function readExamples(root: JsonObject, responses: unknown): DeclaredExample[] {
  const resolved = (object: unknown) => dereference(root, { value: object, pointer: "" })?.value;
  return withoutExtensions(responses)
    .sort(byName)
    .flatMap(([status, response]) =>
      named(own(resolved(response), "content"))
        .sort(byName)
        .flatMap(([mediaType, media]) => {
          const several = named(own(media, "examples"))
            .sort(byName)
            .map(([name, example]) => ({ name, value: own(resolved(example), "value") }));
          return [{ name: undefined, value: own(media, "example") }, ...several]
            .filter(({ value }) => value !== undefined)
            .map(({ name, value }) => ({ status, mediaType, name, value }));
        }),
    );
}

// The order of code units, which is the same in every locale.
function byName([a]: [name: string, member: unknown], [b]: [name: string, member: unknown]): number {
  return a < b ? -1 : 1;
}
