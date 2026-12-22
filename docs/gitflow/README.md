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
| Default branch | `develop` |
| Production | `main` (tags `vMAJOR.MINOR.PATCH`) |
| Working branch | `type/slug` or `type/<issue>/slug` |
| Commit subject | `type(scope): imperative summary` — entire first line ≤ **120** chars; no emoji, no special characters (ASCII) |
| Commit author | Git `user.name` / `user.email`: **local if set, else global** — never an AI as author or co-author |
| PR into `develop` | squash |
| PR into `main` | `release/…` and `hotfix/…`, only when the maintainer says to launch; merge commit (no squash) |
| Language | English |

**Types:** `feat` `fix` `docs` `style` `refactor` `perf` `test` `chore` `infra` `revert` `release` `hotfix`

**Scopes (optional, pick one primary):** `core` `rpc` `daemon` `ffi` `desktop` `electron` `mobile` `shared` `docs` `ci`

## Versioning

Released artifacts use [SemVer 2.0.0](https://semver.org/): `MAJOR.MINOR.PATCH` for stable releases, and dot-separated numeric pre-release identifiers before a release (`1.0.0-beta.1`, `1.0.0-beta.2`, `1.0.0-rc.1`, then `1.0.0`).

- Always separate the pre-release label and counter with a dot (`-beta.1`, `-beta.2`, `-beta.10` — never `-beta1`), so tools compare the counter numerically (`beta.10 > beta.2`) rather than alphabetically.
- Official precedence: `0.2.2-beta < 1.0.0-beta.1 < 1.0.0-beta.2 < 1.0.0-rc.1 < 1.0.0 < 1.1.0 < 2.0.0-beta.1 < 2.0.0`. Do not publish a higher major pre-release (e.g. `2.0.0-beta`) before `1.0.0`, as SemVer and package managers treat `2.0.0-beta` as newer than `1.0.0`.
- Until `1.0.0` stable ships, pre-releases (`0.x`, `1.0.0-beta.N`) may introduce breaking `.upriv/` format changes with no legacy migration path (migrate via Export/Import). After `1.0.0`, bump **major** for breaking changes, **minor** for backward-compatible features, and **patch** for fixes.
- Git tags mirror `VERSION` with a `v` prefix (e.g. `v1.0.0-beta.1`, `v1.0.0-rc.1`, `v1.0.0`) and mark pre-releases as **Pre-release** on GitHub Releases.

The number lives in the repository-root **`VERSION`** file. After changing it, run `npm run sync-version --prefix dev` (and bump Android `expo.android.versionCode` in `dev/apps/mobile/app.json` on mobile releases).

Release branches: `release/1.0.0-beta.1`, `release/1.0.0` (dots, not underscores). Older names such as `release/0_0_1-beta` are historical.

Hotfix that ships a patch: `hotfix/1.0.1-mount-hang`.

## Clone identity

Commits use Git’s **effective** identity (local if set, otherwise your global `user.name` / `user.email`). Optional: pin this clone so it does not follow another machine’s global config (do this yourself; agents must never run `git config`):

```bash
git config --local user.name "Your Name"
git config --local user.email "you@example.com"
```

Details: [COMMITS.md](COMMITS.md).
