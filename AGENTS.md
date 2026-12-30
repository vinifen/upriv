# Upriv — Agent Instructions

All project context and rules live in [`.agent/`](.agent/README.md) as the single source of truth — edit files there, not here.

## Required reading

- **Project context:** [`.agent/AGENT.md`](.agent/AGENT.md) — product rules, repo layout, stack, commands, and PRD/SDD map.
- **Before any Git write:** [`.agent/GIT.md`](.agent/GIT.md) — human-only authorship, Conventional Commits, branch and PR rules.
- **Before vault I/O or crypto work:** [`.agent/SECURITY-PLAINTEXT.md`](.agent/SECURITY-PLAINTEXT.md) and [`.agent/SECURITY-CRYPTO.md`](.agent/SECURITY-CRYPTO.md).
- **Additional domain rules in `.agent/rules/`:** [`naming.md`](.agent/rules/naming.md), [`store-crypto.md`](.agent/rules/store-crypto.md), [`operation-durations.md`](.agent/rules/operation-durations.md), [`info-modals-sync.md`](.agent/rules/info-modals-sync.md), [`radio-choices.md`](.agent/rules/radio-choices.md), [`windows.md`](.agent/rules/windows.md), [`file-reading.md`](.agent/rules/file-reading.md).

## Always-on core rules

@[Greenfield](.agent/rules/greenfield.md)

@[Temp Workspace Isolation](.agent/rules/temp-workspace.md)

@[No Plaintext on Disk](.agent/rules/no-plaintext-on-disk.md)

@[Git Workflow](.agent/rules/git-workflow.md)
