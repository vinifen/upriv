# Local `temp/` workspace — never link into tracked code

`temp/` (at repo root and `dev/temp/`, both listed in `.gitignore`) is a **local-only scratch directory** that is **never committed or pushed to GitHub**.

## What belongs in `temp/`

- Security audits, code reviews, checklists, and triage reports.
- Supporting helper scripts, throwaway prototypes, benchmarks, and experiment outputs.
- Temporary notes and optional local reference snapshots (such as an older `temp/upriv/` tree).

## Hard rules — strict isolation

Tracked files in the repository (`dev/`, `docs/`, `.github/`, code, tests, configs, commits, branches, PRs) must stand completely on their own as if `temp/` did not exist.

1. **Never reference `temp/` paths or files** from tracked source code, comments, docstrings, tests, build scripts, or product docs (`dev/docs/`). Only AI workflow docs under `.agent/` (and `CONTRIBUTING.md`) describe what `temp/` is.
2. **Never put temporary audit, review, or triage IDs** (for example `P-01`, `P-23b`, `F-04`, `H-A1`, `Audit 1`, `Triage M1`) in source code, comments, test names, permanent docs, branch names, commit messages, or PR titles/bodies. Explain the concrete invariant, threat, or behavior directly in plain technical terms.
3. **Never import, execute, or depend on files inside `temp/`** from any build, test, script, or app code.
4. **Never copy-paste code from `temp/`** into `dev/` as-is; any idea taken from scratch code or a local snapshot must be rewritten cleanly to match the active architecture, [`greenfield.md`](greenfield.md), and [`no-plaintext-on-disk.md`](no-plaintext-on-disk.md).
