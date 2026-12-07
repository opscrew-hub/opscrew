# Research: Down Migrations for Alembic Projects with Several Heads (Feature 073)

## 1. Official Alembic Multi-Head / Branching Behavior

Sources:
- https://alembic.sqlalchemy.org/en/latest/branches.html
- https://alembic.sqlalchemy.org/en/latest/api/commands.html

1. **`alembic current` with multiple heads:**
   - Prints one line per applied head revision, e.g.:
     ```text
     38c4e85512a9 (head)
     551a892b4c10 (head)
     ```
     or empty output when no migrations have been applied (`base`).
   - Output order of heads is not guaranteed across runs/Python hash seeds, so recording and comparing multi-head records must sort lines deterministically (`LC_ALL=C sort`).
2. **Targeted downgrades across branches (`<rev>` and `<branch>@base`):**
   - Because every Alembic revision identifier is unique across the entire revision graph:
     - `alembic downgrade <rev>` downgrades only the branch containing `<rev>` back to `<rev>`, leaving independent branches untouched.
     - `alembic downgrade base` downgrades all active branches to `base`.
     - `alembic downgrade <rev>@base` (branch-qualified base syntax documented in Alembic's Working with Branches guide) downgrades only the branch identified by current head `<rev>` down to its base without affecting any other independent branch.
3. **Why a two-phase rollback handles all multi-head transitions safely:**
   - Suppose the database is currently at `$now_record` and we want to roll back to `$was_record`:
     - If `$was_record` is `version=base`: run `alembic downgrade base`.
     - If `$was_record` and `$now_record` are already identical (after sorting): nothing to undo.
     - Otherwise:
       1. **Phase 1 (target revisions):** For each target revision `t` in `$was_record` that is not already in `$now_record`, run `alembic downgrade <t>` (using the configured `app.migrations.down` template, e.g. `alembic downgrade {version}` or `flask db downgrade {version}`).
       2. **Phase 2 (newly introduced independent branches):** Re-read `alembic current` (normalized & sorted). For each head revision `r` still present in current output that is NOT in `$was_record` (a branch that did not exist in the earlier release), run `alembic downgrade <r>@base` (substituting `{version}` with `<r>@base`).
       3. **Fail-closed verification:** Re-read `alembic current` (normalized & sorted) and verify it equals `$was_record` exactly. If anything still differs (e.g. an unresolvable divergence or failed down migration), exit non-zero so OpsCrew's rollback safety net restores the pre-rollback database snapshot.

## 2. Existing OpsCrew Code Map

1. **`packages/iac-templates/src/workflow/migrations.ts`:**
   - `alembicCurrent()` currently exits `2` (`if (n > 1) exit 2;`) when `alembic current` prints more than one revision, and `SEVERAL` warns that multi-head Alembic gets no record.
   - `downScript()` currently handles `alembic` and `flask-migrate` via the single-line `one` path (`sed -n 's/^version=//p'`).
   - `migrationDown()` runs `$script` once, then re-reads `status` and verifies `after == was_record`.
2. **`packages/detect/src/release/python.ts`:**
   - `severalHeads()` detects multi-head Alembic / Flask-Migrate repositories and calls `upgradeHeads()`, which currently emits `alembic upgrade heads` / `flask db upgrade heads` **without** `migrations` and attaches a note saying down migrations aren't offered yet.
   - Updating `upgradeHeads()` to pass `{ tool: "alembic", status: "alembic current", down: "alembic downgrade {version}" }` (and the `flask db` equivalent for Flask-Migrate) automatically wires multi-head projects into the full record/rollback pipeline.
3. **`docs/guide/rollback.md`:**
   - Line 279 currently notes that multi-head Alembic gets no record.

## 3. Decisions

- **D1 — Sorted `version=<rev>` record format (100% backward compatible):** Single-head Alembic continues writing one line `version=<rev>\n` (or `version=base\n`). Multi-head Alembic writes one `version=<rev>` line per head, sorted with `LC_ALL=C sort -u` (deduplicated). Every revision is validated against `^[A-Za-z0-9_.:-]+$` before use.
- **D2 — Two-phase multi-head downgrade inside `migrationDown`:** Single-head records run the exact same single `alembic downgrade <rev>` command as before. Multi-head records (or transitions between single-head and multi-head) run Phase 1 (`{version}` = each target rev in `$was_record` absent from `$now_record`), then re-read `status` and run Phase 2 (`{version}` = `<head>@base` for any remaining extra head not in `$was_record`), then verify `after == $was_record` exactly.
- **D3 — Live container check note:** Real Alembic container verification of `alembic downgrade <rev>@base` on a multi-branch database is documented in the PR for founder/Docker execution (`OPSCREW_DOCKER_TESTS=1`), while offline POSIX `sh -eu` tests exercise the full generated script across single-head, multi-head partial upgrade, multi-head full upgrade, newly-added branch (`<rev>@base`), rollback to `base`, and fail-closed divergence.
