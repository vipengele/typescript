import { childrenOf, compareNumbers, type JsonNode, type Judgement, judge, parseNumber, type Schema } from "@vipengele/ts-core-jsonschema";

/** `root` and every value in it, each before those it holds. */
export function* valuesIn(root: JsonNode): Iterable<JsonNode> {
  const values = [root];
  // The list grows while it is gone through.
  for (const value of values) {
    for (const child of childrenOf(value)) {
      values.push(child);
    }
    yield value;
  }
}

/**
 * What JavaScript prints for the finite number `text` where it rounds it, and `undefined` where it holds the value
 * written. A large whole number can be held exactly and still be printed with other digits, as 2^60 is.
 */
function roundedText(text: string): string | undefined {
  const value = Number(text);
  const printed = String(value);
  if (printed === text) {
    return undefined;
  }
  const written = parseNumber(text);
  const isHeld =
    compareNumbers(written, parseNumber(printed)) === 0 ||
    (Number.isInteger(value) && compareNumbers(written, parseNumber(String(BigInt(value)))) === 0);
  return isHeld ? undefined : printed;
}

/**
 * Judges a value that `schema` accepts as written once more, with the numbers a handler gets: `1e-400` is above 0
 * and arrives as 0. A value in which JavaScript rounds no number is accepted without being judged again.
 *
 * Every number in `root` has to be finite in JavaScript. A rounded one is replaced in the array or object that holds
 * it, as a copy of a large body would double its memory.
 */
export function judgeRounded(schema: Schema, root: JsonNode): Judgement {
  let rounded: JsonNode | undefined;
  for (const node of valuesIn(root)) {
    const text = node.kind === "number" ? roundedText(node.text) : undefined;
    if (node.kind !== "number" || text === undefined) {
      continue;
    }
    const { parent, token } = node;
    const replacement = { ...node, text };
    if (parent?.kind === "array") {
      parent.items[token as number] = replacement;
    } else {
      parent?.members.set(token as string, replacement);
    }
    rounded = parent === undefined ? replacement : root;
  }
  return rounded === undefined ? { valid: true } : judge(schema, rounded);
}
