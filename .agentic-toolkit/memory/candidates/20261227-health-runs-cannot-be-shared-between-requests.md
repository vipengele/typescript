---
about: "Sharing or claiming a health check run between requests of the HTTP server was tried twice and removed: a Worker ends a request at any moment, and its run with it"
saw:
  - source/core/packages/httpserver/src/health/health.ts
  - source/core/packages/httpserver/src/pipeline.test.ts
  - source/core/packages/httpserver/src/cloudflare/workerd.node.test.ts
---

Every request runs the checks itself (`health.ts`, `allPass` and `passes`). Two bounds on that were
tried and removed. Keeping each settled outcome for a second bounds nothing while a run is unsettled,
and an older run that settles last overwrites a newer outcome. One request holding a claim while others
poll lets a client that disconnects in mid-check stall every probe until the claim expires, and answer a
healthy server 503 when repeated. Both make one answer depend on work another request owns. The tests
"answers a health request whatever becomes of a check another request left unsettled"
(`pipeline.test.ts`) and "a client that disconnects in mid-check does not delay the answer to another
probe" (`workerd.node.test.ts`) fail on such a design.
