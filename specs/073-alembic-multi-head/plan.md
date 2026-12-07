# Implementation Plan: Multi-Head Alembic Down Migrations (Feature 073)

1. **`@opscrew/iac-templates` (`packages/iac-templates/src/workflow/migrations.ts` & `migrations.test.ts`):**
   - Update `alembicCurrent()` awk script to collect all valid revisions, sort them as text (`rev[++n] = $1 ""`, so `10` sorts before `9` and records compare exactly), deduplicated, print `version=<rev>` per head (or `version=base` if 0), and exit 1 on any invalid line (no longer exiting 2 on `n > 1`).
   - Remove `SEVERAL` and the record's `2)` arm, which only it used.
   - Add `alembicDown()` in `migrations.ts`:
     - Validates that each record holds only `^version=[A-Za-z0-9_.:-]+$` lines; records are compared as written, since `alembicCurrent()` writes both.
     - Defines the shell functions `lacking` (the revisions of one record or status that another lacks, `base` left out) and `downs` (`$script` with `down` once per revision, always in the `${script:+$script && }(...)` form).
     - Sets `$script` to `down` with each head of the earlier record the running one lacks; else with `base` when the earlier record is `version=base` and the running one isn't; else (the running version only added branches) with each new head and `@base`. Empty when the records match.
   - In `migrationDown()`, one shell function runs `$script` and re-reads `status` for every tool; for Alembic and Flask-Migrate it runs again with `<head>@base` for each head the status still shows that the earlier record lacks (the second phase). The post-check verifies `after != now_record` and `after == was_record` as for every other version tool.
   - Update `migrations.test.ts` with POSIX `sh` tests covering: several heads sorted, heads that look like numbers (`9`, `10`), one of two branches upgraded, both branches upgraded, a new branch taken down in the second phase, branches only added, rollback to `base`, records that match, and fail-closed rows (one branch not reverted, the second phase leaving its head, the second phase's command failing).
   - Add multi-head cases to `migrations.docker.test.ts` (`OPSCREW_DOCKER_TESTS=1`): two independent bases with one upgraded, a new independent base beside an upgrade (taken down in the second phase), and a branch forked from a revision version 1 has, which fails closed (research section 4).

2. **`@opscrew/detect` (`packages/detect/src/release/python.ts` & `python.test.ts`):**
   - Update `upgradeHeads()` so both multi-head Flask-Migrate and multi-head Alembic return `migrations` (`status` + `down`) via `pythonTool(...)` while keeping the `upgrade heads` release command and updating the explanatory note.
   - Update `packages/detect/src/release/python.test.ts` assertions.

3. **Docs (`docs/guide/rollback.md`):**
   - Document that multi-head Alembic / Flask-Migrate records every head and migrates each changed branch back and each added branch down to its base (`<head>@base`) during rollback, and that a branch forked from a revision with a later one in the earlier version can't be migrated down and needs the snapshot.
