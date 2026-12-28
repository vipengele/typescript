import type { StartupProblemKind } from "../errors";
import { HEALTH_PATHS } from "../health/health";
import { child, follow, isObject, type JsonObject, type Located, named, own, resolveReference, withoutExtensions } from "./json";
import { parsePathTemplate } from "./path-template";
import { type Resource, SchemaResources } from "./schema-resources";

/** Records one problem of the document being read. */
export type Report = (kind: StartupProblemKind, pointer: string, message: string) => void;

/** The keys of a Path Item that hold operations. */
export const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

const LOCATIONS = ["path", "query", "header", "cookie"] as const;

/** Where a parameter is sent. */
export type ParameterLocation = (typeof LOCATIONS)[number];

export function isParameterLocation(value: unknown): value is ParameterLocation {
  return (LOCATIONS as readonly unknown[]).includes(value);
}

/** The media type of a content key, without parameters and in lower case. */
export function mediaTypeOf(key: string): string {
  return key.replace(/;.*$/s, "").trim().toLowerCase();
}

type Kind =
  | "document"
  | "components"
  | "paths"
  | "pathItem"
  | "operation"
  | "parameter"
  | "requestBody"
  | "responses"
  | "response"
  | "mediaType"
  | "schema"
  | "example"
  | "securityScheme"
  | "header"
  | "encoding"
  | "link"
  | "callback";

type Member = {
  /** Whether the member is one object of `kind`, a list of them or a map of them by name. */
  readonly form: "one" | "list" | "map";
  readonly kind: Kind;
  /** Set on a part the server never reads. Only a `$ref` that leaves the document and a `$dynamicRef` are problems there. */
  readonly unread?: true;
};

/** Reports an `invalid_document`. */
type Invalid = (pointer: string, message: string) => void;

/** Reports what breaks the rules of OpenAPI in the object at `pointer`. */
type Check = (value: JsonObject, pointer: string, invalid: Invalid, context: Context) => void;

type Context = { readonly root: JsonObject; readonly report: Report };

type Shape = {
  /** The members that lead to further objects. Every other member is a plain value, in which nothing is a keyword. */
  readonly members?: { readonly [name: string]: Member };
  /** The kind of every member, in an object whose keys are names. */
  readonly entries?: Kind;
  /** Whether a `$ref` replaces the members beside it or adds to them. Without it the object takes no `$ref`, but for a schema. */
  readonly reference?: "replaces" | "adds";
  /** The other members OpenAPI allows, beside extensions. A misspelt `security` would otherwise open an operation. */
  readonly plain?: readonly string[];
  readonly check?: Check;
};

const one = (kind: Kind): Member => ({ form: "one", kind });
const list = (kind: Kind): Member => ({ form: "list", kind });
const map = (kind: Kind): Member => ({ form: "map", kind });
const unread = (member: Member): Member => ({ ...member, unread: true });

const shapes: { readonly [kind in Kind]: Shape } = {
  document: {
    members: { paths: one("paths"), components: one("components"), webhooks: unread(map("pathItem")) },
    plain: ["openapi", "info", "jsonSchemaDialect", "servers", "security", "tags", "externalDocs"],
    check: checkDocument,
  },
  components: {
    members: {
      schemas: map("schema"),
      responses: map("response"),
      parameters: map("parameter"),
      examples: map("example"),
      requestBodies: map("requestBody"),
      securitySchemes: map("securityScheme"),
      pathItems: map("pathItem"),
      headers: unread(map("header")),
      links: unread(map("link")),
      callbacks: unread(map("callback")),
    },
    plain: [],
  },
  paths: { entries: "pathItem", check: checkPaths },
  pathItem: {
    reference: "adds",
    members: { parameters: list("parameter"), ...Object.fromEntries(METHODS.map((method) => [method, one("operation")])) },
    plain: ["$ref", "summary", "description", "servers"],
  },
  operation: {
    members: {
      parameters: list("parameter"),
      requestBody: one("requestBody"),
      responses: one("responses"),
      callbacks: unread(map("callback")),
    },
    plain: ["tags", "summary", "description", "externalDocs", "operationId", "deprecated", "security", "servers"],
    check: (value, pointer, invalid, { root }) => {
      checkType(value, "operationId", "string", pointer, invalid);
      checkSecurity(root, value, pointer, invalid);
    },
  },
  parameter: {
    reference: "replaces",
    members: { schema: one("schema"), content: map("mediaType"), examples: unread(map("example")) },
    plain: ["name", "in", "description", "required", "deprecated", "allowEmptyValue", "style", "explode", "allowReserved", "example"],
    check: checkParameter,
  },
  requestBody: {
    reference: "replaces",
    members: { content: map("mediaType") },
    plain: ["description", "required"],
    check: (value, pointer, invalid) => {
      checkType(value, "required", "boolean", pointer, invalid);
      if (own(value, "content") === undefined) {
        invalid(pointer, "a request body must have content");
      }
      checkContent(value, pointer, invalid);
    },
  },
  responses: { entries: "response", check: checkResponseKeys },
  response: {
    reference: "replaces",
    members: { content: map("mediaType"), headers: unread(map("header")), links: unread(map("link")) },
    plain: ["description"],
    check: (value, pointer, invalid) => {
      if (typeof own(value, "description") !== "string") {
        invalid(pointer, "a response must have a description");
      }
      checkContent(value, pointer, invalid);
    },
  },
  mediaType: {
    members: { schema: one("schema"), examples: map("example"), encoding: unread(map("encoding")) },
    plain: ["example"],
    check: (value, pointer, invalid) => {
      if (own(value, "example") !== undefined && own(value, "examples") !== undefined) {
        invalid(pointer, "example and examples exclude each other");
      }
    },
  },
  schema: {
    members: {
      properties: map("schema"),
      patternProperties: map("schema"),
      $defs: map("schema"),
      dependentSchemas: map("schema"),
      allOf: list("schema"),
      anyOf: list("schema"),
      oneOf: list("schema"),
      prefixItems: list("schema"),
      items: one("schema"),
      additionalProperties: one("schema"),
      unevaluatedItems: one("schema"),
      unevaluatedProperties: one("schema"),
      contains: one("schema"),
      propertyNames: one("schema"),
      contentSchema: one("schema"),
      not: one("schema"),
      if: one("schema"),
      // biome-ignore lint/suspicious/noThenProperty: "then" is a JSON Schema keyword
      then: one("schema"),
      else: one("schema"),
    },
  },
  example: { reference: "replaces" },
  securityScheme: {
    reference: "replaces",
    plain: ["type", "description", "name", "in", "scheme", "bearerFormat", "flows", "openIdConnectUrl"],
    check: checkSecurityScheme,
  },
  header: {
    reference: "replaces",
    members: { schema: one("schema"), content: map("mediaType"), examples: map("example") },
  },
  encoding: { members: { headers: map("header") } },
  link: { reference: "replaces" },
  callback: { reference: "replaces", entries: "pathItem" },
};

type Place = Located<JsonObject> & {
  readonly kind: Kind;
  /** What the references of a schema in it are resolved from. */
  readonly resource: Resource;
};

/** Has a place visited. One that is `unread` is so in a part the server never reads. */
type Lead = (to: Place, unread: boolean) => void;

/** The schemas of a document, each once and with those the server never reads left out. */
export type DocumentSchemas = {
  readonly schemas: readonly Located<JsonObject>[];
  /** What the `$ref` of each of them that has one leads to: an object among them, or a boolean. */
  readonly references: ReadonlyMap<JsonObject, unknown>;
};

/**
 * Reports every rule that one object of the document breaks by itself, every `$ref` that leads nowhere
 * and every `$dynamicRef`, wherever in the document it is. An object is visited once for each kind it
 * is used as, so neither a cycle of references nor one of the parsed objects themselves is endless.
 *
 * What the keywords of a schema hold is left to the compiler of schemas.
 */
export function walk(root: JsonObject, report: Report): DocumentSchemas {
  const resources = new SchemaResources(root);
  // A reference can come before what it names, so every name is known before the first is resolved.
  traverse(resources, (place, read, lead) => {
    const invalid: Invalid = (at, message) => {
      if (read) {
        report("invalid_schema", at, message);
      }
    };
    const resource = place.kind === "schema" ? resources.add(place, place.resource, invalid) : place.resource;
    eachMember({ ...place, resource }, lead, () => {});
  });

  const schemas: Located<JsonObject>[] = [];
  const references = new Map<JsonObject, unknown>();
  traverse(resources, (place, read, lead) => {
    const invalid: Invalid = (at, message) => {
      if (read) {
        report("invalid_document", at, message);
      }
    };
    if (place.kind !== "schema") {
      visit(place, invalid, { root, report }, lead);
      return;
    }
    const { value, pointer } = place;
    const from = { ...place, resource: resources.resourceOf(value, place.resource) };
    const target = visitSchema(from, invalid, resources, report, lead);
    if (read) {
      schemas.push({ value, pointer });
      references.set(value, target);
    }
  });
  return { schemas, references };
}

function traverse({ document }: SchemaResources, visitPlace: (place: Place, read: boolean, lead: Lead) => void): void {
  const seen = new Map<JsonObject, Set<Kind>>();
  const readPlaces: Place[] = [{ value: document.value, pointer: "", kind: "document", resource: document }];
  const unreadPlaces: Place[] = [];
  // The unread parts come last: an object that a read part leads to as well is checked as read.
  for (const read of [true, false]) {
    const lead: Lead = (to, unread) => (unread || !read ? unreadPlaces : readPlaces).push(to);
    for (const place of read ? readPlaces : unreadPlaces) {
      const kinds = seen.get(place.value) ?? new Set();
      if (!kinds.has(place.kind)) {
        seen.set(place.value, kinds.add(place.kind));
        visitPlace(place, read, lead);
      }
    }
  }
}

function visit(place: Place, invalid: Invalid, context: Context, lead: Lead): void {
  const { value, pointer, kind, resource } = place;
  const { members = {}, reference, plain, check } = shapes[kind];
  if (reference !== undefined && own(value, "$ref") !== undefined) {
    const target = checkReference(place, invalid, context);
    if (target !== undefined) {
      lead({ ...target, kind, resource }, false);
    }
  }
  if (isReplaced(place)) {
    return;
  }
  check?.(value, pointer, invalid, context);
  if (plain !== undefined) {
    for (const [name] of withoutExtensions(value)) {
      if (!Object.hasOwn(members, name) && !plain.includes(name)) {
        invalid(child(pointer, name), "OpenAPI 3.1 has no such field here");
      }
    }
  }
  eachMember(place, lead, invalid);
}

/** Returns what the `$ref` of the schema leads to, or `undefined` when it has none that can be used. */
function visitSchema(place: Place, invalid: Invalid, resources: SchemaResources, report: Report, lead: Lead): unknown {
  const { value, pointer, resource } = place;
  const at = child(pointer, "$ref");
  const ref = own(value, "$ref");
  let usable: unknown;
  // No message quotes the reference, since a URL can hold credentials and problems are logged.
  if (typeof ref === "string") {
    const target = resources.resolve(ref, resource);
    if (target === "outside") {
      report("external_ref", at, EXTERNAL_REF);
    } else if (target === "nothing" || !isUsableAs(target.value, "schema")) {
      invalid(at, "$ref does not point at a schema");
    } else {
      usable = target.value;
      if (isObject(target.value)) {
        lead({ value: target.value, pointer: target.pointer, kind: "schema", resource: target.resource }, false);
      }
    }
  } else if (ref !== undefined) {
    invalid(at, "$ref must be a string");
  }
  if (own(value, "$dynamicRef") !== undefined) {
    report("dynamic_ref", child(pointer, "$dynamicRef"), "$dynamicRef is not supported");
  }
  if (Array.isArray(own(value, "items"))) {
    invalid(child(pointer, "items"), "a list of items is draft 7: use prefixItems");
  }
  // A keyword that holds something of the wrong type is reported by the compiler of schemas.
  eachMember(place, lead, () => {});
  return usable;
}

/** Whether a `$ref` stands in for the object, whose other members then mean nothing. */
function isReplaced({ value, kind }: Place): boolean {
  return shapes[kind].reference === "replaces" && own(value, "$ref") !== undefined;
}

/** Leads to each object that the members of another hold, and tells of each member of the wrong type that the server reads. */
function eachMember(place: Place, lead: Lead, wrong: Invalid): void {
  const { value, pointer, kind, resource } = place;
  const { members = {}, entries } = shapes[kind];
  if (isReplaced(place)) {
    return;
  }
  const add = (held: unknown, at: string, as: Kind, unread: boolean, refuse: Invalid): void => {
    if (isObject(held)) {
      lead({ value: held, pointer: at, kind: as, resource }, unread);
    } else if (!isUsableAs(held, as)) {
      refuse(at, as === "schema" ? "must be an object or a boolean" : "must be an object");
    }
  };
  if (entries !== undefined) {
    for (const [name, entry] of withoutExtensions(value)) {
      add(entry, child(pointer, name), entries, false, wrong);
    }
  }
  for (const [name, { form, kind: memberKind, unread = false }] of Object.entries(members)) {
    const held = own(value, name);
    if (held === undefined) {
      continue;
    }
    const at = child(pointer, name);
    const refuse = unread ? () => {} : wrong;
    if (form === "map") {
      if (!isObject(held)) {
        refuse(at, "must be an object");
      }
      for (const [key, entry] of named(held)) {
        add(entry, child(at, key), memberKind, unread, refuse);
      }
    } else if (Array.isArray(held) && (form === "list" || kind === "schema")) {
      for (const [index, element] of held.entries()) {
        add(element, child(at, index), memberKind, unread, refuse);
      }
    } else if (form === "list") {
      refuse(at, "must be an array");
    } else {
      add(held, at, memberKind, unread, refuse);
    }
  }
}

function isUsableAs(value: unknown, kind: Kind): boolean {
  return isObject(value) || (kind === "schema" && typeof value === "boolean");
}

const EXTERNAL_REF = "$ref leaves the document";

/** Judges the `$ref` of an object other than a schema, and returns the object it leads to. */
function checkReference(from: Place, invalid: Invalid, { root, report }: Context): Located<JsonObject> | undefined {
  const at = child(from.pointer, "$ref");
  const ref = own(from.value, "$ref");
  if (typeof ref !== "string") {
    invalid(at, "$ref must be a string");
    return undefined;
  }
  if (!ref.startsWith("#")) {
    // The reference is not quoted, since a URL can hold credentials and problems are logged.
    report("external_ref", at, EXTERNAL_REF);
    return undefined;
  }
  const target = resolveReference(root, ref);
  if (target === undefined || !isObject(target.value)) {
    invalid(at, `$ref ${JSON.stringify(ref)} does not point directly at a value that can stand here`);
    return undefined;
  }
  if (follow(root, from).cyclic) {
    invalid(at, `$ref ${JSON.stringify(ref)} leads into a cycle of references`);
  }
  return { value: target.value, pointer: target.pointer };
}

function checkType(value: JsonObject, name: string, type: "string" | "boolean", pointer: string, invalid: Invalid): void {
  const held = own(value, name);
  if (held !== undefined && typeof held !== type) {
    invalid(child(pointer, name), `must be a ${type}`);
  }
}

function checkDocument(root: JsonObject, pointer: string, invalid: Invalid): void {
  const info = own(root, "info");
  for (const name of ["title", "version"]) {
    if (typeof own(info, name) !== "string") {
      invalid("/info", `info must have a ${name}`);
    }
  }
  checkSecurity(root, root, pointer, invalid);
}

function checkPaths(paths: JsonObject, pointer: string, invalid: Invalid, { report }: Context): void {
  const shapesSeen = new Map<string, string>();
  for (const [path] of withoutExtensions(paths)) {
    const at = child(pointer, path);
    if (HEALTH_PATHS.has(path)) {
      report("reserved_path", at, `${path} is reserved for health checks`);
    }
    const template = parsePathTemplate(path);
    if (typeof template === "string") {
      invalid(at, template);
      continue;
    }
    const first = shapesSeen.get(template.shape);
    if (first !== undefined) {
      invalid(at, `path ${path} matches the same requests as ${first}`);
    }
    shapesSeen.set(template.shape, path);
  }
}

function checkParameter(value: JsonObject, pointer: string, invalid: Invalid): void {
  const place = own(value, "in");
  if (typeof own(value, "name") !== "string") {
    invalid(pointer, "a parameter must have a name");
  }
  if (!isParameterLocation(place)) {
    invalid(pointer, `a parameter must be in one of ${LOCATIONS.join(", ")}`);
  }
  checkType(value, "required", "boolean", pointer, invalid);
  checkType(value, "style", "string", pointer, invalid);
  checkType(value, "explode", "boolean", pointer, invalid);
  if (place === "path" && own(value, "required") !== true) {
    invalid(pointer, "a path parameter must be required");
  }
  const content = own(value, "content");
  if ((own(value, "schema") === undefined) === (content === undefined)) {
    invalid(pointer, "a parameter must have either a schema or content");
  }
  if (isObject(content) && named(content).length !== 1) {
    invalid(child(pointer, "content"), "the content of a parameter must have one media type");
  }
  checkContent(value, pointer, invalid);
}

const mediaTypeOrRange = /^(?:\*\/\*|[!#$%&'+.^_`|~\w-]+\/(?:\*|[!#$%&'+.^_`|~\w-]+))$/;

function checkContent(value: JsonObject, pointer: string, invalid: Invalid): void {
  const at = child(pointer, "content");
  const keys = new Map<string, string>();
  for (const [key] of named(own(value, "content"))) {
    const mediaType = mediaTypeOf(key);
    if (!mediaTypeOrRange.test(mediaType)) {
      invalid(child(at, key), `${JSON.stringify(key)} is not a media type or a range of them`);
    }
    const first = keys.get(mediaType);
    if (first !== undefined) {
      invalid(child(at, key), `content keys ${JSON.stringify(first)} and ${JSON.stringify(key)} are the same media type`);
    }
    keys.set(mediaType, key);
  }
}

function checkResponseKeys(responses: JsonObject, pointer: string, invalid: Invalid): void {
  const keys = withoutExtensions(responses);
  if (keys.length === 0) {
    invalid(pointer, "responses must hold at least one response");
  }
  for (const [key] of keys) {
    if (!/^(?:[1-5](?:\d\d|XX)|default)$/.test(key)) {
      invalid(
        child(pointer, key),
        `response key ${JSON.stringify(key)} is not a status from 100 to 599, a range from "1XX" to "5XX", or "default"`,
      );
    }
  }
}

function checkSecurity(root: JsonObject, value: JsonObject, pointer: string, invalid: Invalid): void {
  const security = own(value, "security");
  if (security === undefined) {
    return;
  }
  const at = child(pointer, "security");
  if (!Array.isArray(security)) {
    invalid(at, "must be an array");
    return;
  }
  const schemes = own(own(root, "components"), "securitySchemes");
  for (const [index, requirement] of security.entries()) {
    const requirementAt = child(at, index);
    if (!isObject(requirement)) {
      invalid(requirementAt, "must be an object");
    }
    for (const [scheme, scopes] of named(requirement)) {
      if (own(schemes, scheme) === undefined) {
        invalid(child(requirementAt, scheme), `security scheme ${JSON.stringify(scheme)} is not defined`);
      }
      if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string")) {
        invalid(child(requirementAt, scheme), "the scopes of a security scheme must be an array of strings");
      }
    }
  }
}

function checkSecurityScheme(value: JsonObject, pointer: string, invalid: Invalid): void {
  const type = own(value, "type");
  if (!["apiKey", "http", "mutualTLS", "oauth2", "openIdConnect"].includes(type as string)) {
    invalid(pointer, "a security scheme must have a type that OpenAPI 3.1 defines");
  }
  if (type !== "apiKey") {
    return;
  }
  if (typeof own(value, "name") !== "string") {
    invalid(pointer, "an apiKey security scheme must have a name");
  }
  if (!["query", "header", "cookie"].includes(own(value, "in") as string)) {
    invalid(pointer, "an apiKey security scheme must be in one of query, header, cookie");
  }
}
