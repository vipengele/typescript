import { child, decodeFragment, type JsonObject, type Located, own, pointerTokens, resolveTokens } from "./json";

/** A schema with an `$id` and what is within it up to the next one, or the document, whose own schemas have none around them. */
export type Resource = Located & {
  readonly uri: string;
  /** The schemas that `#name` refers to within the resource. */
  readonly anchors: Map<string, Located<JsonObject>>;
};

/** What a `$ref` leads to: a value and the resource it is in, nothing, or something outside of the document. */
export type Target = (Located & { readonly resource: Resource }) | "nothing" | "outside";

type Invalid = (pointer: string, message: string) => void;

/** A document has no URI of its own. This one only gives a relative `$id` something to be relative to. */
const DOCUMENT_URI = "https://document.invalid/";

const ANCHOR = /^[A-Za-z_][\w.-]*$/;

/**
 * What `$id`, `$anchor` and `$dynamicAnchor` name in one document, and the one place that resolves the `$ref`
 * of a schema. Every schema has to be {@link SchemaResources.add | added} before the first is resolved.
 *
 * They name something only in a schema that the places given for the document and the keywords lead to. In a value that is a schema only
 * because a `$ref` points into plain data they are data. A parsed object that stands in several places, as a
 * YAML alias does, is in the resource of the first.
 */
export class SchemaResources {
  readonly document: Resource;
  readonly #resources: Map<string, Resource>;
  readonly #resourceOf = new Map<unknown, Resource>();

  constructor(root: unknown) {
    this.document = { value: root, pointer: "", uri: DOCUMENT_URI, anchors: new Map() };
    this.#resources = new Map([[DOCUMENT_URI, this.document]]);
  }

  /** The resource of a schema, which is `around` for one that was not added. */
  resourceOf(schema: JsonObject, around: Resource): Resource {
    return this.#resourceOf.get(schema) ?? around;
  }

  /** Adds a schema found in the resource `around`, reports what is wrong with its names and returns its resource. */
  add({ value, pointer }: Located<JsonObject>, around: Resource, invalid: Invalid): Resource {
    const resource = this.#startResource({ value, pointer }, around, invalid);
    this.#resourceOf.set(value, resource);
    for (const keyword of ["$anchor", "$dynamicAnchor"]) {
      const name = own(value, keyword);
      if (name === undefined) {
        continue;
      }
      const at = child(pointer, keyword);
      if (typeof name !== "string" || !ANCHOR.test(name)) {
        invalid(at, `${keyword} must be a name that starts with a letter or an underscore`);
      } else if ((resource.anchors.get(name)?.value ?? value) !== value) {
        invalid(at, `${keyword} is that of another schema too`);
      } else {
        resource.anchors.set(name, { value, pointer });
      }
    }
    return resource;
  }

  #startResource({ value, pointer }: Located<JsonObject>, around: Resource, invalid: Invalid): Resource {
    const id = own(value, "$id");
    if (id === undefined) {
      return around;
    }
    const at = child(pointer, "$id");
    const [reference, fragment] = typeof id === "string" ? splitFragment(id) : [];
    const uri = reference === undefined || fragment !== "" ? undefined : absolute(reference, around);
    if (uri === undefined) {
      invalid(at, "$id must be a URI without a fragment");
      return around;
    }
    const resource = { value, pointer, uri, anchors: new Map() };
    if (this.#resources.has(uri)) {
      invalid(at, "$id is that of another schema too");
    } else {
      this.#resources.set(uri, resource);
    }
    return resource;
  }

  /** What `ref` leads to from a schema in the resource `from`. */
  resolve(ref: string, from: Resource): Target {
    const [reference, encoded] = splitFragment(ref);
    const start = reference === "" ? from : this.#resources.get(absolute(reference, from) ?? "");
    if (start === undefined) {
      return "outside";
    }
    const fragment = decodeFragment(encoded);
    if (fragment === undefined) {
      return "nothing";
    }
    if (fragment !== "" && !fragment.startsWith("/")) {
      const anchored = start.anchors.get(fragment);
      return anchored === undefined ? "nothing" : { ...anchored, resource: start };
    }
    let resource = start;
    const target = resolveTokens(start, pointerTokens(fragment), (value) => {
      resource = this.#resourceOf.get(value) ?? resource;
    });
    // The document itself is a schema only where it was added as one.
    if (target === undefined || (target.value === this.document.value && !this.#resourceOf.has(target.value))) {
      return "nothing";
    }
    return { ...target, resource };
  }
}

function splitFragment(reference: string): [reference: string, fragment: string] {
  const hash = reference.indexOf("#");
  return hash < 0 ? [reference, ""] : [reference.slice(0, hash), reference.slice(hash + 1)];
}

/** The URI that a reference without a fragment is, or `undefined` when it is none. */
function absolute(reference: string, { uri }: Resource): string | undefined {
  try {
    return new URL(reference, uri).href;
  } catch {
    return undefined;
  }
}
