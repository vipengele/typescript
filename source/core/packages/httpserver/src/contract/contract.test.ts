import { describe, expect, it } from "vitest";
import bodies from "./bodies.json";
import boundary from "./boundary.json";
import { readCaseFile } from "./cases.test-support";
import formats from "./formats.json";
import parameters from "./parameters.json";
import { PENDING } from "./pending.test-support";
import responses from "./responses.json";
import routing from "./routing.json";
import { runCase, sendToHandle, unsupportedServerMembers } from "./runner.test-support";
import security from "./security.json";
import startup from "./startup.json";

const files = Object.entries({ bodies, boundary, formats, parameters, responses, routing, security, startup }).map(
  ([name, content]) => [name, readCaseFile(content)] as const,
);

const listed = Object.entries(PENDING).flatMap(([file, capabilities]) =>
  Object.values(capabilities)
    .flat()
    .map((name) => JSON.stringify([file, name])),
);

it("lists as pending only cases there are, each once", () => {
  const cases = new Set(files.flatMap(([file, { cases: of }]) => of.map(({ name }) => JSON.stringify([file, name]))));

  expect(listed.filter((id) => !cases.has(id))).toEqual([]);
  expect(listed.filter((id, index) => listed.indexOf(id) !== index)).toEqual([]);
});

describe.each(files)("contract: %s", (file, content) => {
  for (const testCase of content.cases) {
    const pending = listed.includes(JSON.stringify([file, testCase.name]));
    const unsupported = unsupportedServerMembers(testCase);
    if (pending && unsupported.length > 0) {
      it.skip(`${testCase.name} (pending: server.${unsupported.join(", server.")})`);
    } else if (pending) {
      it(`${testCase.name} (pending)`, async () => {
        // The answer has to be wrong: a runner that breaks on the case proves nothing about it.
        await expect(runCase(content, testCase, sendToHandle)).rejects.toHaveProperty("name", "AssertionError");
      });
    } else {
      it(testCase.name, async () => {
        expect(unsupported, "server members the runner cannot configure").toEqual([]);
        await runCase(content, testCase, sendToHandle);
      });
    }
  }
});
