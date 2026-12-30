# `.agent/` — AI context for Upriv

| File | Purpose |
|------|---------|
| **[`AGENT.md`](AGENT.md)** | Full project context for coding agents (stack, rules, PRD/SDD map, commands) |
| **[`GIT.md`](GIT.md)** | Commits, branches, PRs, **human-only Git authorship** — read before any git write |
| **[`SECURITY-PLAINTEXT.md`](SECURITY-PLAINTEXT.md)** | **Ship blocker** — no durable plaintext on disk in `encrypted`; what not to port from `temp/` |
| **[`SECURITY-CRYPTO.md`](SECURITY-CRYPTO.md)** | Store crypto + rest layout — Argon2id + HKDF + XChaCha20-Poly1305; `.7z` export only; two storage modes (`encrypted` / `plain_text`) |
| **[`rules/`](rules/)** | Always-on short rules: greenfield (no legacy, no dead code), names (app, vault, system, settings), `temp/` isolation (never link `temp/` or audit IDs in tracked code), no plaintext on disk, store crypto, operation durations, Info modals sync, radio choices, windows (when they close, keyboard, pickers, Delete vs Remove, menus), reading Upriv's own files, Git |

**Single source of truth.** Tool entry points only point here — edit `.agent/`, never them:
- Antigravity / generic agents: [`AGENTS.md`](../AGENTS.md) at repo root points here and includes the core always-on rules
- Claude Code: [`.claude/CLAUDE.md`](../.claude/CLAUDE.md) imports `AGENT.md`; `.claude/rules` is a symlink to `rules/`, so every rule loads automatically
- Cursor: [`.cursor/rules/*.mdc`](../.cursor/rules/) (frontmatter + `@` reference) and [`.cursor/agents/upriv.md`](../.cursor/agents/upriv.md)

Adding a rule: create `rules/<name>.md` (Claude Code picks it up) and add a `.cursor/rules/<name>.mdc` stub for Cursor.

**Git (full spec, humans):** [`CONTRIBUTING.md`](../CONTRIBUTING.md) · [`docs/gitflow/`](../docs/gitflow/README.md)

**Canonical product specs** (prefer [SECURITY-CRYPTO.md](SECURITY-CRYPTO.md) over PRD/SDD for rest layout, modes, backups, and export):

- [`dev/docs/prd.md`](../dev/docs/prd.md) — Product Requirements Document  
- [`dev/docs/sdd.md`](../dev/docs/sdd.md) — Software Design Document  
