import { describe, expect, it } from "vitest";
import { FILES } from "./files.test-support";
import { runCase, unsupportedServerMembers } from "./runner.test-support";

describe.each(Object.entries(FILES))("contract: %s", (_, content) => {
  for (const testCase of content.cases) {
    it(testCase.name, async () => {
      expect(unsupportedServerMembers(testCase), "server members the runner cannot configure").toEqual([]);
      await runCase(content, testCase);
    });
  }
});
