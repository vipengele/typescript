---
description: "Redact URLs found in free text before truncating it; a cut made first can hide a secret from the scan."
---

# Redact URLs in free text before truncating it

A cut through a URL can leave its password without the `@` that marks it as userinfo, so the scan
does not recognise it and it is written in clear.

## Applies to

Any code that passes an error message, stack or other free text through `redactUrlsInText`, in
`ts-core-http` and `ts-core-observability`.

## Example

```ts
// ✗ redactUrlsInText(serializeError(thrown).message, policy); // already cut
// ✓ redactUrlsInText(serializeError(thrown, { maxStringLength: Number.POSITIVE_INFINITY }).message, policy);
```

`redactUrlsInText` truncates its own result, so the caller adds no cut.
