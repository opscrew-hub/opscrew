# Specification: Down Migrations for Alembic Projects with Several Heads (Feature 073)

## Overview

Enable automatic migration recording and database down-migration rollbacks for Alembic and Flask-Migrate projects with multiple heads (multiple bases or `branch_labels`).

## Functional Requirements

- **FR-7301 (Multi-head recording):** `alembicCurrent()` records every head revision printed by `alembic current` / `flask db current` as `version=<rev>` lines sorted as text (`10` before `9`) and deduplicated (or `version=base` when empty), rejecting malformed lines as unknown output (never silently recording garbage).
- **FR-7302 (Single-head compatibility):** Single-head Alembic and Flask-Migrate projects produce byte-identical records (`version=<rev>\n` or `version=base\n`) and run one `downgrade <rev>` (or `downgrade base`), as before.
- **FR-7303 (Multi-head down migrations):**
  - Rolling back to `version=base` runs `down` with `{version}` = `base`.
  - Otherwise the first phase runs `down` for each head in `$was_record` not present in `$now_record`; when there is none (the running version only added branches), it runs `down` with `{version}` = `<head>@-1` for each head in `$now_record` not present in `$was_record`.
  - It then re-reads `status`. While the status shows heads that `$was_record` lacks (branches the running version added), the second phase runs `down` with `{version}` = `<head>@-1` for each of them, which undoes that head alone, and re-reads `status`. It stops and exits non-zero when a step leaves the status unchanged, or after 200 steps (the records name heads only, so the new branches' length isn't known).
  - Every revision value from a record or `status` output is validated against `^[A-Za-z0-9_.:-]+$` before being substituted into a command.
- **FR-7304 (Fail-closed verification):** After down migrations complete, the `status` output, recorded as at a deploy, must equal `$was_record` exactly and differ from `$now_record`; otherwise the step exits non-zero so the rollback safety net restores the pre-rollback database. Both records and the status come from the same program, so they are compared as written.
- **FR-7305 (Detection):** `@opscrew/detect` emits `app.migrations` (`tool: "alembic"` / `"flask-migrate"`, `status`, `down`) for multi-head Alembic and Flask-Migrate apps alongside `alembic upgrade heads` / `flask db upgrade heads`.
- **FR-7306 (Documentation):** Update `docs/guide/rollback.md` to explain multi-head Alembic/Flask-Migrate down migrations.
- **FR-7307 (Branches from a shared revision):** A branch the running version adds from a revision that already has a later one in the earlier version (two developers' migrations made from the same revision, say) is migrated down to that revision and no further. Alembic's `<head>@base` would also undo the revisions it shares with the earlier version (checked against real Alembic, research section 4), so the second phase steps each new head down with `<head>@-1` instead, and never runs `@base`.
