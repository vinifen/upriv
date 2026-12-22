# Git — agent cheat sheet

Read this **before** any commit, branch, or PR. Human spec: [`docs/gitflow/`](../docs/gitflow/README.md). Short rule: [`rules/git-workflow.md`](rules/git-workflow.md).

Do **not** commit, push, or open a PR unless the human asked.

---

## Author — hard rule

The **only** Git author/committer is the human identity Git would use on this clone.

**Lookup:** `git config user.name` / `git config user.email` (no `--local` / `--global`). That is local if set, otherwise global.

| Do | Do not |
|----|--------|
| `git commit` with **no** `--author` / `--trailer` | Run `git config` unless the human asked to change Git config |
| Use the **effective** identity (local, else global) | Add `Co-authored-by:`, `Made-with:`, `Generated-by:`, `Assisted-by:` for Cursor, Copilot, Claude, ChatGPT, Grok, Composer, or any model |
| Stop if **effective** name or email is empty — ask the human | Invent an identity; name an AI in subject, body, branch, or PR |
| **Verify after every commit** (author/committer + message) | Leave a commit that credits a tool or uses the wrong identity |

Wrong trailer: `Co-authored-by: Cursor <cursoragent@cursor.com>`  
Right: message only. Author and committer are the **effective** `user.name` / `user.email`.

---

## Branches

```text
main      production / tags only (GitHub's default branch)
develop   integration (PR target)
type/slug or type/<issue>/slug   from develop
release/<semver>                 from develop → merge main + develop
hotfix/<semver>-<slug>           from main    → merge main + develop
```

Never `cursor/…`, `claude/…`, `@ai/…`, or temporary `temp/` audit/review IDs in branch names. Never force-push `main` or `develop`.

---

## Commit message

English Conventional Commits, **no emoji** and **no special characters**:

```text
type(scope): imperative summary

Why this exists (1–2 sentences) when the subject is not enough.
```

**Subject** = the whole first line (`type(scope): summary` included). **Maximum 120 characters.** Prefer shorter. Lowercase after the colon, no trailing period. ASCII only — no emoji, no accented/decorative unicode. Punctuation only as the format needs it (`: ( ) - / !`). Extra detail goes in the body (no char cap).

**Types:** `feat` `fix` `docs` `style` `refactor` `perf` `test` `chore` `infra` `revert` `release` `hotfix`  
**Scopes (optional, one):** `core` `rpc` `daemon` `ffi` `desktop` `electron` `mobile` `shared` `docs` `ci`

```text
feat(core): persist vault list from the data folder
fix(desktop): clear gate applying after resolve timeout
docs: add contributing guide and github templates
```

Do not commit secrets, vault material, `.env`, `temp/`, `target/`, `node_modules/`, `dist/`. Commit `Cargo.lock` in the workspace. Never reference `temp/` files or temporary audit/review IDs (such as `P-01`, `F-04`) in commit messages or PR titles/bodies — describe the technical change directly.

### Procedure

1. Confirm **effective** identity: `git config user.name` and `git config user.email`. If either is empty, **stop**.
2. In parallel: `git status`, `git diff`, `git log -5 --oneline` (match this repo’s style).
3. Stage only the intended files.
4. HEREDOC; no `-i`, no `--no-verify`, no `--author`:

```bash
git commit -m "$(cat <<'EOF'
type(scope): summary

Why the change exists.

EOF
)"
```

5. **Always verify** after the commit:

```bash
git config user.name
git config user.email
git log -1 --format='author: %an <%ae>%ncommitter: %cn <%ce>%n%n%B'
```

Author and committer must equal the **effective** name and email. The message must not mention an AI, model, or editor. If the message has AI credit and you just created this unpushed commit: amend only to drop those lines. If identity is wrong: stop and tell the human.

---

## Pull requests

Only when asked. Base **`develop`**. Always pass `--base`: without it `gh pr create` goes to `main`, GitHub's default branch.

A PR into **`main`** publishes a version: open one only when the human says to launch. A `release/…` or `hotfix/…` branch name is not enough. Until then everything goes into `develop`, a new version number included.

| Into | Merge |
|------|--------|
| `develop` | **squash** — PR title becomes the commit subject |
| `main` | **merge commit** — do not squash |

Title: `type(scope): imperative summary` (same as commits; entire title ≤ 120 characters).

Body: answer the three questions of [`.github/pull_request_template.md`](../.github/pull_request_template.md), with none of its comments left in.

- **Why:** the reason, for someone who reads the history a year from now, in 1 to 3 sentences. `Fixes #N` if there is an issue.
- **What changed:** bullets on what behaves differently, not a file list.
- **Testing:** what you ran besides CI, and the result. Then what nobody has tested yet: a platform, a package, a manual step. Never write that something ran when it did not.

**No tool footer.** Forbidden in the title and body, even if the host appends it after `gh pr create`:

- `Made with Cursor`
- `Made with [Cursor](https://cursor.com)`
- `Co-authored-by:`
- `Made-with:` / `Generated-by:` / `Assisted-by:`

After `gh pr create` or `gh pr edit`, read the body. If any of those strings is present, `gh pr edit` them out and read the body again before returning the URL.

```bash
gh pr create --base develop --title "type(scope): summary" --body "$(cat <<'EOF'
## Why

The reason, in 1 to 3 sentences.

## What changed

- What behaves differently.

## Testing

- What ran besides CI, and the result.
- Not tested: what nobody has checked yet.
EOF
)"
```

Push `-u` if needed. Then `gh pr view --json body` and strip any `Made with Cursor` / `Made with [Cursor](https://cursor.com)` footer before returning the URL. Do not force-push `main`/`develop`.
