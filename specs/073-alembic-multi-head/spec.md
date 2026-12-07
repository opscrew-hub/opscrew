# Specification: Down Migrations for Alembic Projects with Several Heads (Feature 073)

## Overview

Enable automatic migration recording and database down-migration rollbacks for Alembic and Flask-Migrate projects with multiple heads (multiple bases or `branch_labels`).

## Functional Requirements

- **FR-7301 (Multi-head recording):** `alembicCurrent()` records every head revision printed by `alembic current` / `flask db current` as `version=<rev>` lines sorted as text (`10` before `9`) and deduplicated (or `version=base` when empty), rejecting malformed lines as unknown output (never silently recording garbage).
- **FR-7302 (Single-head compatibility):** Single-head Alembic and Flask-Migrate projects produce byte-identical records (`version=<rev>\n` or `version=base\n`) and run one `downgrade <rev>` (or `downgrade base`), as before.
- **FR-7303 (Multi-head down migrations):**
  - Rolling back to `version=base` runs `down` with `{version}` = `base`.
  - Otherwise the first phase runs `down` for each head in `$was_record` not present in `$now_record`; when there is none (the running version only added branches), it runs `down` with `{version}` = `<head>@base` for each head in `$now_record` not present in `$was_record`.
  - It then re-reads `status`; the second phase runs `down` with `{version}` = `<head>@base` for each head still applied that `$was_record` lacks (a branch the running version added beside the ones the first phase took back), and re-reads `status` again.
  - Every revision value from a record or `status` output is validated against `^[A-Za-z0-9_.:-]+$` before being substituted into a command.
- **FR-7304 (Fail-closed verification):** After down migrations complete, the `status` output, recorded as at a deploy, must equal `$was_record` exactly and differ from `$now_record`; otherwise the step exits non-zero so the rollback safety net restores the pre-rollback database. Both records and the status come from the same program, so they are compared as written.
- **FR-7305 (Detection):** `@opscrew/detect` emits `app.migrations` (`tool: "alembic"` / `"flask-migrate"`, `status`, `down`) for multi-head Alembic and Flask-Migrate apps alongside `alembic upgrade heads` / `flask db upgrade heads`.
- **FR-7306 (Documentation):** Update `docs/guide/rollback.md` to explain multi-head Alembic/Flask-Migrate down migrations.
- **FR-7307 (Branches from a shared revision):** A branch the running version adds from a revision that already has a later one in the earlier version can't be migrated down: Alembic's `<head>@base` also undoes the revisions it shares with the earlier version (checked against real Alembic, research section 4). The step then fails by FR-7304, and the guide says to roll such a version back with the snapshot.
