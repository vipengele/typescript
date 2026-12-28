---
about: "A record whose error is a thrown string of deeply nested JSON is dropped by the logger with no warning"
saw:
  - source/core/packages/observability/src/redaction.ts
  - source/core/packages/observability/src/logger/emit.ts
  - source/core/packages/host/src/console-logger.ts
---

`serializeError` bounds an `Error`'s data and a thrown object by depth, but keeps a thrown string whole up to its
length bound. `redactSyntheticMessage` (`observability/src/redaction.ts`) parses such a string when it opens with
`[` or `{` and redacts it with no depth limit, so a string nested a few thousand levels deep can overflow the
stack. `emitRecord` (`observability/src/logger/emit.ts`) swallows any throw while it builds the record and does not
call `onSinkError`, so nothing is printed. A string over the length bound is cut, does not parse, and is reported as
unparseable. The depth that overflows depends on the runtime's stack. The Host's console reports avoid it: their
logger (`host/src/console-logger.ts`) has redaction `null`, so nothing parses the string.
