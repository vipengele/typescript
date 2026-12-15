---
about: "@vipengele/ts depends on ts-core-http and ts-core-resilience, so the umbrella cannot publish while ts-core-http has no npm release; a brand-new package name needs a one-time manual first publish"
saw:
  - source/core/packages/http/package.json
  - source/ts/packages/ts/package.json
  - source/ts/pnpm-workspace.yaml
  - docs/adr/0036-umbrella-re-exports-the-http-and-resilience-roots.md
---

`git ls-tree -r v0.2.1 --name-only | grep -c packages/http/` -> 0, and the http package.json says
0.2.1 (the release skill bumps it), so the first release containing http is the next tag. Its
release notes must cover everything since v0.2.1 (`git log v0.2.1..HEAD`), because `release.yml`
refuses to publish without `docs/release-notes/<tag>.md`.

`source/ts/packages/ts/package.json` pins `@vipengele/ts-core-http` and `@vipengele/ts-core-resilience`
at 0.2.1, each with a `link:` override in `source/ts/pnpm-workspace.yaml` (ADR-0009), and
`src/index.ts` re-exports both package roots by name (ADR-0036). A brand-new package name needs a
one-time manual publish before a trusted publisher can be enrolled, so `@vipengele/ts-core-http` must
be published by hand before the umbrella's release can publish. The re-export list is not checked for
completeness: `index.test.ts` asserts every value the roots export today is the umbrella's, so a
removal fails, an addition does not. See [[umbrella-reexports-names-individually]].
