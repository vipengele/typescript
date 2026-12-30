# Changelog

## v0.3.1 - 2026-12-30

### Other changes

- Require @vipengele/ts-core-observability v0.3.1

## v0.3.0 - 2026-12-28

### Breaking changes

- **http:** match go's levels and fields on the request record and log bodies (#272) (04e03c5)
- **http:** carry the execution context across services and into traces (#270) (ecdadb1)
- **observability:** require an execution context to log and report (#269) (e29de75)
- **http:** require an execution context on every send (#268) (e4c72d5)

### Features

- **httpserver:** serve a worker from an openapi document (#284) (4edbb96)
- **openapi-client:** call an API through types generated from its openapi document (#278) (fdd953a)
- **http:** add a response cache filter with a persistent store (#233) (4ca40a2)
- **http:** add a same-origin refresh token source (#231) (abccc1f)
- **http:** coordinate the oauth2 token across tabs (#229) (d15c758)
- **http:** add a logging filter over the observability logger (#225) (55826cf)
- **http:** add an oauth2 filter with single-flight refresh and 401 replay (#194) (d99f1d4)
- **http:** add resilience filters with http-aware failure and retry predicates (#193) (2f61de1)
- **http:** add the http client with builders, an ordered filter chain and fetch dispatch (#191) (20a3d67)

### Other changes

- **http:** add a usage guide and re-export the http and resilience roots from the umbrella (#235) (feaa776)
- Require @vipengele/ts-core-common v0.3.0
- Require @vipengele/ts-core-observability v0.3.0
- Require @vipengele/ts-core-redaction v0.3.0
- Require @vipengele/ts-core-resilience v0.3.0
