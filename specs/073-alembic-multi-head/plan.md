# Implementation Plan: Multi-Head Alembic Down Migrations (Feature 073)

1. **`@opscrew/iac-templates` (`packages/iac-templates/src/workflow/migrations.ts` & `migrations.test.ts`):**
   - Update `alembicCurrent()` awk script to collect all valid revisions, sort them deterministically (lexicographically, deduplicated), print `version=<rev>` per head (or `version=base` if 0), and exit 1 on any invalid line (no longer exiting 2 on `n > 1`).
   - Remove `alembic` and `flask-migrate` from `SEVERAL` (and prune dead branch if `SEVERAL` is empty).
   - Add `alembicDown()` helper in `migrations.ts`:
     - Validates every line of `$was_record` and `$now_record` matches `^version=[A-Za-z0-9_.:-]+$`.
     - If `$was_record` and `$now_record` are identical (sorted), `$script=""` (nothing to undo).
     - If single-head (`was_count == 1 && now_count == 1`), behaves identically to `one` (`alembic downgrade <rev>`).
     - Otherwise (multi-head or mixed single/multi-head):
       - If `$was_record` is `version=base`: runs `down` with `version=base`.
       - Else: runs Phase 1 (`down` for each `version` in `$was_record` not in `$now_record`), then re-reads `status` (normalized) and runs Phase 2 (`down` with `version="${extra}@base"` for each `extra` still present in current output and not in `$was_record`).
     - Finally runs the standard `migrationDown` post-check verifying `after != now_record` and `after == was_record`.
   - Update `migrations.test.ts` (replacing the old "only warns for Alembic with several heads" test with comprehensive multi-head recording & POSIX `sh` rollback tests covering: 2 heads sorted, 1 of 2 branches upgraded, both branches upgraded, brand-new branch rolled back via `<rev>@base`, rollback to `base`, and fail-closed mismatch).

2. **`@opscrew/detect` (`packages/detect/src/release/python.ts` & `python.test.ts`):**
   - Update `upgradeHeads()` so both multi-head Flask-Migrate and multi-head Alembic return `migrations` (`status` + `down`) via `pythonTool(...)` while keeping the `upgrade heads` release command and updating the explanatory note.
   - Update `packages/detect/src/release/python.test.ts` assertions.

3. **Docs (`docs/guide/rollback.md`):**
   - Update line 279 to document that multi-head Alembic / Flask-Migrate records every head and migrates each changed or newly added branch (`<head>@base`) down during rollback.
