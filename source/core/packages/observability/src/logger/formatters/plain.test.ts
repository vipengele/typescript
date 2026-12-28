import type { Level } from "@vipengele/ts-core-common";
import type { Resource } from "@vipengele/ts-core-common/scope";
import { describe, expect, test } from "vitest";
import type { LogRecord } from "../record";
import { ansiFormatter } from "./ansi";
import { plainFormatter } from "./plain";

const RESOURCE = {} as Resource;

const ESC = "\u001b";

/** Every SGR sequence. */
const SGR = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

const RECORD: LogRecord = Object.freeze({
  time: 1_760_000_000_123,
  level: "error",
  category: `app${ESC}[1A\nchk`,
  message: `order ${ESC}[31mfailed\r\n\u009b2J`,
  attributes: Object.freeze({ orderId: "o-1", note: "\u007f" }),
  downstream_request_id: `d${ESC}-1`,
  execution_context: { id: "c1", chain: "c1", entry_point: "root" },
  error: {
    type: "Error",
    message: "checkout failed",
    code: "checkout.failed",
    data: { attempt: 2 },
    stack: `Error: checkout failed\n    at pay${ESC}[K (pay.ts:1:1)`,
    cause: { type: "TypeError", message: "gateway timeout" },
    errors: [{ type: "Error", message: "card declined" }],
  },
});

describe("plainFormatter", () => {
  test("writes the error chain and attributes with no escape codes and the content's controls shown", () => {
    expect(plainFormatter.format(RECORD, RESOURCE)).toEqual([
      "%s",
      [
        "2025-10-09T08:53:20.123Z ERROR app\\u001b[1A",
        // biome-ignore lint/security/noSecrets: a golden line of escapes, flagged only for its entropy
        "  chk order \\u001b[31mfailed\\u000d",
        '  \\u009b2J {"orderId":"o-1","note":"\\u007f"} downstream_request_id=d\\u001b-1',
        '  Error: checkout failed [checkout.failed] {"attempt":2}',
        "      at pay\\u001b[K (pay.ts:1:1)",
        "    Caused by: TypeError: gateway timeout",
        "    errors[0]: Error: card declined",
      ].join("\n"),
    ]);
  });

  test.each<Level>(["trace", "debug", "info", "warn", "error", "fatal"])(
    "writes the ansiFormatter line at %s without its escapes",
    (level) => {
      const record: LogRecord = { ...RECORD, level };
      const [format, line] = ansiFormatter.format(record, RESOURCE);

      expect(plainFormatter.format(record, RESOURCE)).toEqual([format, (line as string).replace(SGR, "")]);
    },
  );
});
