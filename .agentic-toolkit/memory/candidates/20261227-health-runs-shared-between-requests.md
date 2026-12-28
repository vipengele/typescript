---
about: "HTTP server health check runs are shared between requests only because the server's entry holds them: waitUntil, timer polling, self-written outcome and a 3 s replacement, which the workerd test alone does not prove"
saw:
  - source/core/packages/httpserver/src/health/health.ts
  - source/core/packages/httpserver/src/health/health.test.ts
  - source/core/packages/httpserver/src/cloudflare/to-worker.ts
  - source/core/packages/httpserver/src/cloudflare/to-worker.test.ts
  - source/core/packages/httpserver/src/cloudflare/workerd.node.test.ts
  - docs/adr/0048-health-check-runs-belong-to-the-server.md
---

Each server keeps one entry per check, holding its latest run, and every request shares it (`health.ts`,
`entriesOf`, `passes`; ADR-0048 gives the reasons). Sharing is safe on Workers only through these:

- The request that starts a run hands it to `waitUntil` (`health.ts`, `start`; `to-worker.ts`), because a
  Worker may end a request, and its run with it, when the client disconnects (ADR-0048).
- A waiting request polls the run in memory on its own timer and never awaits another request's promise,
  which workerd can fail (`health.ts`, `passes`; ADR-0048).
- Only a run writes its own outcome, so a replaced run that settles late changes nothing (`health.ts`,
  `Run`, `settle`).
- A run not settled within 3 s of its start is lost and replaced (`health.ts`, `LOST_AFTER_MS`, `isLost`).

Two simpler designs fail. Keeping only settled outcomes bounds nothing while a run is unsettled, so
every probe in that window starts another. A claim held by a request that can be ended lets a client that
disconnects in mid-check stall every probe until the claim expires.

The workerd test "a client that disconnects in mid-check leaves its run to every other probe"
(`workerd.node.test.ts`) does not prove `waitUntil` is needed: local workerd finishes the run without it,
and the test passes with the call removed from `to-worker.ts`. The unit tests guard it: "work given to the
server's waitUntil reaches the context of the request" (`to-worker.test.ts`) and "gives each run to the
waitUntil of the request that started it, and never one that rejects" (`health.test.ts`).
