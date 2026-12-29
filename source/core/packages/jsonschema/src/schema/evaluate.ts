import { child } from "../document/json";
import { compare, isInteger, isMultipleOf, parseNumber } from "../json/number";
import { MAX_POINTER_BYTES, pointerOf } from "../json/pointer";
import type { JsonNode, JsonString } from "../json/reader";
import { childrenOf, Identities } from "./equality";
import type { Schema, SchemaObject } from "./schema";

/**
 * The keyword that refuses a value, `false` for the schema `false`, and why. The message quotes the schema at
 * most, never the value or its names.
 */
type Broken = { readonly keyword: string; readonly message: string };
/** Where a value is refused and why. */
export type Failure = Broken & { readonly pointer: string };
/** `failures` holds one entry, or several where all errors were asked for, the nearest to the value judged first. */
export type Judgement = { readonly valid: true } | { readonly valid: false; readonly failures: readonly Failure[] };

export type JudgeOptions = {
  /** Lists every location that is refused, up to 100 of them, in place of the first one found. */
  readonly allErrors?: boolean;
};

const MAX_FAILURES = 100;

/** The items or members of a value that a schema evaluated, for `unevaluatedItems` and `unevaluatedProperties`. */
type Evaluated = ReadonlySet<JsonNode> | "all";

/**
 * What is broken at a location, and through how many subschemas and children it was found. The nearest is listed.
 * A value over `maxItems` or `maxProperties` is infinitely near, to be listed as the reason some children are not judged.
 */
type Found = { readonly broken: Broken; readonly distance: number };
/** What a schema says of a value. A refusal has what is broken by location, and nothing when no reason was asked for. */
type Verdict =
  | { readonly valid: true; readonly evaluated: Evaluated }
  | { readonly valid: false; readonly found: ReadonlyMap<JsonNode, Found> };

/**
 * Asks for the verdict on a value. The reasons are asked for only where a refusal refuses the whole value too, so
 * not of a branch of `anyOf`, for example. Without them the first thing broken settles a refusal.
 */
type Question = { readonly schema: Schema; readonly node: JsonNode; readonly reasons: boolean };
/** Asks its questions one at a time, and returns the verdict they lead to. */
type Evaluation = Generator<Question, Verdict, Verdict>;

const NONE: ReadonlySet<JsonNode> = new Set();
const ACCEPTED: Verdict = { valid: true, evaluated: NONE };
const ALL_EVALUATED: Verdict = { valid: true, evaluated: "all" };
const REFUSED: Verdict = { valid: false, found: new Map() };

/**
 * Judges `node` by `schema`, and stops at the first failure found unless `allErrors` is set. The verdict is the same
 * either way. The failures then name each location once, and at most 100 of them.
 *
 * - A missing property is reported at the object that lacks it, and an undeclared one, or one whose name
 *   `propertyNames` refuses, at the property. Everything else is reported at the value judged.
 * - `anyOf`, `oneOf`, `not` and `contains` are reported at the value they judge, never at what is inside it.
 * - Of a value over `maxItems` or `maxProperties`, that is reported, and with `allErrors` the children within the
 *   limit are judged.
 *
 * A verdict and what it evaluated depend on the schema and the value alone. So an array or object that holds
 * something is judged by a schema at most twice, first without the reasons and then with them. Any other value leads
 * to no further one, and a large value holds many of them, so the verdicts on it are remembered only until the next
 * one is judged: each schema that the value around it applies to it can judge it anew. Work and memory on the arrays
 * and objects that hold something grow with the size of the value times that of the schema, and work on the others
 * can grow with the square of the schema's size: linearly with the value at most, never exponentially. The call
 * stack grows with neither size.
 *
 * No schema may lead back to itself at the same value, as `{"$ref": "#"}` does: judging by one never ends.
 */
export function judge(schema: Schema, node: JsonNode, { allErrors = false }: JudgeOptions = {}): Judgement {
  const verdict = verdictOn(schema, node, allErrors);
  if (verdict.valid) {
    return { valid: true };
  }
  const failures = nearestOf(verdict.found).map(([location, { broken }]) => ({ pointer: pointerOf(location), ...broken }));
  return { valid: false, failures };
}

const sharedByRoot = new WeakMap<SchemaObject, ReadonlySet<SchemaObject>>();

/**
 * The schemas that more than one place within `root` leads to. Only these can be asked for the same value again,
 * so only their verdicts are remembered.
 */
function sharedWithin(root: Schema): ReadonlySet<SchemaObject> {
  const shared = new Set<SchemaObject>();
  if (typeof root === "boolean") {
    return shared;
  }
  const known = sharedByRoot.get(root);
  if (known !== undefined) {
    return known;
  }
  // The set grows while it is gone through.
  const reached = new Set([root]);
  for (const schema of reached) {
    for (const subschema of subschemasOf(schema)) {
      if (typeof subschema === "object") {
        (reached.has(subschema) ? shared : reached).add(subschema);
      }
    }
  }
  sharedByRoot.set(root, shared);
  return shared;
}

/** Every schema that `evaluate` can ask about for `schema`, once for each place it is at. */
function subschemasOf(schema: SchemaObject): (Schema | undefined)[] {
  const { conditional, patternProperties = [] } = schema;
  return [
    ...[schema.$ref, schema.not, conditional?.test, conditional?.whenValid, conditional?.whenInvalid],
    ...[schema.items, schema.contains?.schema, schema.unevaluatedItems],
    ...[schema.additionalProperties, schema.propertyNames, schema.unevaluatedProperties],
    ...[schema.allOf, schema.anyOf, schema.oneOf, schema.prefixItems].flatMap((list) => list ?? []),
    ...[schema.properties, schema.dependentSchemas].flatMap((map) => Array.from(map?.values() ?? [])),
    ...patternProperties.map((entry) => entry.schema),
  ];
}

function verdictOn(root: Schema, value: JsonNode, allErrors: boolean): Verdict {
  const shared = sharedWithin(root);
  const verdicts = new Map<SchemaObject, Map<JsonNode, Verdict>>();
  /** The verdicts on `childless`, the last value judged that holds no other. */
  const ofChildless = new Map<SchemaObject, Verdict>();
  let childless: JsonNode | undefined;
  const tools: Tools = { allErrors, identities: new Identities(), reached: new Map() };
  /** The evaluations under way, each above the one that waits for its verdict. */
  const running: { readonly schema: SchemaObject; readonly node: JsonNode; readonly evaluation: Evaluation }[] = [];

  const recall = (schema: SchemaObject, node: JsonNode): Verdict | undefined => {
    if (sizeOf(node) > 0) {
      return verdicts.get(schema)?.get(node);
    }
    if (node !== childless) {
      childless = node;
      ofChildless.clear();
    }
    return ofChildless.get(schema);
  };

  /** The verdict asked for, or `undefined` once its evaluation is on top of those under way. */
  const answerTo = ({ schema, node, reasons }: Question): Verdict | undefined => {
    if (typeof schema === "boolean") {
      return schema ? ACCEPTED : refusal(node, reasons, { keyword: "false", message: "is not allowed" }, tools);
    }
    const known = shared.has(schema) ? recall(schema, node) : undefined;
    if (known !== undefined && !(reasons && known === REFUSED)) {
      return known;
    }
    running.push({ schema, node, evaluation: evaluate(schema, node, reasons, tools) });
    return undefined;
  };

  const remember = (schema: SchemaObject, node: JsonNode, verdict: Verdict): void => {
    if (sizeOf(node) === 0) {
      ofChildless.set(schema, verdict);
      return;
    }
    const known = verdicts.get(schema) ?? new Map<JsonNode, Verdict>();
    verdicts.set(schema, known.set(node, verdict));
  };

  // An evaluation that has just begun ignores what it is given.
  let answer = answerTo({ schema: root, node: value, reasons: true }) ?? ACCEPTED;
  for (let top = running.at(-1); top !== undefined; top = running.at(-1)) {
    const step = top.evaluation.next(answer);
    if (step.done) {
      running.pop();
      if (shared.has(top.schema)) {
        remember(top.schema, top.node, step.value);
      }
      answer = step.value;
    } else {
      answer = answerTo(step.value) ?? ACCEPTED;
    }
  }
  return answer;
}

type Tools = {
  readonly allErrors: boolean;
  readonly identities: Identities;
  /** What `reachOf` remembers. */
  readonly reached: Map<JsonNode, Reach>;
};

function* evaluate(schema: SchemaObject, node: JsonNode, reasons: boolean, tools: Tools): Evaluation {
  // A value with too many children is refused whatever they are, so those past the limit are not judged.
  const limit = (node.kind === "array" ? schema.maxItems : schema.maxProperties) ?? Number.POSITIVE_INFINITY;
  const crowded = sizeOf(node) > limit ? unsatisfied(node.kind === "array" ? "maxItems" : "maxProperties") : undefined;
  const asserted = crowded ?? brokenAssertion(schema, node, tools.identities);
  /** Whether the first thing broken settles the refusal. */
  const first = !reasons || !tools.allErrors;
  if (asserted !== undefined && first) {
    return refusal(node, reasons, asserted, tools);
  }

  const found = new Map<JsonNode, Found>();
  let broken: Broken | undefined;
  let evaluated: Evaluated = NONE;
  /** Whether what the subschemas for this same value evaluated is known, which it is not of one that refuses. */
  let traced = true;

  /** Takes what a subschema for this same value evaluated. */
  const trace = (verdict: Verdict): void => {
    if (verdict.valid) {
      evaluated = union(evaluated, verdict.evaluated);
    }
  };
  /** Takes the verdict of a subschema that has to accept, and returns whether nothing more need be judged. */
  const settles = (verdict: Verdict): boolean => {
    if (verdict.valid) {
      return false;
    }
    for (const [location, below] of verdict.found) {
      keepNearest(found, location, { broken: below.broken, distance: below.distance + 1 });
    }
    return first || found.size >= MAX_FAILURES;
  };
  /** The same for a subschema that this same value has to satisfy. */
  const settlesHere = (verdict: Verdict): boolean => {
    trace(verdict);
    traced &&= verdict.valid;
    return settles(verdict);
  };
  const refused = (): Verdict =>
    refusal(node, reasons, crowded ?? broken ?? asserted, tools, found, crowded === undefined ? 0 : Number.NEGATIVE_INFINITY);

  for (const subschema of [schema.$ref, ...(schema.allOf ?? [])]) {
    if (subschema !== undefined && settlesHere(yield { schema: subschema, node, reasons })) {
      return refused();
    }
  }
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (branches === undefined) {
      continue;
    }
    let accepting = 0;
    for (const branch of branches) {
      const verdict = yield { schema: branch, node, reasons: false };
      trace(verdict);
      accepting += verdict.valid ? 1 : 0;
    }
    if (accepting === 0 || (keyword === "oneOf" && accepting > 1)) {
      broken = unsatisfied(keyword);
      traced = false;
      if (first) {
        return refused();
      }
    }
  }
  if (schema.not !== undefined && (yield { schema: schema.not, node, reasons: false }).valid) {
    broken = unsatisfied("not");
    if (first) {
      return refused();
    }
  }
  if (schema.conditional !== undefined) {
    const { test, whenValid = true, whenInvalid = true } = schema.conditional;
    const verdict = yield { schema: test, node, reasons: false };
    trace(verdict);
    if (settlesHere(yield { schema: verdict.valid ? whenValid : whenInvalid, node, reasons })) {
      return refused();
    }
  }

  /** The children that this schema evaluates itself. */
  const own = new Set<JsonNode>();
  if (node.kind === "object") {
    const { properties, patternProperties = [], additionalProperties, propertyNames, dependentSchemas } = schema;
    let index = 0;
    // The members are gone through, not the schema's names, which can be far more than a small object has.
    for (const [name, member] of node.members) {
      if (index++ < limit) {
        // Ahead of the patterns, so that a `maxLength` for the names bounds the time those take.
        if (propertyNames !== undefined && settles(yield { schema: propertyNames, node: nameOf(member), reasons })) {
          return refused();
        }
        const subschemas = patternProperties.filter(({ pattern }) => pattern.test(name)).map((entry) => entry.schema);
        const property = properties?.get(name);
        if (property !== undefined) {
          subschemas.push(property);
        }
        if (subschemas.length === 0 && additionalProperties !== undefined) {
          subschemas.push(additionalProperties);
        }
        for (const subschema of subschemas) {
          if (settles(yield { schema: subschema, node: member, reasons })) {
            return refused();
          }
        }
        if (subschemas.length > 0) {
          own.add(member);
        }
      } else if (dependentSchemas === undefined) {
        break;
      }
      // Past the limit too, since it can evaluate members within it.
      const dependent = dependentSchemas?.get(name);
      if (dependent !== undefined && settlesHere(yield { schema: dependent, node, reasons })) {
        return refused();
      }
    }
  }

  if (node.kind === "array") {
    const { prefixItems = [], items, contains } = schema;
    let matches = 0;
    for (const [index, item] of node.items.entries()) {
      if (index >= limit) {
        break;
      }
      const subschema = prefixItems[index] ?? items;
      if (subschema !== undefined && settles(yield { schema: subschema, node: item, reasons })) {
        return refused();
      }
      const matching = contains !== undefined && (yield { schema: contains.schema, node: item, reasons: false }).valid;
      matches += matching ? 1 : 0;
      if (matching || subschema !== undefined) {
        own.add(item);
      }
    }
    if (contains !== undefined && (matches < contains.min || matches > contains.max)) {
      broken = unsatisfied("contains");
      if (first) {
        return refused();
      }
    }
  }
  // One word for all of them, so that a verdict which is remembered holds no set.
  evaluated = own.size > 0 && own.size === sizeOf(node) ? "all" : union(evaluated, own);

  const unevaluated = node.kind === "array" ? schema.unevaluatedItems : schema.unevaluatedProperties;
  // Where a subschema refuses the value, what it would have evaluated must not be reported as undeclared.
  if (unevaluated !== undefined && traced) {
    let index = 0;
    for (const target of childrenOf(node)) {
      if (index++ >= limit) {
        break;
      }
      if (evaluated !== "all" && !evaluated.has(target) && settles(yield { schema: unevaluated, node: target, reasons })) {
        return refused();
      }
    }
    evaluated = "all";
  }

  if (found.size > 0 || (broken ?? asserted) !== undefined) {
    return refused();
  }
  if (evaluated === "all") {
    return ALL_EVALUATED;
  }
  return evaluated.size === 0 ? ACCEPTED : { valid: true, evaluated };
}

/** The refusal of `node` for what it breaks itself, if anything, and for what was `found` below. */
function refusal(
  node: JsonNode,
  reasons: boolean,
  broken: Broken | undefined,
  tools: Tools,
  found = new Map<JsonNode, Found>(),
  distance = 0,
): Verdict {
  if (!reasons) {
    return REFUSED;
  }
  if (broken !== undefined) {
    keepNearest(found, reachOf(node, tools.reached).node, { broken, distance });
  }
  // What is past the most that is listed is past it at every level above too, where all are one further. Kept, a
  // recursive schema would remember entries in the square of the depth of the value.
  return { valid: false, found: found.size > MAX_FAILURES ? new Map(nearestOf(found)) : found };
}

/** The entries that can be listed, the nearest first, and those of one distance in the order they are found in. */
function nearestOf(found: ReadonlyMap<JsonNode, Found>): [JsonNode, Found][] {
  // Two that are infinitely near differ by `NaN`.
  return Array.from(found)
    .sort(([, a], [, b]) => a.distance - b.distance || 0)
    .slice(0, MAX_FAILURES);
}

function keepNearest(found: Map<JsonNode, Found>, location: JsonNode, candidate: Found): void {
  if (candidate.distance < (found.get(location)?.distance ?? Number.POSITIVE_INFINITY)) {
    // Set anew, the locations of one distance stay in the order they are found in.
    found.delete(location);
    found.set(location, candidate);
  }
}

/** The name of a member as a value located at the member. */
function nameOf({ parent, token }: JsonNode): JsonString {
  return { kind: "string", value: token as string, parent, token };
}

/** How many items or members a value holds. */
function sizeOf(node: JsonNode): number {
  if (node.kind === "array") {
    return node.items.length;
  }
  return node.kind === "object" ? node.members.size : 0;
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
function brokenAssertion(schema: SchemaObject, node: JsonNode, identities: Identities): Broken | undefined {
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

function brokenNumberAssertion(schema: SchemaObject, text: string): Broken | undefined {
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

function brokenStringAssertion(schema: SchemaObject, value: string): Broken | undefined {
  const { minLength, maxLength, pattern, format } = schema;
  // The sizes are cheap to check, so a text over `maxLength` never costs the time a pattern or format takes.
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

function brokenArrayAssertion(schema: SchemaObject, items: readonly JsonNode[], identities: Identities): Broken | undefined {
  const broken = brokenSize(schema, items.length, "minItems", "maxItems");
  if (broken !== undefined || !schema.uniqueItems) {
    return broken;
  }
  const distinct = new Set(items.map((item) => identities.of(item)));
  return distinct.size < items.length ? unsatisfied("uniqueItems") : undefined;
}

function brokenObjectAssertion(schema: SchemaObject, members: ReadonlyMap<string, JsonNode>): Broken | undefined {
  const { required = [], dependentRequired } = schema;
  // A list with more names than there are members ends at the first one missing, so a small object costs little.
  const missing = required.find((name) => !members.has(name));
  if (missing !== undefined) {
    return lacking("required", missing);
  }
  if (dependentRequired !== undefined) {
    for (const name of members.keys()) {
      const dependent = dependentRequired.get(name)?.find((other) => !members.has(other));
      if (dependent !== undefined) {
        return lacking("dependentRequired", dependent);
      }
    }
  }
  return brokenSize(schema, members.size, "minProperties", "maxProperties");
}

type Minimum = "minLength" | "minItems" | "minProperties";
type Maximum = "maxLength" | "maxItems" | "maxProperties";

function brokenSize(schema: SchemaObject, size: number, minimum: Minimum, maximum: Maximum): Broken | undefined {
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

function unsatisfied(keyword: string): Broken {
  return { keyword, message: `does not satisfy "${keyword}"` };
}

/** The name is the schema's own. */
function lacking(keyword: "required" | "dependentRequired", name: string): Broken {
  return { keyword, message: `lacks the property ${JSON.stringify(name)}` };
}

/** The innermost value at or around another whose pointer fits, and the bytes of that pointer. */
type Reach = { readonly node: JsonNode; readonly bytes: number };

const encoder = new TextEncoder();

/**
 * Finds the value `pointerOf` names for `node`. What is found for the values around it is remembered in
 * `reached`: a call of `pointerOf` for each of many failures that shorten to one location would cost the
 * depth of the value every time. A name is where its member is.
 */
function reachOf(node: JsonNode, reached: Map<JsonNode, Reach>): Reach {
  const path: JsonNode[] = [];
  const parent = node.parent;
  let around = parent?.kind === "object" ? parent.members.get(node.token as string) : node;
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
    // Nothing is around a value without children, so it is not looked up again on the way to another.
    if (sizeOf(step) > 0) {
      reached.set(step, reach);
    }
  }
  // The path ends at `node`, or `node` was reached before.
  return reach as Reach;
}
