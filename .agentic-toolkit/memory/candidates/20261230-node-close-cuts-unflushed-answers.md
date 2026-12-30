---
about: "http.Server close() calls closeIdleConnections, which cuts ended but unflushed answers and skips connections that sent nothing"
saw: "Building the hosted Fastify drain in ts-core-httpserver on Node 24"
---

Node's `server.close()` calls the instance's `closeIdleConnections`, which treats a connection whose
answer has ended but is not yet written as idle and destroys it. The drain replaces that method and
closes connections itself by their open exchanges; `headersTimeout` stops applying once the server
closes, so partial headers must be closed by the drain.
See `source/core/packages/httpserver/src/fastify/hosted-service.ts`.
