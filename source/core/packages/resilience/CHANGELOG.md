# Changelog

## v0.3.0 - 2026-12-28

### Breaking changes

- **core:** add the execution context and rename resilience's attempt context (#267) (2022c63)
- **resilience:** add the rate limiter and bulkhead policies (#182) (6377620)
- **resilience:** add the circuit breaker policy (#181) (e9941a9)

### Features

- **resilience:** add RegistryConfig and parseRegistryConfig (#237) (be89032)
- **http:** add resilience filters with http-aware failure and retry predicates (#193) (2f61de1)
- **resilience:** add the policy registry, compose and pipeline (#188) (81a3780)

### Other changes

- **resilience:** add a usage guide, glossary terms and fix duplicate adr numbers (#239) (316707b)
- Require @vipengele/ts-core-common v0.3.0
