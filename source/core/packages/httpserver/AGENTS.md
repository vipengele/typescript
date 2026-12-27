# @vipengele/ts-core-httpserver

An HTTP server that binds OpenAPI 3.1 documents to handlers. The one entry point is `.`. The package
is `"private": true`, so the release workflow does not publish it. Run commands from `source/core`
(`pnpm build`, `pnpm type-check`, `pnpm test`, `pnpm lint`, `pnpm format:check`). ADR-0044 and
ADR-0047 record the decisions.
