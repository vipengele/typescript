# Packages are released by toleo, each on its own version

Status: accepted. It replaces the release rules of
`0001-projects-release-together-at-one-version.md`, all of
`0009-a-cross-project-dependency-is-an-exact-pin-linked-locally.md`, and the location of the umbrella
in `0003-ts-umbrella-package-naming-exception.md`.

Every published package is released by [toleo](https://github.com/pedromvgomes/toleo).
`.toleo.yaml` lists each one as a module. `toleo release` works out the next versions from the
Conventional Commits, writes each package's `CHANGELOG.md` and version, and opens a release pull
request. Merging it is the release: `toleo.yml` builds, tags, publishes to npm and announces each
package, a package never before the siblings it depends on. The tag of a package is its directory and
version, `source/core/packages/common/v0.3.0`.

## The rules

- **toleo is the only release path.** Nobody pushes a tag, and there are no new release notes files: a
  package's history is its `CHANGELOG.md`, which its GitHub Release quotes. `docs/release-notes/` keeps
  the notes of the versions released together, 0.3.0 the last.
- **A sibling's release releases its dependents.** A dependency on a sibling is `workspace:*`, which
  pnpm packs as an exact pin, so `defaults.bump_on: all` gives every dependent a patch release. Without
  it a dependent on npm would keep pinning the old version.
- **No package depends on another project's.** toleo finds a dependency only between packages of one
  workspace. The umbrella `@vipengele/ts` was a project of its own, so toleo would have published it
  before the packages it pins and never released it after them. It is now
  `source/core/packages/ts`, a sibling like the others, and keeps its name.
- **Every package that is not private is listed.** `toleo-validate.yml` compares `.toleo.yaml` with
  the manifests on each release pull request.
- **The build holds no credentials.** `toleo-build.yml` runs third-party scripts and hands over
  `dist/`. `toleo-ship.yml` installs with `--ignore-scripts`, takes the manifest from the checkout and
  publishes through npm trusted publishing, with provenance, in the environment `npm-release`.
- **A trusted publisher names `toleo.yml`.** npm checks the file of the workflow that starts the run,
  not the reusable workflow that publishes.
- **The first toleo release starts every package at 0.3.0**, above the 0.2.1 the published ones hold.
  `bootstrap_sha` starts its changelog after the 0.2.1 release.

## Considered options

- **Keep one version for every package.** toleo has no groups of modules, so every release would have
  to force and set the version of each package by hand. What the shared version gave, a set of
  packages known to work together, the exact pins give already, and the umbrella is that set.
- **Keep the umbrella a project and teach toleo dependencies between workspaces.** The two projects
  held the same toolchain, and the split cost a second lockfile, a `link:` override per package and
  two CI actions that kept pins and overrides in step.
- **Keep the tag-triggered workflow.** A tag can be pushed on any commit, and the versions, pins and
  notes were prepared by hand.

## Consequences

- Packages drift apart in version. A consumer who installs several of them directly gets one copy of
  each sibling only when the exact pins agree, so the umbrella is the simple way to stay on one set.
- A change to `common` releases almost every package.
- The `biome`, `vitest.shared.ts` and lockfile of `source/ts` are gone.
