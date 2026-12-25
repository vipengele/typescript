---
description: "Redact URLs in free text before value detectors scan it; a detector can eat the '@' that marks userinfo."
---

# Redact URLs in free text before running value detectors over it

The e-mail detector matches a URL's `password@host`. With the `@` gone, `redactUrlsInText` does not
recognise the userinfo, and what is left of it is written in clear.

## Applies to

Any code that combines `redactUrlsInText` with a policy carrying `detectors`, such as the logged
bodies in `source/core/packages/http/src/logging/bodies.ts`. `redactUrlsInText` cuts its result, so
the URL pass must also not cut a secret before the detectors see it.

## Example

```ts
// ✗ redactUrlsInText(redact(text, { keys: [], detectors: valueDetectors }) as string, policy);
// ✓ redact(redactUrls(text, policy), { keys: [], detectors: valueDetectors }); // redactUrls: URL pass, run by run
```
