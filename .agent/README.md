# `.agent/` — AI context for Upriv

| File | Purpose |
|------|---------|
| **[`AGENT.md`](AGENT.md)** | Full project context for coding agents (stack, rules, PRD/SDD map, commands) |
| **[`GIT.md`](GIT.md)** | Commits, branches, PRs, **human-only Git authorship** — read before any git write |
| **[`SECURITY-PLAINTEXT.md`](SECURITY-PLAINTEXT.md)** | **Ship blocker** — no durable plaintext on disk in `encrypted`; what not to port from `temp/` |
| **[`SECURITY-CRYPTO.md`](SECURITY-CRYPTO.md)** | Store crypto + rest layout — Argon2id + HKDF + XChaCha20-Poly1305; `.7z` export only; two storage modes (`encrypted` / `plain_text`) |
| **[`AGENTS.md`](../AGENTS.md)** (repo root) | The rules for every task, in full: check before you state, greenfield, `temp/` isolation, no plaintext on disk, Git |
| **[`rules/`](rules/)** | Rules by area: names (app, vault, system, settings), store crypto, operation durations, Info modals sync, radio choices, windows (when they close, keyboard, pickers, Delete vs Remove, menus), reading Upriv's own files |

**Each thing is written once**, in `AGENTS.md` or in `.agent/`. The files of each tool only point there:
- Codex, Cursor, and Antigravity send [`AGENTS.md`](../AGENTS.md) to the agent by themselves. Codex and Cursor never send the text of a file it links to, so what every agent must have from the first message is written in it.
- Claude Code: [`.claude/CLAUDE.md`](../.claude/CLAUDE.md) imports `AGENTS.md` and `AGENT.md`; `.claude/rules` is a symlink to `rules/`, so every rule there loads too
- Cursor: [`.cursor/rules/*.mdc`](../.cursor/rules/) points to each rule by area; [`.cursor/agents/upriv.md`](../.cursor/agents/upriv.md) and [`.codex/agents/upriv.toml`](../.codex/agents/upriv.toml) are the project's agents

Adding a rule:
- For every task: a short section in `AGENTS.md`, and nowhere else. Antigravity cuts the file at 24,000 bytes and Codex stops at 32 KiB, so keep it under 20,000 bytes (`wc -c AGENTS.md`).
- For one area: `rules/<name>.md`, a `.cursor/rules/<name>.mdc` stub, and its name in the list of `AGENTS.md`.

**Git (full spec, humans):** [`CONTRIBUTING.md`](../CONTRIBUTING.md) · [`docs/gitflow/`](../docs/gitflow/README.md)

**Canonical product specs** (prefer [SECURITY-CRYPTO.md](SECURITY-CRYPTO.md) over PRD/SDD for rest layout, modes, backups, and export):

- [`dev/docs/prd.md`](../dev/docs/prd.md) — Product Requirements Document  
- [`dev/docs/sdd.md`](../dev/docs/sdd.md) — Software Design Document  
