# Changelog

## v0.3.0 - 2026-12-28

### Breaking changes

- **observability:** require an execution context to log and report (#269) (e29de75)
- **core:** add the execution context and rename resilience's attempt context (#267) (2022c63)

### Features

- **httpserver:** serve a worker from an openapi document (#284) (4edbb96)
- **http:** coordinate the oauth2 token across tabs (#229) (d15c758)
- **errors:** attach a per-unit-of-work breadcrumb trail to error events (#183) (4710ee2)
