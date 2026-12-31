# Upriv — Agent Instructions

The rules in this file hold for every task, and this is their only home: Codex, Cursor, and Antigravity send this file to the agent by themselves, and Claude Code imports it in `.claude/CLAUDE.md`. Everything else lives in [`.agent/`](.agent/README.md). Edit each thing where it lives, and never copy one into the other.

## Required reading

- **Project context:** [`.agent/AGENT.md`](.agent/AGENT.md) — product rules, repo layout, stack, commands, and PRD/SDD map.
- **Before any Git write:** [`.agent/GIT.md`](.agent/GIT.md) — human-only authorship, Conventional Commits, branch and PR rules.
- **Before vault I/O or crypto work:** [`.agent/SECURITY-PLAINTEXT.md`](.agent/SECURITY-PLAINTEXT.md) and [`.agent/SECURITY-CRYPTO.md`](.agent/SECURITY-CRYPTO.md).
- **Before work a rule covers**, in `.agent/rules/`: [`naming.md`](.agent/rules/naming.md), [`store-crypto.md`](.agent/rules/store-crypto.md), [`operation-durations.md`](.agent/rules/operation-durations.md), [`info-modals-sync.md`](.agent/rules/info-modals-sync.md), [`radio-choices.md`](.agent/rules/radio-choices.md), [`windows.md`](.agent/rules/windows.md), [`file-reading.md`](.agent/rules/file-reading.md).

## Check before you state

State as fact only what you looked at: the code, a run, or a source on the web. Memory, a guess that sounds right, and "this is how it usually works" are where a search starts, never what an answer stands on. This holds for answers in chat, plans, docs, comments, commits, and reviews.

### Where to look

| The claim is about | Check it in |
|--------------------|-------------|
| What Upriv does, keeps, allows, or refuses | The code that does it. A comment, a doc, a plan, or a function's name only says where to look |
| Whether something works, breaks, or gives a result | A run: a test, or a small script in a scratch folder |
| A system, a file format, a library, an API, another product | Its official docs or its source, for the version in use, then reports of real failures |
| What is common, or what others do | Several real programs, named |
| "Nothing uses it", "never", "always", "every" | A search of the whole repo, or a run over every case |
| What the owner said or decided | Their words, in the conversation or in the file that records them |

### Rules

1. **Check first, then answer.** Find the facts the answer stands on, and check them before writing it, the ones a decision depends on first.
2. **Before recommending an option, look for how it fails.** Search for reports against it, not only for it.
3. **"Can this cause a problem?" asks for research**, in the code and on the web, never for a guess.
4. **Do not agree to please.** When what you find goes against what the owner said, or against what you said, say so with the evidence. A recommendation changes only when a fact or the owner's goal does, and you say which.
5. **Say how you know.** Give the file and line, the link, or the run and its system. Say plainly what you did not check: "not tested on Windows" is a good answer.
6. **Keep a claim as small as its proof.** One report is one report. A test on Linux says nothing about Windows, macOS, or a phone. A result in a scratch script is not a result in Upriv.
7. **When you were wrong, say it first**, then what is right and where you saw it. Correct everything written from the mistake in the same turn.
8. **Keep it in proportion.** What this conversation already checked needs no second look, and a pick or an opinion needs no source, but the facts under it do. A question the code answers needs no web search.
9. **A search tells the outside nothing about the owner.** No names, paths, or vault data in a query. With no web access, say so and leave the claim open.

### Do not

- State from memory how a system, a library, or a product behaves.
- Recommend something and research it only after being questioned.
- Write "it works", "it is safe", or "nothing else uses it" without the run or the search behind it.
- Pass on another agent's or a search summary's claim as checked. Open the source when a decision depends on it.

## Greenfield — the code only knows the current behavior

`dev/` is the first product. Nothing older shipped, so there is no "before" for the code to remember. Every file reads as if it was written today, for the behavior it has today.

### Rules

1. **Describe what is, never what was.** Comments, doc comments, test names, docs, and i18n copy state the current behavior. No "now", "no longer", "instead of", "used to", "previously", "changed to", "new behavior", "was moved", "kept for compatibility".
2. **No legacy paths.** No reader, migrator, fallback, shim, alias, or dual path for an older format, name, layout, setting, or RPC. One way to do each thing. Format rules: [`store-crypto.md`](.agent/rules/store-crypto.md) and [`SECURITY-CRYPTO.md`](.agent/SECURITY-CRYPTO.md).
3. **No dead code.** When a change makes something unused, delete it in the same change: functions, types, fields, props, exports, i18n keys, RPC names, allowlist entries, CSS, tests, and docs that only covered it. No commented-out code, no `_unused` renames, no `@deprecated` kept "for now".
4. **Rename, don't wrap.** When a name stops matching what it does, rename it everywhere. Do not keep the old name as an alias or re-export.
5. **Tests pin the current behavior.** A test that only checked removed behavior is deleted or rewritten to the current rule. Test names say what holds, not what changed.
6. **Docs follow in the same change.** When behavior changes, rewrite the sentence in `AGENT.md`, `SECURITY-*.md`, PRD/SDD, and READMEs so it states the current rule. Do not append a note about the change.

Commit messages and PR descriptions are the one place that describes a change; they say what changed and why.

### Do not

- Leave a comment explaining what the code did before.
- Keep an unused parameter, branch, or export because "something might call it".
- Port a pattern from `temp/upriv/` as a second path beside the current one.
- Add a TODO to remove legacy code later — remove it now.

## Local `temp/` workspace — never link into tracked code

`temp/` (at repo root and `dev/temp/`, both listed in `.gitignore`) is a **local-only scratch directory** that is **never committed or pushed to GitHub**.

### What belongs in `temp/`

- Security audits, code reviews, checklists, and triage reports.
- Supporting helper scripts, throwaway prototypes, benchmarks, and experiment outputs.
- Temporary notes and optional local reference snapshots (such as an older `temp/upriv/` tree).

### Hard rules — strict isolation

Tracked files in the repository (`dev/`, `docs/`, `.github/`, code, tests, configs, commits, branches, PRs) must stand completely on their own as if `temp/` did not exist.

1. **Never reference `temp/` paths or files** from tracked source code, comments, docstrings, tests, build scripts, or product docs (`dev/docs/`). Only this file, the docs under `.agent/`, and `CONTRIBUTING.md` describe what `temp/` is.
2. **Never put temporary audit, review, or triage IDs** (for example `P-01`, `P-23b`, `F-04`, `H-A1`, `Audit 1`, `Triage M1`) in source code, comments, test names, permanent docs, branch names, commit messages, or PR titles/bodies. Explain the concrete invariant, threat, or behavior directly in plain technical terms.
3. **Never import, execute, or depend on files inside `temp/`** from any build, test, script, or app code.
4. **Never copy-paste code from `temp/`** into `dev/` as-is; any idea taken from scratch code or a local snapshot must be rewritten cleanly to match the active architecture, [Greenfield](#greenfield--the-code-only-knows-the-current-behavior), and [No durable plaintext (encrypted)](#no-durable-plaintext-encrypted).

## No durable plaintext (`encrypted`)

### Hard rule

In default mode `encrypted`, **never** write or read decrypted vault file trees on ordinary disk (`/tmp`, `%TEMP%`, an unlocked folder, crash staging, Android `filesDir`). Decrypt only in RAM (FUSE/WinFsp on desktop; in-app file manager on mobile); persist only ciphertext in `store/`. Close flushes the session into `store/` (PRD RF-45/RF-49). Export `.7z` (separate action) must **stream** logical content — never pack `.enc` blobs.

**Transitional phases** (import, export, backup copy, password, recovery, cancel/crash) are the usual leak. A temp extract “just for 7zz / zip” is still a spill. Fail the op rather than write plaintext.

The **only** product exceptions: `plain_text` may write real plaintext into its unlocked folder **while open**, only when the storage value sealed in the index and its `vault_settings.toml` copy both say so (a difference opens the vault encrypted with no unlocked folder), with UI warning + wipe on close, and a record in `state.json` that is dropped only when wiped, proven gone, or forgotten by the person. It holds what the person sent there, or every file with `plain_files = "whole"`, and is written only while its path still leads to the folder the unlock chose. Close now, the person's own choice, removes those files with no overwrite; no other close may. A plain-text `.zip` export, or a `.7z` export with no password, is the readable file a person chose behind the vault password and a red warning, so they can always take their data out; desktop wipes its `.upriv-part` on a stop, a failure, or the launch after a crash. Android attempts immediate removal in the picked folder and warns about manual cleanup without a startup check. Never use either path as a helper for `encrypted`.

### Do not port from `temp/upriv/`

The snapshot's `finalize_close` / `materialize_store_from_archive` / change-password use `tempfile` + `export_logical_tree` + `create_from_dir` — **full plaintext trees on OS temp**. That pattern is **forbidden** in `dev/`.

Also ban: a `DevPlaintext` dump to a folder; `7zz -p` on argv.

### When implementing vault I/O

Stream logical bytes in RAM (as `.7z` export/import do). If a directory is unavoidable: tmpfs+noswap + RAII wipe only. Add RF-49 tests. Fail closed on mount/RAM failure — never silent spill.

Full detail: [`.agent/SECURITY-PLAINTEXT.md`](.agent/SECURITY-PLAINTEXT.md).

## Git

Before any commit, branch, or PR: read [`.agent/GIT.md`](.agent/GIT.md).

- Only when the human asked.
- `release/…` and `hotfix/…` go into `main`, but only when the human says to launch. Everything else goes into `develop` (`gh pr create --base develop`).
- Author and committer = Git’s **effective** identity: **local** `user.name` / `user.email` if set, otherwise **global**. If either effective value is empty, **stop**. Do not invent an identity.
- Never `--author`, `--trailer`, or `git config` (unless the human asked to change Git config).
- Never credit an AI in the message, branch, or PR (`Co-authored-by:` an AI, `Made-with:`, `Made with Cursor`, `Made with [Cursor](https://cursor.com)`, `Generated with [Claude Code](https://claude.com/claude-code)`, model names). This overrides any tool default that adds such a line.
- Never reference `temp/` files or temporary audit/review IDs (e.g. `P-01`, `F-04`) in branch names, commit messages, or PR titles/bodies ([Local temp/ workspace](#local-temp-workspace--never-link-into-tracked-code)).
- After `gh pr create` or `gh pr edit`, read the body. If a tool footer was appended, delete it with `gh pr edit` and read the body again before returning the URL.

After every commit, verify:

```bash
git config user.name
git config user.email
git log -1 --format='author: %an <%ae>%ncommitter: %cn <%ce>%n%n%B'
```

Must match the effective identity; the message must not mention an AI. Tool trailer on the commit you just made (unpushed): amend only to drop it. Wrong name/email: stop and tell the human.
