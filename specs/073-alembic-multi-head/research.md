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
     or empty output when no migrations have been applied (`base`). A revision applied in the
     database that is no longer a head of the migration scripts prints without `(head)` (seen in
     the real-container check, section 4).
   - Output order of heads is not guaranteed across runs/Python hash seeds, so recording and comparing multi-head records must sort lines deterministically (D1).
2. **Targeted downgrades across branches (`<rev>` and `<branch>@base`):**
   - `alembic downgrade <rev>` undoes every applied revision after `<rev>` (the descendants of its
     children), so only on the branch that holds `<rev>`, leaving independent branches untouched.
   - `alembic downgrade base` downgrades all active branches to `base`.
   - `alembic downgrade <branchlabel>@base`: the branches guide documents it for a branch label
     whose branch has a base of its own (its `networking` example). **`<rev>@base`, with a
     revision id in place of the branch label, is not documented.** Alembic's source accepts it:
     `RevisionMap._resolve_branch` takes the part before `@` as a branch label or, failing that, as
     a revision, and `RevisionMap._collect_downgrade_revisions` keeps, among all the bases, those
     that are ancestors of that revision (only when there is more than one base), then undoes every
     applied descendant of them.
   - So for a branch with a base of its own, `<head>@base` undoes that branch only. For a branch
     that starts from a revision another branch shares, its base is the shared one, and
     `<head>@base` overshoots: it undoes the shared revisions and every branch built on them.
     Section 4 checks both against real Alembic.
   - `alembic downgrade <rev>@-1`, a relative step with a revision id in place of the branch label,
     is not documented either (the guide shows relative steps such as `-1` and
     `<branchlabel>@+2`). In the source, `RevisionMap._parse_downgrade_target` finds the head of
     `<rev>`'s lineage among the current heads and walks one revision down from it
     (`RevisionMap._walk`; below a base the walk reaches `base`, and through a merge revision it
     raises "Ambiguous walk"). `_collect_downgrade_revisions` then keeps, among that target's
     children (or among the bases, for `base`), only those that are ancestors of `<rev>`, so the
     step undoes `<rev>` alone, whether its branch has a base of its own or starts from a shared
     revision. Section 4 checks it against real Alembic.
3. **The two-phase rollback:**
   - Suppose the database is currently at `$now_record` and we want to roll back to `$was_record`:
     - If `$was_record` and `$now_record` are the same: nothing to undo.
     - Otherwise:
       1. **First phase:** for each head `t` in `$was_record` that is not in `$now_record`, run
          `down` with `{version}` = `t`; or `base` when `$was_record` is `version=base`; or, when
          `$was_record` has every head of `$now_record` (the running version only added
          branches), `<r>@-1` for each head `r` of `$now_record` that `$was_record` lacks.
       2. **Second phase (the branches the running version added):** re-read `alembic current`.
          While it shows heads that `$was_record` lacks, run `down` with `{version}` = `<r>@-1`
          for each such head `r` and re-read it, so each new branch goes down one revision at a
          time, to its base or to the revision it starts from. A step that leaves the status
          unchanged, or more than 200 steps, exits non-zero (D4).
       3. **Fail-closed verification:** the status, recorded as at a deploy, must equal
          `$was_record` exactly. If anything still differs (a failed or partial down migration),
          exit non-zero so OpsCrew's rollback safety net restores the pre-rollback database dump.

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

- **D1 — Sorted `version=<rev>` record format (100% backward compatible):** Single-head Alembic continues writing one line `version=<rev>\n` (or `version=base\n`). Multi-head Alembic writes one `version=<rev>` line per head, deduplicated and sorted as text by the record's awk program (`rev[++n] = $1 ""`: awk would otherwise compare heads that look like numbers, such as `9` and `10`, as numbers). Records and the status after a down come from that one program, so the down step compares them as written and only checks each record's lines. Every revision is validated against `^[A-Za-z0-9_.:-]+$` before use.
- **D2 — Two-phase multi-head downgrade inside `migrationDown`:** as in section 1.3. Single-head records run one `downgrade <rev>` as before. When the running version only added branches, the first phase already runs their first step, `<head>@-1` (the status before it would show nothing new), so `$script` is empty exactly when there is nothing to undo, as for every other tool.
- **D3 — Real-container check:** run with `OPSCREW_DOCKER_TESTS=1` (`migrations.docker.test.ts`), results in section 4.
- **D4 — New branches go down one revision at a time (`<head>@-1`), never `<head>@base`:** a branch the running version adds from a revision that already has a later one in the earlier version (two developers' migrations made from the same revision, say) can't be told apart from a branch with its own base using `status` and `down` alone. Its `<head>@base` overshoots (section 4): it undoes the shared revisions too, and without a dump of the database before the down migrations (a database the step can't dump) that loss would stay. The core's lead decided (2026-12-07) to step each new head down with `<head>@-1` instead, which undoes that head alone in both shapes (section 4).
  - The cost: two one-offs (the step and the status) per revision of the longest new branch.
  - Termination: a step that leaves the status unchanged exits non-zero. The records name heads only, so how many revisions the new branches hold isn't known; the loop stops at a fixed 200 steps with a plain error (`ALEMBIC_STEPS`).
  - A merge revision inside a new branch makes Alembic's walk ambiguous (from the source, not run), so its step fails and the step exits non-zero; the exact check (FR-7304) stays as the last check.

## 4. Checked Against Real Alembic

Run on 2026-12-07 with Alembic 1.20.0, Python 3.14 and PostgreSQL 17, through
`migrations.docker.test.ts` (`OPSCREW_DOCKER_TESTS=1`): each case deploys version 1 and version 2
with `alembic upgrade heads` and the start script's record, then runs the generated down step as
the rollback from version 2 to 1 does, and checks the columns and the status recorded again against
version 1's. Version 1 is the `alembic-heads` fixture: `visits1` then `visits2` (branch `visits`),
and `audit1` (branch `audit`, a base of its own); its record is `version=audit1`,
`version=visits2`.

**First run, with a second phase of `<head>@base`** (the PR's first design):

| Case | Version 2 adds | Version 2's record | The down step's commands | Result |
|---|---|---|---|---|
| `alembic-bases` | `audit2` after `audit1` | `audit2`, `visits2` | `downgrade audit1` | Back to version 1's record and columns |
| `alembic-new-base` | `visits3` after `visits2`; `tags1`, a new base | `audit1`, `tags1`, `visits3` | `downgrade visits2`; the status showed `tags1` still there, so `downgrade tags1@base` | Back to version 1's record and columns |
| `alembic-fork` | `notes1` after `visits1` (which `visits2` follows) | `audit1`, `notes1`, `visits2` | `downgrade notes1@base` | Overshoots: undoes `notes1`, `visits2` and `visits1`, dropping the `visits` table; the step fails on the exact check |

The single-head `alembic` and `flask-migrate` cases passed in the same run.

By hand on SQLite with the same revisions and Alembic 1.20.0 (`alembic current` after each
command): `notes1@base` left only `audit1`, as above; `notes1@-1` left `audit1` and `visits2` (the
new branch only); `tags1@base` and `tags1@-1` both left `audit1` and `visits2`. After
`downgrade visits2` with `visits3` in the scripts, `alembic current` printed `visits2` without
`(head)`.

**Second run, with `<head>@-1` steps** (D4; the fork case now adds two revisions, `notes1` after
`visits1` and `notes2` after `notes1`, so the loop takes more than one step):

| Case | Version 2's record | The down step's commands | Result |
|---|---|---|---|
| `alembic-bases` | `audit2`, `visits2` | `downgrade audit1` | Back to version 1's record and columns |
| `alembic-new-base` | `audit1`, `tags1`, `visits3` | `downgrade visits2`; the status showed `tags1`, so `downgrade tags1@-1` | Back to version 1's record and columns |
| `alembic-fork` | `audit1`, `notes2`, `visits2` | `downgrade notes2@-1` (the running version only added a branch); the status showed `notes1`, so `downgrade notes1@-1` | Back to version 1's record and columns, the `visits` table intact |

The commands follow from the generated script and the statuses; the test checks the end state (the
columns and the status recorded again), not the command log.
