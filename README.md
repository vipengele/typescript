# vipengele/typescript

The TypeScript framework of the vipengele platform: runtime-agnostic libraries for the browser and
Node. The repo holds **projects**, each a self-contained pnpm workspace under `source/<project>/`.
Every package has its own version, and [toleo](https://github.com/pedromvgomes/toleo) releases it with
the packages that depend on it
([ADR-0049](docs/adr/0049-packages-are-released-by-toleo-each-on-its-own-version.md)). Its `CHANGELOG.md`
and its GitHub Release say what changed; versions up to 0.2.1 are in
[`docs/release-notes`](docs/release-notes).

| Project | Packages |
|---------|----------|
| [`source/core`](source/core) | [`@vipengele/ts`](source/core/packages/ts), [`@vipengele/ts-core-common`](source/core/packages/common), [`@vipengele/ts-core-redaction`](source/core/packages/redaction), [`@vipengele/ts-core-observability`](source/core/packages/observability), [`@vipengele/ts-core-resilience`](source/core/packages/resilience), [`@vipengele/ts-core-http`](source/core/packages/http), [`@vipengele/ts-core-auth`](source/core/packages/auth), [`@vipengele/ts-core-openapi-client`](source/core/packages/openapi-client) ([guide](docs/guides/openapi-client.md)), [`@vipengele/ts-core-config`](source/core/packages/config) ([guide](docs/guides/config.md)), [`@vipengele/ts-core-host`](source/core/packages/host) ([guide](docs/guides/host.md)), [`@vipengele/ts-core-jsonschema`](source/core/packages/jsonschema) ([guide](docs/guides/jsonschema.md)), [`@vipengele/ts-core-httpserver`](source/core/packages/httpserver) ([guide](docs/guides/httpserver.md), private) |

Packages publish to the public npm registry under the `@vipengele` scope, except those marked private.
They are ESM only and run in the browser and in Node 24+.

## Develop

Work happens inside a project's directory:

```sh
cd source/core
pnpm install
pnpm exec playwright install chromium   # once: the browser half of every suite
pnpm build
pnpm test                               # every suite, under Node and in Chromium
pnpm lint
```
