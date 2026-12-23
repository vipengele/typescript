# Using `@vipengele/ts-core-auth`

A guide to accepting Google ID tokens on a server. The
[package README](../../source/core/packages/auth/README.md) is the reference for every option and
refusal reason. The umbrella `@vipengele/ts` does not re-export this package.

## A request handler

The caller sends its ID token as `Authorization: Bearer <token>`. The handler answers 503 when
Google's keys cannot be fetched, which says nothing about the token and is worth retrying, and 401
for every other refusal. The reason goes to the log and never to the caller, who could otherwise
learn which check a forged or borrowed token fails.

```ts
import { createGoogleIdTokenVerifier } from "@vipengele/ts-core-auth/google";

const verifier = createGoogleIdTokenVerifier({
  audiences: ["1234.apps.googleusercontent.com"],
  allowedEmails: ["ada@example.com"],
});

export async function handle(request: Request): Promise<Response> {
  const authorization = request.headers.get("authorization") ?? "";
  const token = /^Bearer +(\S+)$/i.exec(authorization)?.[1];
  if (token === undefined) {
    return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
  }

  const result = await verifier.verify(token);
  if (!result.ok) {
    console.warn(`ID token refused: ${result.reason}`);
    return result.reason === "keys-unavailable"
      ? new Response(null, { status: 503 })
      : new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
  }

  return new Response(`Hello, ${result.claims.email}`);
}
```

The verifier sits outside the handler because it holds the key cache: one created per request fetches
Google's keys every time. Where the configuration arrives with the request, as a Worker's `env` does,
create the verifier on the first request and keep it.

## Choosing who is accepted

`audiences` lists the OAuth client IDs your callers ask tokens for. `allowedEmails` is just as
necessary: any Google account can obtain a token for a client ID, so the audience alone admits
everyone.

A string names one address. A regular expression has to match the whole address, ignoring case:

```ts
allowedEmails: ["ada@example.com", /[^@]+@acme\.com/];
```

Invalid lists throw `AuthConfigError` when the verifier is created, so an application that reads them
from its environment fails at startup, or on its first request, and never admits a caller by mistake.

## Keys and outages

Google's keys are cached for as long as its response allows, and are not used after that. An outage
of the keys endpoint longer than the cache lifetime therefore refuses everyone with
`keys-unavailable`; the alternative is trusting a key Google may have withdrawn.

## Runtimes

The package needs `fetch` and Web Crypto. Its suite runs in Node and Chromium; in workerd, the only
coverage is a smoke test that runs the built package: a good token is accepted, and an expired one
and one signed by another key are refused.
