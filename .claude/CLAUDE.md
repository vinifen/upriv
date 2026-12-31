# Upriv

All agent context lives in `AGENTS.md` (the rules for every task) and `.agent/` (everything else), shared with the other agents — edit there, not here. Index: `.agent/README.md`.
Read `.agent/GIT.md` before any git write, and `.agent/SECURITY-*.md` before vault I/O or crypto work.
Rules in `.agent/rules/` load automatically through the `.claude/rules` symlink.

Opened in a subfolder such as `dev/`, Claude Code loads this file alone. When the text of `AGENTS.md` is not in your context, read `AGENTS.md` and `.agent/AGENT.md` at the root of the repository before anything else, and the rule of an area before you work on it.

@../AGENTS.md

@../.agent/AGENT.md
