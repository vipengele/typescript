# Changelog

## v0.3.0 - 2026-12-30

### Features

- **httpserver:** run a server under a host on fastify and workers (#304) (43b308d)
- **httpserver:** run the same server on fastify (#303) (1249e9c)
- **httpserver:** authenticate callers and harden the server (#301) (649d260)
- **httpserver:** enforce request and response shapes (#299) (81bae0c)
- **jsonschema:** add the JSON Schema validator as a package of its own (#298) (9989fae)
- **httpserver:** judge values against the schemas of a document (#286) (acb0cf5)
- **httpserver:** run each health check once however many probes arrive (#289) (a12807b)
- **host:** run services under one host that owns configuration, logging and the root context (#287) (15d72e2)
- **httpserver:** serve a worker from an openapi document (#284) (4edbb96)

### Other changes

- Require @vipengele/ts-core-host v0.3.1
- Require @vipengele/ts-core-http v0.3.1
- Require @vipengele/ts-core-jsonschema v0.3.0
- Require @vipengele/ts-core-observability v0.3.1
