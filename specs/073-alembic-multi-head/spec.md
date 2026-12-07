# Specification: Down Migrations for Alembic Projects with Several Heads (Feature 073)

## Overview

Enable automatic migration recording and database down-migration rollbacks for Alembic and Flask-Migrate projects with multiple heads (multiple bases or `branch_labels`).

## Functional Requirements

- **FR-7301 (Multi-head recording):** `alembicCurrent()` records every head revision printed by `alembic current` / `flask db current` as sorted, deduplicated `version=<rev>` lines (or `version=base` when empty), rejecting malformed lines as unknown output (never silently recording garbage).
- **FR-7302 (Single-head compatibility):** Single-head Alembic and Flask-Migrate projects produce byte-identical records (`version=<rev>\n` or `version=base\n`) and run the exact same single `downgrade <rev>` command as before.
- **FR-7303 (Multi-head down migrations):**
  - Rolling back to `version=base` runs `down` with `{version}` = `base`.
  - Rolling back between multi-head (or mixed single/multi-head) states runs `down` for each target revision in `$was_record` not already present in `$now_record`, then re-reads `status` and runs `down` with `{version}` = `<head>@base` for any extra head still applied on a newly introduced branch.
  - Every revision value from a record or `status` output is validated against `^[A-Za-z0-9_.:-]+$` before being substituted into a command.
- **FR-7304 (Fail-closed verification):** After down migrations complete, normalized sorted `status` output must equal `$was_record` exactly and differ from `$now_record`; otherwise the step exits non-zero so the rollback safety net restores the pre-rollback database.
- **FR-7305 (Detection):** `@opscrew/detect` emits `app.migrations` (`tool: "alembic"` / `"flask-migrate"`, `status`, `down`) for multi-head Alembic and Flask-Migrate apps alongside `alembic upgrade heads` / `flask db upgrade heads`.
- **FR-7306 (Documentation):** Update `docs/guide/rollback.md` to explain multi-head Alembic/Flask-Migrate down migrations.
