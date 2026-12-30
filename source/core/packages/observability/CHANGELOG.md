# Changelog

## v0.3.1 - 2026-12-30

### Other changes

- **deps-dev:** bump @opentelemetry/context-async-hooks from 2.12.2 to 3.2.0 in /source/core (#294) (e160626)

## v0.3.0 - 2026-12-28

### Breaking changes

- **http:** carry the execution context across services and into traces (#270) (ecdadb1)
- **observability:** require an execution context to log and report (#269) (e29de75)
- **observability:** name exception events and upper-case severity text in otlp export (#180) (5b2e7f5)

### Features

- **host:** run services under one host that owns configuration, logging and the root context (#287) (15d72e2)
- **httpserver:** serve a worker from an openapi document (#284) (4edbb96)
- **http:** add an oauth2 filter with single-flight refresh and 401 replay (#194) (d99f1d4)
- **errors:** record automatic breadcrumbs from console, network, navigation and clicks (#184) (6bb1bca)
- **errors:** attach a per-unit-of-work breadcrumb trail to error events (#183) (4710ee2)
- **observability:** report logger error records and share trace ids with the reporter (#178) (6fcffd0)
- **observability:** deliver the http transport's queue on page unload (#179) (5e630c7)
- **observability:** persist undelivered http transport batches in the offline queue (#176) (8dca3bc)
- **observability:** sample and rate-limit log records per category (#177) (498e43e)
- **observability:** add a batching sink to the logger (#174) (8f3757b)
- **observability:** persist undelivered otlp batches in an indexeddb offline queue (#175) (40cf8ec)
- **observability:** report error events over otlp/http json (#168) (5318b1d)
- **observability:** add the http json transport (#165) (7cf86c5)
- **observability:** export log records over otlp/http json (#166) (587aa04)
- **observability:** attach the active trace to log records (#158) (60cc881)
- **observability:** add reporter pipeline control for sampling, filtering, dedupe and rate limiting (#157) (d8ee954)
- **observability:** add an in-memory test sink to the logger (#156) (0b3fd0c)

### Other changes

- **observability:** time the default clock of auto breadcrumbs by the system clock (#290) (0d5af5e)
- **resilience:** add a usage guide, glossary terms and fix duplicate adr numbers (#239) (316707b)
- **deps-dev:** bump @opentelemetry/api from 1.9.1 to 1.10.0 in /source/core (#171) (3c9112f)
- Require @vipengele/ts-core-common v0.3.0
- Require @vipengele/ts-core-redaction v0.3.0
- Require @vipengele/ts-core-resilience v0.3.0
