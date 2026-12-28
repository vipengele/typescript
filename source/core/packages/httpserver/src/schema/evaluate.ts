import { child } from "../document/json";
import { compare, isInteger, isMultipleOf, parseNumber } from "../json/number";
import { MAX_POINTER_BYTES, pointerOf } from "../json/pointer";
import type { JsonNode, JsonString } from "../json/reader";
import { childrenOf, Identities } from "./equality";
import type { Schema, SchemaObject } from "./schema";

/** Where a value is refused and why. The message quotes the schema at most, never the value or its names. */
export type Failure = { readonly pointer: string; readonly message: string };
export type Judgement = { readonly valid: true } | { readonly valid: false; readonly failures: readonly Failure[] };

const MAX_FAILURES = 100;

/** The items or members of a value that a schema evaluated, for `unevaluatedItems` and `unevaluatedProperties`. */
type Evaluated = ReadonlySet<JsonNode> | "all";

/**
 * What a schema says of a value. A refusal has a message for the value itself, or the refusals of others it
 * comes from, or both. These are links, so a refusal that many share is held once.
 */
type Verdict = { readonly valid: true; readonly evaluated: Evaluated } | Refusal;
type Refusal = {
  readonly valid: false;
  readonly node: JsonNode;
  readonly message: string | undefined;
  readonly causes: readonly Refusal[];
};

/** The verdict on a value. While it is not known it is noted as missing, and stands in as `ACCEPTED`. */
type Ask = (schema: Schema, node: JsonNode) => Verdict;

const NONE: ReadonlySet<JsonNode> = new Set();
const ACCEPTED: Verdict = { valid: true, evaluated: NONE };

/**
 * Judges `node` by `schema`. The failures name each location once, and at most 100 of them.
 *
 * - A missing property is reported at the object that lacks it, and an undeclared one, or one whose name
 *   `propertyNames` refuses, at the property. Everything else is reported at the value judged.
 * - `anyOf`, `oneOf`, `not` and `contains` are reported at the value they judge, never at what is inside it.
 *
 * A verdict and what it evaluated depend on the schema and the value alone, so each pair is judged once, and
 * work and memory grow with the size of the value times that of the schema. The call stack grows with neither.
 *
 * No schema may lead back to itself at the same value, as `{"$ref": "#"}` does: judging by one never ends.
 */
export function judge(schema: Schema, node: JsonNode): Judgement {
  const verdict = verdictOn(schema, node);
  return verdict.valid ? { valid: true } : { valid: false, failures: failuresOf(verdict) };
}

function verdictOn(root: Schema, value: JsonNode): Verdict {
  const verdicts = new Map<SchemaObject, Map<JsonNode, Verdict>>();
  const identities = new Identities();
  const names = new Map<JsonNode, JsonString>();
  /** The pairs still to judge, each above those that need its verdict. */
  const pending: { readonly schema: SchemaObject; readonly node: JsonNode }[] = [];

  const ask: Ask = (schema, node) => {
    if (typeof schema === "boolean") {
      return schema ? ACCEPTED : { valid: false, node, message: "is not allowed", causes: [] };
    }
    const verdict = verdicts.get(schema)?.get(node);
    if (verdict === undefined) {
      pending.push({ schema, node });
    }
    return verdict ?? ACCEPTED;
  };

  /** The name of a member as a value located at the member. One member has one, for its verdicts to be found. */
  const nameOf = (member: JsonNode): JsonString => {
    let name = names.get(member);
    if (name === undefined) {
      name = { kind: "string", value: member.token as string, parent: member.parent, token: member.token };
      names.set(member, name);
    }
    return name;
  };

  ask(root, value);
  for (let task = pending.at(-1); task !== undefined; task = pending.at(-1)) {
    const { schema, node } = task;
    const known = verdicts.get(schema) ?? new Map<JsonNode, Verdict>();
    verdicts.set(schema, known);
    if (known.has(node)) {
      pending.pop();
      continue;
    }
    // Evaluated again once what is missing is known, at most four times: only the branch of a conditional
    // and the unevaluated keywords ask for more after the first.
    const waiting = pending.length;
    const verdict = evaluate(schema, node, { ask, nameOf, identities, settled: () => pending.length === waiting });
    if (pending.length === waiting) {
      known.set(node, verdict);
      pending.pop();
    }
  }
  return ask(root, value);
}

type Tools = {
  readonly ask: Ask;
  readonly nameOf: (member: JsonNode) => JsonString;
  readonly identities: Identities;
  /** Whether every verdict asked for was known. */
  readonly settled: () => boolean;
};

/** The verdict of `schema` on `node`, which means nothing unless every verdict it asks for is known. */
function evaluate(schema: SchemaObject, node: JsonNode, { ask, nameOf, identities, settled }: Tools): Verdict {
  const causes: Refusal[] = [];
  const own = new Set<JsonNode>();
  let message: string | undefined;
  let evaluated: Evaluated = NONE;
  /** Whether what the subschemas for this same value evaluated is known, which it is not of one that refuses. */
  let traced = true;

  /** Applies a subschema to an item, a member or the name of one. */
  const apply = (subschema: Schema, target: JsonNode): void => {
    const verdict = ask(subschema, target);
    if (!verdict.valid) {
      causes.push(verdict);
    }
  };
  /** Applies a subschema that this same value has to satisfy. */
  const include = (subschema: Schema | undefined): void => {
    const verdict = subschema === undefined ? ACCEPTED : ask(subschema, node);
    if (verdict.valid) {
      evaluated = union(evaluated, verdict.evaluated);
    } else {
      causes.push(verdict);
      traced = false;
    }
  };
  /** How many of the subschemas accept this same value. */
  const countAccepting = (subschemas: readonly Schema[]): number => {
    let count = 0;
    for (const subschema of subschemas) {
      const verdict = ask(subschema, node);
      if (verdict.valid) {
        evaluated = union(evaluated, verdict.evaluated);
        count++;
      }
    }
    return count;
  };

  include(schema.$ref);
  schema.allOf?.forEach(include);
  if (schema.anyOf !== undefined && countAccepting(schema.anyOf) === 0) {
    message = unsatisfied("anyOf");
    traced = false;
  }
  if (schema.oneOf !== undefined && countAccepting(schema.oneOf) !== 1) {
    message = unsatisfied("oneOf");
    traced = false;
  }
  if (schema.not !== undefined && ask(schema.not, node).valid) {
    message = unsatisfied("not");
  }
  if (schema.conditional !== undefined) {
    const { test, whenValid, whenInvalid } = schema.conditional;
    const verdict = ask(test, node);
    if (verdict.valid) {
      evaluated = union(evaluated, verdict.evaluated);
    }
    include(verdict.valid ? whenValid : whenInvalid);
  }

  if (node.kind === "object") {
    const { properties, patternProperties = [], additionalProperties, propertyNames, dependentSchemas } = schema;
    // The members are gone through, not the schema's names, which can be far more than a small object has.
    for (const [name, member] of node.members) {
      const subschemas = patternProperties.filter(({ pattern }) => pattern.test(name)).map((entry) => entry.schema);
      const property = properties?.get(name);
      if (property !== undefined) {
        subschemas.push(property);
      }
      if (subschemas.length === 0 && additionalProperties !== undefined) {
        subschemas.push(additionalProperties);
      }
      for (const subschema of subschemas) {
        apply(subschema, member);
      }
      if (subschemas.length > 0 && additionalProperties === undefined) {
        own.add(member);
      }
      if (propertyNames !== undefined) {
        apply(propertyNames, nameOf(member));
      }
      include(dependentSchemas?.get(name));
    }
    evaluated = additionalProperties === undefined ? union(evaluated, own) : "all";
  }

  if (node.kind === "array") {
    const { prefixItems = [], items, contains } = schema;
    let matches = 0;
    for (const [index, item] of node.items.entries()) {
      const subschema = prefixItems[index] ?? items;
      if (subschema !== undefined) {
        apply(subschema, item);
      }
      const matching = contains !== undefined && ask(contains.schema, item).valid;
      if (matching) {
        matches++;
      }
      if (items === undefined && (matching || subschema !== undefined)) {
        own.add(item);
      }
    }
    if (contains !== undefined && (matches < contains.min || matches > contains.max)) {
      message = unsatisfied("contains");
    }
    evaluated = items === undefined ? union(evaluated, own) : "all";
  }

  const unevaluated = node.kind === "array" ? schema.unevaluatedItems : schema.unevaluatedProperties;
  // Where a subschema refuses the value, what it would have evaluated must not be reported as undeclared.
  if (unevaluated !== undefined && traced && settled()) {
    for (const target of childrenOf(node)) {
      if (evaluated !== "all" && !evaluated.has(target)) {
        apply(unevaluated, target);
      }
    }
    evaluated = "all";
  }
  if (!settled()) {
    return ACCEPTED;
  }

  message ??= brokenAssertion(schema, node, identities);
  if (message !== undefined || causes.length > 0) {
    return { valid: false, node, message, causes };
  }
  return evaluated === NONE ? ACCEPTED : { valid: true, evaluated };
}

/** Shares a set that has it all, so that a chain of subschemas that evaluate nothing themselves copies none. */
function union(a: Evaluated, b: Evaluated): Evaluated {
  if (a === "all" || b === "all") {
    return "all";
  }
  if (a.size === 0 || b.size === 0) {
    return b.size === 0 ? a : b;
  }
  return new Set([...a, ...b]);
}

/** Why the keywords that need no subschema refuse the value, or `undefined` when they accept it. */
function brokenAssertion(schema: SchemaObject, node: JsonNode, identities: Identities): string | undefined {
  if (schema.type !== undefined && !isOfType(node, schema.type)) {
    return unsatisfied("type");
  }
  if (schema.enum?.has(node) === false) {
    return unsatisfied("enum");
  }
  if (schema.const?.has(node) === false) {
    return unsatisfied("const");
  }
  switch (node.kind) {
    case "number":
      return brokenNumberAssertion(schema, node.text);
    case "string":
      return brokenStringAssertion(schema, node.value);
    case "array":
      return brokenArrayAssertion(schema, node.items, identities);
    case "object":
      return brokenObjectAssertion(schema, node.members);
    default:
      return undefined;
  }
}

function isOfType(node: JsonNode, types: NonNullable<SchemaObject["type"]>): boolean {
  return types.has(node.kind) || (node.kind === "number" && types.has("integer") && isInteger(parseNumber(node.text)));
}

function brokenNumberAssertion(schema: SchemaObject, text: string): string | undefined {
  const { multipleOf, minimum, maximum, exclusiveMinimum, exclusiveMaximum } = schema;
  const value = parseNumber(text);
  if (multipleOf !== undefined && !isMultipleOf(value, multipleOf)) {
    return unsatisfied("multipleOf");
  }
  if (minimum !== undefined && compare(value, minimum) < 0) {
    return unsatisfied("minimum");
  }
  if (maximum !== undefined && compare(value, maximum) > 0) {
    return unsatisfied("maximum");
  }
  if (exclusiveMinimum !== undefined && compare(value, exclusiveMinimum) <= 0) {
    return unsatisfied("exclusiveMinimum");
  }
  if (exclusiveMaximum !== undefined && compare(value, exclusiveMaximum) >= 0) {
    return unsatisfied("exclusiveMaximum");
  }
  return undefined;
}

function brokenStringAssertion(schema: SchemaObject, value: string): string | undefined {
  const { minLength, maxLength, pattern, format } = schema;
  // A text over `maxLength` never reaches the pattern, whose backtracking grows with the text.
  if (minLength !== undefined || maxLength !== undefined) {
    const broken = brokenSize(schema, codePointsIn(value), "minLength", "maxLength");
    if (broken !== undefined) {
      return broken;
    }
  }
  if (pattern?.test(value) === false) {
    return unsatisfied("pattern");
  }
  if (format?.(value) === false) {
    return unsatisfied("format");
  }
  return undefined;
}

function brokenArrayAssertion(schema: SchemaObject, items: readonly JsonNode[], identities: Identities): string | undefined {
  const broken = brokenSize(schema, items.length, "minItems", "maxItems");
  if (broken !== undefined || !schema.uniqueItems) {
    return broken;
  }
  const distinct = new Set(items.map((item) => identities.of(item)));
  return distinct.size < items.length ? unsatisfied("uniqueItems") : undefined;
}

function brokenObjectAssertion(schema: SchemaObject, members: ReadonlyMap<string, JsonNode>): string | undefined {
  const { required = [], dependentRequired } = schema;
  // A list with more names than there are members ends at the first one missing, so a small object costs little.
  const missing = required.find((name) => !members.has(name));
  if (missing !== undefined) {
    return lacking(missing);
  }
  if (dependentRequired !== undefined) {
    for (const name of members.keys()) {
      const dependent = dependentRequired.get(name)?.find((other) => !members.has(other));
      if (dependent !== undefined) {
        return lacking(dependent);
      }
    }
  }
  return brokenSize(schema, members.size, "minProperties", "maxProperties");
}

type Minimum = "minLength" | "minItems" | "minProperties";
type Maximum = "maxLength" | "maxItems" | "maxProperties";

function brokenSize(schema: SchemaObject, size: number, minimum: Minimum, maximum: Maximum): string | undefined {
  if (size < (schema[minimum] ?? 0)) {
    return unsatisfied(minimum);
  }
  return size > (schema[maximum] ?? Number.POSITIVE_INFINITY) ? unsatisfied(maximum) : undefined;
}

function codePointsIn(text: string): number {
  let count = 0;
  for (const _codePoint of text) {
    count++;
  }
  return count;
}

function unsatisfied(keyword: string): string {
  return `does not satisfy "${keyword}"`;
}

/** The name is the schema's own. */
function lacking(name: string): string {
  return `lacks the property ${JSON.stringify(name)}`;
}

/** The failures behind a refusal. Each refusal is visited once, however many lead to it. */
function failuresOf(refusal: Refusal): Failure[] {
  const messages = new Map<string, string>();
  const reached = new Map<JsonNode, Reach>();
  const listed = new Set<JsonNode>();
  // The set grows while it is gone through.
  const refusals = new Set([refusal]);
  for (const { node, message, causes } of refusals) {
    for (const cause of causes) {
      refusals.add(cause);
    }
    const location = reachOf(node, reached).node;
    if (message === undefined || listed.has(location)) {
      continue;
    }
    listed.add(location);
    // A member and its name are two values at one location.
    const pointer = pointerOf(location);
    if (!messages.has(pointer)) {
      messages.set(pointer, message);
    }
    if (messages.size === MAX_FAILURES) {
      break;
    }
  }
  return Array.from(messages, ([pointer, message]) => ({ pointer, message }));
}

/** The innermost value at or around another whose pointer fits, and the bytes of that pointer. */
type Reach = { readonly node: JsonNode; readonly bytes: number };

const encoder = new TextEncoder();

/**
 * Finds the value `pointerOf` names for `node`. What is found for the values around it is remembered in
 * `reached`: a call of `pointerOf` for each of many failures that shorten to one location would cost the
 * depth of the value every time.
 */
function reachOf(node: JsonNode, reached: Map<JsonNode, Reach>): Reach {
  const path: JsonNode[] = [];
  let around: JsonNode | undefined = node;
  while (around !== undefined && !reached.has(around)) {
    path.push(around);
    around = around.parent;
  }
  let reach = around === undefined ? undefined : reached.get(around);
  for (const step of path.reverse()) {
    if (reach === undefined) {
      reach = { node: step, bytes: 0 };
    } else if (reach.node === step.parent) {
      const bytes: number = reach.bytes + encoder.encode(child("", step.token as string | number)).length;
      reach = bytes > MAX_POINTER_BYTES ? reach : { node: step, bytes };
    }
    reached.set(step, reach);
  }
  // The path ends at `node`, or `node` was reached before.
  return reach as Reach;
}
