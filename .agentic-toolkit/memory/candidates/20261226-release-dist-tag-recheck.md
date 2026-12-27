---
about: "Stale notes re-checked: project-wide previous dist-tag, umbrella named re-exports, dependencies-only cross-project edge, dist-only resolution and tsup-before-tsc still hold"
saw:
  - .github/workflows/release.yml
  - source/ts/packages/ts/src/index.ts
  - .lydite/components.yml
  - .agentic-toolkit/definitions/skills/release/SKILL.md
targets: release-previous-dist-tag-is-sticky-per-project
verdict: still-true
---
`release.yml` publish job: `dist_tag=latest` once per project, set to `previous` inside the name loop, never reset.
Also still true: `umbrella-reexports-names-individually` (its anchor `agentic/vipengele-typescript.md` is missing);
`cross-project-dependency-is-dependencies-field-only` (release skill now at
`.agentic-toolkit/definitions/skills/release/SKILL.md`, step 3 reads `.dependencies`);
`workspace-deps-resolve-through-dist-only` (`core-auth` also has a hand-written lydite block);
`build-runs-tsup-before-tsc` (auth and http build scripts are `tsup && tsc`).
Also `vipengele-errors-never-set-name`: no `.name` in either source file; the tests at `:168,187` pin `"Error"`.
