# Upriv GitFlow

This is the Git workflow for **this** repository. It is GitFlow-shaped (`main` + `develop` + short-lived working branches), with one convention for everyone: maintainer, future contributors, and coding agents.

It is adapted from [vinifen/gitflow-documentation](https://github.com/vinifen/gitflow-documentation) (MIT). There is **no** full/simple split here — Upriv uses a single profile.

| Audience | Start here |
|----------|------------|
| Humans (bug report, first PR) | [`CONTRIBUTING.md`](../../CONTRIBUTING.md) |
| Branches | [BRANCHES.md](BRANCHES.md) |
| Commits (including **author identity**) | [COMMITS.md](COMMITS.md) |
| Pull requests | [PULL-REQUESTS.md](PULL-REQUESTS.md) |
| Issues | [ISSUES.md](ISSUES.md) |
| Labels | [LABELS.md](LABELS.md) |
| Coding agents | [`.agent/GIT.md`](../../.agent/GIT.md) |

## Why this shape

Upriv is a **security-sensitive** desktop/mobile vault manager. History should be readable, issues should be easy to file, and PRs should be reviewable — even while only one person is shipping code.

- **Not GitHub Flow-only:** release and hotfix paths stay explicit (`main` is what users run; `develop` is where work lands).
- **Not heavy GitFlow:** no `@user/` branch prefix, no commit emoji or special characters, no time-spent fields, no required issue for every private chore.
- **Public-ready:** bug/suggestion templates, squash into `develop`, merge commits into `main`.

## Topology

```text
main      ── production / tagged releases only (GitHub default)
develop   ── integration branch, the base of everyday PRs
│
├── feat|fix|docs|… /<issue>/<slug>   from develop → PR → squash into develop
├── release/<semver>                  from develop → merge into main and develop
└── hotfix/<semver>-<slug>            from main    → merge into main and develop
```

```mermaid
flowchart LR
  feat["feat / fix / docs / …"] -->|squash PR| develop
  develop --> release["release / semver"]
  release -->|merge commit| main
  release -->|merge back| develop
  main --> hotfix["hotfix / semver-slug"]
  hotfix -->|merge commit| main
  hotfix -->|merge back| develop
```

## Conventions (one page)

| Topic | Upriv rule |
|-------|------------|
| Default branch | `main` on GitHub. Everyday work and PRs go to `develop` |
| Production | `main` (tags `vMAJOR.MINOR.PATCH`, with `-beta.N` / `-rc.N` on a pre-release) |
| Working branch | `type/slug` or `type/<issue>/slug` |
| Commit subject | `type(scope): imperative summary` — entire first line ≤ **120** chars; no emoji, no special characters (ASCII) |
| Commit author | Git `user.name` / `user.email`: **local if set, else global** — never an AI as author or co-author |
| PR into `develop` | squash |
| PR into `main` | `release/…` and `hotfix/…`, only when the maintainer says to launch; merge commit (no squash) |
| Language | English |

**Types:** `feat` `fix` `docs` `style` `refactor` `perf` `test` `chore` `infra` `revert` `release` `hotfix`

**Scopes (optional, pick one primary):** `core` `rpc` `daemon` `ffi` `desktop` `electron` `mobile` `shared` `docs` `ci`

## Versioning

Released artifacts use [SemVer 2.0.0](https://semver.org/): `MAJOR.MINOR.PATCH` for a release, and a label with a numeric counter for the pre-releases that lead to it (`0.1.0-beta.1`, `0.1.0-beta.2`, then `0.1.0`).

| What is published | Before `1.0.0` | From `1.0.0` on |
|-------------------|----------------|-----------------|
| Another try at a version that is not out yet | `0.1.0-beta.1` → `0.1.0-beta.2` | `1.1.0-beta.1` → `1.1.0-beta.2` |
| That version, once its last beta held up | `0.1.0-beta.2` → `0.1.0` | `1.1.0-beta.2` → `1.1.0` |
| Only fixes to a released version | `0.1.0` → `0.1.1` | `1.1.0` → `1.1.1` |
| New features | `0.1.1` → `0.2.0-beta.1` | `1.1.1` → `1.2.0-beta.1` |
| A break in compatibility | `0.2.0` → `0.3.0-beta.1` | `1.2.0` → `2.0.0-beta.1` |

- Always separate the pre-release label and counter with a dot (`-beta.1`, `-beta.2`, `-beta.10` — never `-beta1`), so tools compare the counter numerically (`beta.10 > beta.2`) rather than alphabetically.
- Official precedence: `0.1.0-beta.1 < 0.1.0-beta.2 < 0.1.0 < 0.1.1 < 0.2.0-beta.1 < 0.2.0 < 1.0.0-rc.1 < 1.0.0`. Published numbers only go up: do not publish a pre-release of a higher version (e.g. `0.2.0-beta.1`) before the one in preparation (`0.1.0`) is out, as SemVer and package managers treat it as newer.
- Before `1.0.0`, a new version may break the `.upriv/` format with no migration path. People move their vaults across with a portable `.7z` or a plain-text `.zip`; a `.zip` of `store/` and a backup keep the format they were written in.
- `1.0.0` is a promise of stability, not a number of features: the vault format is frozen, so every later version opens the vaults it makes; real use has gone without data loss; and no serious bug is open on the platforms offered. A platform added later is a minor version.
- Git tags mirror `VERSION` with a `v` prefix (e.g. `v0.1.0-beta.1`, `v0.1.0`), one for each published version. A published tag never moves, and its files are never replaced or removed: a fix is the next version, and an older version stays there for whoever still needs it to open a vault. Mark pre-releases as **Pre-release** on GitHub Releases.

The number lives in the repository-root **`VERSION`** file. After changing it, run `npm run sync-version --prefix dev`, which sets the manifests and, in `dev/apps/mobile/app.json`, the `expo.android.versionCode` computed from it (`dev/scripts/android-version-code.mjs`): it rises with the version, for a pre-release named `alpha.N`, `beta.N`, or `rc.N` with N up to 29, and a minor and a patch up to 99. The lockfiles take it from `cargo update --workspace --offline` in `dev/` and `npm install --package-lock-only --ignore-scripts` in `dev/apps/{shared,desktop,electron,mobile}` (release builds use `--locked` and stop on an old `Cargo.lock`). The table in the root `README.md` and the fallback in `dev/apps/mobile/src/lib/appVersion.ts` take it by hand.

Release branches: `release/0.1.0-beta.1`, `release/0.1.0` (dots, not underscores).

Hotfix that ships a patch: `hotfix/0.1.1-mount-hang`.

## Clone identity

Commits use Git’s **effective** identity (local if set, otherwise your global `user.name` / `user.email`). Optional: pin this clone so it does not follow another machine’s global config (do this yourself; agents must never run `git config`):

```bash
git config --local user.name "Your Name"
git config --local user.email "you@example.com"
```

Details: [COMMITS.md](COMMITS.md).
