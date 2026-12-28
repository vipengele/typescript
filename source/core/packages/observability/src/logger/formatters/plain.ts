import type { Resource } from "@vipengele/ts-core-common/scope";
import type { Formatter } from "../formatter";
import type { LogRecord } from "../record";
import { layout } from "./ansi";

/**
 * Formats a record as `ansiFormatter` does, with none of its escape sequences, for output that does
 * not render them, such as a file or a log collector. Control characters in the record's content are
 * shown as `\uXXXX` escapes and later lines are indented, as `ansiFormatter` describes.
 */
export const plainFormatter: Formatter = {
  format(record: LogRecord, _resource: Resource): readonly unknown[] {
    return layout(record, (_style, text) => text);
  },
};
