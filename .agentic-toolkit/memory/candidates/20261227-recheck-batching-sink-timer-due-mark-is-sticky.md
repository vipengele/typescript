---
about: "re-check of batching-sink-timer-due-mark-is-sticky"
saw:
  - source/core/packages/observability/src/logger/batching-sink.ts
targets: batching-sink-timer-due-mark-is-sticky
verdict: still-true
---

timerElapsed is :353-362, pump :321-331, partial-batch mark :278, stopTimer :333, clears at :298 and :377.
