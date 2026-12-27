import { expect, test } from "vitest";
import { useWorker } from "../workerd.test-support";
import { DEEP_JUDGEMENTS } from "./schema.test-support";

// The engine bundled from its source in real workerd, whose call stack is smaller than Node's.

const WORKER = `
import { deepJudgements } from "./schema.test-support";

export default { fetch: () => Response.json(deepJudgements()) };
`;

const worker = useWorker(WORKER, new URL(".", import.meta.url));

test("values nested 1000 levels are judged in workerd", async () => {
  const response = await fetch(`${worker.url}/`);

  expect(await response.json()).toEqual(DEEP_JUDGEMENTS);
});
