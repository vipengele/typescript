---
name: release
description: >-
  Use this skill when the user asks to release, publish, cut or tag a version of
  a package in this repo (e.g. "release ts-core-common", "cut a patch", "publish the
  packages"). Covers running `toleo release` (dry run first), reviewing and merging
  the release pull request, following the pipeline to npm, and adding a package
  name npm does not hold yet.
---

# Release

Every published package is released by toleo, on its own version (ADR-0049). A release is the merge of
the pull request `toleo release` opens. Never push a tag or create a GitHub Release by hand.

## 1 — Start from an up-to-date `main`

```bash
git switch main && git pull --ff-only origin main
git fetch --tags origin
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then git fetch --unshallow origin; fi
toleo status -v          # what each package would release, and the commits behind it
```

Check first that every package that would release is on npm already. One that is not needs the steps
of [A new package name](#a-new-package-name) before the release merges.

## 2 — Dry run

`toleo release --dry-run --yes` prints the versions, changelogs and manifest changes, and writes
nothing. A release of a package patches every package that depends on it (`bump_on: all`).

## 3 — Open the release pull request

On a terminal, `toleo release` asks for the packages, versions and notes. Without one, pass the
answers: `--yes` accepts every suggestion, `--bump source/core/packages/common=minor` sets a version,
`--skip <directory>` leaves a package out and `--notes <directory>=notes.md` replaces its generated
notes. Pass only versions the user approved.

A breaking change needs notes that say what a consumer has to do: name the old and the new spelling.

## 4 — Review and merge

Review the `CHANGELOG.md` sections, the versions and `.toleo/release.yaml`. Merging publishes, and a
published version cannot be replaced, so merge only on the user's say-so, onto an up-to-date base.

## 5 — Follow the pipeline

The merge starts `toleo.yml` on `main`: plan, then build, tag, ship (npm) and announce for each
package.

- **A build fails:** that package has no tag. Fix it on `main` and run this skill again.
- **A later stage fails:** the tag exists with a draft Release. Remove the cause, then dispatch
  `toleo` from the Actions tab on `main`. It finishes every unfinished version, and a version npm
  already holds is skipped.
- **npm answers 404 or 403 to the publish:** the package's trusted publisher is missing, expired or
  names another workflow. See below.

Do not merge a second release pull request before the first one's pipeline has finished.

## 6 — Verify

```bash
npm view @vipengele/ts-core-common version dist-tags
gh release view source/core/packages/common/v<version>
```

## A new package name

npm enrols a trusted publisher only on a name it already holds, so a person with publish rights on
the `@vipengele` scope creates the name once, by hand. A published name and version are permanent:
ask the user to run these, and never run them for the user unasked.

1. Publish a `0.0.0` placeholder: a directory with nothing but a `package.json` holding the `name`,
   the `version`, the `repository` of the real package and `"publishConfig": {"access": "public"}`,
   published with `npm publish --access public`.
2. Enrol the publisher, with npm 11.15 or later:

   ```bash
   npm trust github @vipengele/<package> --repo vipengele/typescript --file toleo.yml --env npm-release --allow-publish --yes
   ```

   The file is `toleo.yml`, the workflow that starts the run, not `toleo-ship.yml`.
3. Add the package to `.toleo.yaml` and run `toleo repo sync`.

A publisher that has not published within two days of being enrolled expires, so enrol it right before
the release.
