<!-- last-stack:generated-evidence:start (managed by last-stack setup; edits inside are overwritten) -->
## Keep raw output outside Git (Tom, 2026-10-23)

- Do not commit raw logs, samples, request/reply dumps, generated receipts, or compressed copies.
- Use the CI summary and artifacts as the validation record. Link the run in the PR.
- Do not create a separate report or `artifact.json` for routine CI. This rule replaces older proof-file requirements.
- Keep useful source scripts and durable design conclusions in Git. Optional evidence files have a cap of 10 files and 100,000 bytes per PR.
- CI keeps raw output in the runner's temporary directory. Other output uses a unique directory outside Git. Use `LAST_STACK_EVIDENCE_ROOT`, or `${XDG_STATE_HOME:-$HOME/.local/state}/last-stack/artifacts/<repo>/`.
- CI records the source revision, download URL, checksum, and expiration. Archive selected results when long retention is necessary.
- Keep secrets out of all output. Verify retained output before cleanup.
- Keep the required `generated-evidence` check and output ignores. Do not evade the check. Product-data exceptions require an exact path and reason in the accepted base policy.

Policy: https://github.com/EdgeVector/.github/tree/main/generated-evidence.
<!-- last-stack:generated-evidence:end -->

<!-- last-stack:no-tests:start -->
## No tests or test coverage requirements (Tom, 2026-10-09)

Situation: `no-tests-all-repos-20261009`.
Decision: `decision-2026-10-09-retire-all-tests-and-test-coverage`.

- Do not write, add, run, restore, or require tests.
- Remove tests and test coverage requirements from CI and all linters.
- Remove earlier test requirements from agent rules, skills, and routines when found.
- This rule supersedes fixture-test, mutation-probe, coverage, and test-gate rules.
- Keep product code and non-test build, format, lint, secret, and deployment checks.
<!-- last-stack:no-tests:end -->

## Schema-owned values and fields marked as alternate keys (Tom, 2026-10-29/30, 2026-11-30)

One schema owns its records and values. A field marked as an alternate key gives a read by that
field; LastDB computes the entries in the write's transaction, so the app names no key and sends
no key value and no `alternates`. Canonical field reuse supplies definitions, not shared record values.
Preserve key order, range bounds, complete membership, primary mutation keys, and batch requests.
Use CI for the latency comparison. Source work does not authorize a primary data change.
Kanban is a restricted app: it uses only `/v1/read` and `/v1/write` over the socket in
`LASTDB_SOCKET_PATH`, declares no schema, and builds no socket path.

# AGENTS.md — developing kanban itself

Canonical build/run/PR commands for this repo. `CLAUDE.md` is a symlink to
this file (shared by Claude Code, Cursor, Codex, …). For *using* kanban
(install, command catalog, MCP setup) see `README.md`.

Ask the brain for anything project-specific — it's consolidated; this doc stays
commands-only:

```bash
brain get projects-fkanban             # orientation, architecture, history,
                                       #   CLI/MCP-only form-factor (no GUI — settled)
brain get concepts-fkanban-cli-gotchas # worktree node_modules, --body replaces,
                                       #   schemas published once out-of-band
brain ask "<question about kanban>"
```

## Self-improvement papercuts

Follow Tom's standing preference:

```bash
brain get preference-always-file-papercuts-for-self-improvement
```

When a tool, workflow, runbook, connector, repo setup, CLI, CI, LastDB path, or
agent instruction creates avoidable friction while working on kanban, record it
instead of letting it vanish in chat. Put durable evidence and rationale in
Brain, and create or update a matching kanban card when the issue is
actionable. Prefer dedupe/update over duplicate records. Do this
opportunistically, unless filing it would materially derail urgent user work.

List paths read schema-owned records through fields marked as alternate keys. Fetch the body by primary key before a body change.
Do not write back a preview or a record whose body was omitted.

## Build / typecheck

The tests are deleted (Tom, 2026-10-09). The gate runs the app boundary check, the
manifest check, typecheck, and a bundle compile of the CLI and MCP entrypoints.

```bash
bun install            # worktrees start with NO node_modules — do this FIRST
bun run typecheck      # tsc --noEmit
bun run check:manifest # lastdb-app.json matches src/schemas.ts (regenerate: bun scripts/write-app-manifest.ts)
```

CI runs the same checks (`.lastgit/ci.sh`) plus a `ci-required` umbrella and
CodeQL (~1 min, `--frozen-lockfile` — keep `bun.lock` in sync).

## Run / dogfood

```bash
bun run src/cli.ts <cmd>     # or the bin/kanban shim once on PATH
bun run src/cli.ts ping      # liveness check: ONE keys-only read, no board read
bun run src/cli.ts list      # smoke read (board data-plane round-trip)
```

The CLI needs a running LastDB node and the app socket that the launcher passes
(`LASTDB_SOCKET_PATH`, with `LASTDB_APP=kanban`). Dogfood by reading/writing **through the
CLI/MCP**; NEVER `kill`/reset the primary node or wipe its data. For destructive tests use an
isolated developer node (`lastdb dev up`). Place the schemas the way the installer does
(`POST /api/apps/declare-schema` for each manifest entry, then `POST /api/apps/register` with the
manifest `access`), then point kanban at that node's `apps.sock`. Set
`FKANBAN_DISABLE_BRAIN_CHECKPOINTS=1`: a card entering `done` otherwise spawns the `brain` CLI,
which reaches the primary's brain through brain's own launcher.

```bash
LASTDB_SOCKET_PATH=<session>/owner/apps.sock LASTDB_APP=kanban KANBAN_CONFIG=/tmp/k.json \
  FKANBAN_DISABLE_BRAIN_CHECKPOINTS=1 bun run src/cli.ts init
```

## Review workflow

This repo is homed on GitHub (`EdgeVector/fkanban`, since 2026-09-30). The gate
of record is the `ci-required` check (`.github/workflows/ci-required.yml`,
which runs the committed `.lastgit/ci.sh`).

```bash
git push origin HEAD:refs/heads/<branch>
gh pr create --base main --head <branch> --title ... --body-file body.md
gh pr merge <n> --squash --auto --delete-branch
```

Keep PRs atomic. README has the full command catalog.
