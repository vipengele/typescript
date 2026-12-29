import { describe, expect, it } from "vitest";
import { isJsonSchemaError, type SchemaProblemKind } from "../errors";
import type { JsonNode } from "../json/reader";
import { compileSchema } from "./compile-schema";
import { judge } from "./evaluate";
import { read } from "./schema.test-support";

// The JSON-Schema-Test-Suite in `fixtures/`.

// `vite` is not a direct dependency, so `import.meta.glob` is typed by the one call shape this
// file uses. Vite rewrites the literal `import.meta.glob(` call into the matched files' inlined
// text in both projects, so neither one reads the filesystem at run time.
type GlobMeta = {
  glob(pattern: string, options: { eager: true; query: "?raw"; import: "default" }): Record<string, string>;
};

type Reason = "$dynamicRef" | "$vocabulary" | "another document" | "format annotations";
/** A file that is not copied, a group of one, or one test of a group. */
type Omission = { readonly file: string; readonly group?: string; readonly test?: string; readonly reason: Reason };

/** What of the suite does not pass. Adding to these needs the maintainer. */
const OMISSIONS: readonly Omission[] = [
  // It expects formats not to be enforced. The files in `optional/format/` run in its place.
  { file: "format.json", reason: "format annotations" },
  ...groups("anchor.json", "another document", "invalid anchors"),
  ...groups("defs.json", "another document", "validate definition against metaschema"),
  ...groups(
    "dynamicRef.json",
    "$dynamicRef",
    "A $dynamicRef to a $dynamicAnchor in the same schema resource behaves like a normal $ref to an $anchor",
    "A $dynamicRef to an $anchor in the same schema resource behaves like a normal $ref to an $anchor",
    "A $dynamicRef resolves to the first $dynamicAnchor still in scope that is encountered when the schema is evaluated",
    "A $dynamicRef without anchor in fragment behaves identical to $ref",
    "A $dynamicRef with intermediate scopes that don't include a matching $dynamicAnchor does not affect dynamic scope resolution",
    "An $anchor with the same name as a $dynamicAnchor is not used for dynamic scope resolution",
    "A $dynamicRef without a matching $dynamicAnchor in the same schema resource behaves like a normal $ref to $anchor",
    "A $dynamicRef with a non-matching $dynamicAnchor in the same schema resource behaves like a normal $ref to $anchor",
    "A $dynamicRef that initially resolves to a schema with a matching $dynamicAnchor resolves to the first $dynamicAnchor in the dynamic scope",
    "A $dynamicRef that initially resolves to a schema without a matching $dynamicAnchor behaves like a normal $ref to $anchor",
    "multiple dynamic paths to the $dynamicRef keyword",
    "after leaving a dynamic scope, it is not used by a $dynamicRef",
  ),
  ...groups(
    "dynamicRef.json",
    "another document",
    "strict-tree schema, guards against misspelled properties",
    "tests for implementation dynamic anchor and reference link",
    "$ref and $dynamicAnchor are independent of order - $defs first",
    "$ref and $dynamicAnchor are independent of order - $ref first",
  ),
  ...groups(
    "id.json",
    "another document",
    "Invalid use of fragments in location-independent $id",
    "Valid use of empty fragments in location-independent $id",
    "Unnormalized $ids are allowed but discouraged",
  ),
  ...groups("ref.json", "another document", "remote ref, containing refs itself", "URN base URI with f-component"),
  ...groups(
    "refRemote.json",
    "another document",
    "remote ref",
    "fragment within remote ref",
    "anchor within remote ref",
    "ref within remote ref",
    "base URI change",
    "base URI change - change folder",
    "base URI change - change folder in subschema",
    "root ref in remote ref",
    "remote ref with ref to defs",
    "Location-independent identifier in remote ref",
    "retrieved nested refs resolve relative to their URI not $id",
    "remote HTTP ref with different $id",
    "remote HTTP ref with different URN $id",
    "remote HTTP ref with nested absolute ref",
  ),
  {
    file: "vocabulary.json",
    group: "schema that uses custom metaschema with with no validation vocabulary",
    test: "no validation: invalid number, but it still validates",
    reason: "$vocabulary",
  },
];

function groups(file: string, reason: Reason, ...names: string[]): Omission[] {
  return names.map((group) => ({ file, group, reason }));
}

/** The kind of problem by which a group that is omitted for the reason does not compile. */
const PROBLEM: Partial<Record<Reason, SchemaProblemKind>> = { $dynamicRef: "dynamic_ref", "another document": "external_ref" };

type Group = {
  readonly description: string;
  readonly schema: unknown;
  readonly tests: readonly { readonly description: string; readonly valid: boolean }[];
};

const fixtures = (import.meta as ImportMeta & GlobMeta).glob("./fixtures/draft2020-12/**/*.json", {
  eager: true,
  query: "?raw",
  import: "default",
});
const files = Object.entries(fixtures).map(([path, text]) => [path.replace("./fixtures/draft2020-12/", ""), text] as const);

/** The kinds of the problems that keep a schema from compiling. */
function problemsOf(schema: unknown): SchemaProblemKind[] {
  try {
    compileSchema(schema);
    return [];
  } catch (error) {
    if (!isJsonSchemaError(error)) {
      throw error;
    }
    return error.problems.map(({ kind }) => kind);
  }
}

/** The member or element of a node, which has to be there. */
function at(node: JsonNode, token: string | number): JsonNode {
  const found =
    node.kind === "object" ? node.members.get(token as string) : node.kind === "array" ? node.items[token as number] : undefined;
  if (found === undefined) {
    throw new Error(`a fixture lacks ${token}`);
  }
  return found;
}

it("omits only what there is, each once", () => {
  const there = new Set(
    files.flatMap(([file, text]) =>
      (JSON.parse(text) as Group[]).flatMap(({ description, tests }) => [
        JSON.stringify([file, description]),
        ...tests.map((test) => JSON.stringify([file, description, test.description])),
      ]),
    ),
  );
  const names = OMISSIONS.map(({ file, group, test }) => JSON.stringify([file, group, test].filter((part) => part !== undefined)));

  // A file that is omitted whole is not copied.
  expect(OMISSIONS.filter(({ file, group }) => group === undefined && files.some(([name]) => name === file))).toEqual([]);
  expect(
    names.filter((name, index) => (JSON.parse(name) as string[]).length > 1 && (!there.has(name) || names.indexOf(name) !== index)),
  ).toEqual([]);
});

describe.each(files)("suite: %s", (file, text) => {
  // The data is judged as the text writes it, which keeps every number exact.
  const tree = read(text);

  for (const [index, group] of (JSON.parse(text) as Group[]).entries()) {
    const omitted = OMISSIONS.filter((omission) => omission.file === file && omission.group === group.description);
    const whole = omitted.find((omission) => omission.test === undefined);

    it(`${group.description}${whole === undefined ? "" : ` (omitted: ${whole.reason})`}`, () => {
      if (whole !== undefined) {
        expect(problemsOf(group.schema)).toContain(PROBLEM[whole.reason]);
        return;
      }
      const schema = compileSchema(group.schema);
      const data = at(at(tree, index), "tests");
      // An omitted test has to be judged wrong.
      const expected = group.tests.map(({ description, valid }) => ({
        description,
        valid: omitted.some((omission) => omission.test === description) ? !valid : valid,
      }));
      const judged = group.tests.map(({ description }, test) => {
        const value = at(at(data, test), "data");
        const [one, all] = [judge(schema, value), judge(schema, value, { allErrors: true })];
        // The verdict does not depend on what is listed, and the one failure is among all of them.
        expect(one.valid).toBe(all.valid);
        if (!one.valid && !all.valid) {
          expect(one.failures).toHaveLength(1);
          expect(all.failures.map(({ pointer }) => pointer)).toContain(one.failures[0]?.pointer);
        }
        return { description, valid: one.valid };
      });

      expect(judged).toEqual(expected);
    });
  }
});
