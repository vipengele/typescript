---
about: "a new source/core package is picked up by globs in release.yml and changed-projects, but lydite, docs and agent context are hand-registered"
saw:
  - .github/workflows/release.yml
  - .lydite/components.yml
  - .agentic-toolkit/repo.md
  - README.md
  - docs/ARCHITECTURE.md
  - source/core/pnpm-workspace.yaml
---

Read from `git show --stat 19fee14` (auth) and `fdd953a` (openapi-client).

No edit needed: `release.yml` globs `source/*/packages/*/package.json` for publish order and lists packages with `pnpm list`; `changed-projects` globs the same.

Hand edits: a `.lydite/components.yml` component with build `setup` steps; per-package `turbo.json` when a test reads its own `dist/`; root `README.md` package table; `docs/ARCHITECTURE.md` (mermaid, table, third-party dependency sentence, invariants); `.agentic-toolkit/repo.md`; `docs/THREAT_MODEL.md` input rows; `docs/guides/`; `CONTEXT.md`; `source/core/pnpm-lock.yaml`. Umbrella re-export (when wanted) adds `source/ts` package.json pin, `pnpm-workspace.yaml` link, index, test, README, lockfile.

Neither commit touched `docs/release-notes/`, and `v0.3.0.md` (untagged) names neither package. A new npm name needs a manual `0.0.0` publish before trusted publishing (`.agentic-toolkit/definitions/skills/release/SKILL.md`, "When a package name is new").
