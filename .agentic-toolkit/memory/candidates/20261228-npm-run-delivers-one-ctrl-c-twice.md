---
about: "One Ctrl-C reaches a process started by npm run twice, so a second signal is not always a second request"
saw:
  - source/core/packages/host/src/service-run.ts
  - source/core/packages/host/src/run.test.ts
---

The terminal signals the whole foreground process group, and npm's run-script forwards SIGINT to its child as well.
`ServiceRun#signal` (`host/src/service-run.ts`) therefore ignores a signal of either kind within `REPEAT_WINDOW_MS`
of the first one and forces the stop only after it. Without the window, one Ctrl-C under `npm run` skips the
graceful shutdown. `host/src/run.test.ts` covers a repeat inside the window and a signal at its end.
