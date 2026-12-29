---
about: "local workerd gives a fetch handler request.url with dot segments and backslashes unresolved, so an adapter must not normalize either"
saw:
  - source/core/packages/httpserver/src/fastify/to-fastify.ts
  - source/core/packages/httpserver/src/contract/wire.test-support.ts
---
A request for `/a/../b` answers 404 under local workerd, so the Fastify adapter passes the URL as sent
(`source/core/packages/httpserver/src/fastify/to-fastify.ts`); the shared case is in
`source/core/packages/httpserver/src/contract/wire.test-support.ts`, run by
`source/core/packages/httpserver/src/cloudflare/workerd.node.test.ts`. What Cloudflare's edge does to a URL
before a Worker sees it is not verified.
