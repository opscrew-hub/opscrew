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
3. **The two-phase rollback:**
   - Suppose the database is currently at `$now_record` and we want to roll back to `$was_record`:
     - If `$was_record` and `$now_record` are the same: nothing to undo.
     - Otherwise:
       1. **First phase:** for each head `t` in `$was_record` that is not in `$now_record`, run
          `down` with `{version}` = `t`; or `base` when `$was_record` is `version=base`; or, when
          `$was_record` has every head of `$now_record` (the running version only added
          branches), `<r>@base` for each head `r` of `$now_record` that `$was_record` lacks.
       2. **Second phase (branches added beside the changed ones):** re-read `alembic current`.
          For each head `r` still applied that `$was_record` lacks, run `down` with `{version}` =
          `<r>@base`, then re-read it again.
       3. **Fail-closed verification:** the status, recorded as at a deploy, must equal
          `$was_record` exactly. If anything still differs (a branch from a shared revision,
          section 4, or a failed down migration), exit non-zero so OpsCrew's rollback safety net
          restores the pre-rollback database dump.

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
- **D2 — Two-phase multi-head downgrade inside `migrationDown`:** as in section 1.3. Single-head records run one `downgrade <rev>` as before. When the running version only added branches, the first phase already runs their `<head>@base` (the status before it would show nothing new), so `$script` is empty exactly when there is nothing to undo, as for every other tool.
- **D3 — Real-container check:** run with `OPSCREW_DOCKER_TESTS=1` (`migrations.docker.test.ts`), results in section 4.
- **D4 — A branch from a shared revision fails closed:** a branch the running version adds from a revision that already has a later one in the earlier version (two developers' migrations made from the same revision, say) can't be told apart from a branch with its own base using `status` and `down` alone, so OpsCrew can't refuse it beforehand. Its `<head>@base` overshoots (section 4); the exact check (FR-7304) then fails the step, and the start script puts back the dump it took before the down migrations. Without such a dump (a database the step can't dump), the database stays as the down migrations left it. The guide says to roll such a version back with the snapshot.
  - An alternative for the lead: `<head>@-1`, one revision at a time with a status read after each, undoes only the new branch's revisions whether it has a base of its own or not (checked by hand, section 4), at the cost of two one-offs per revision of the new branch and a loop that stops when a step changes nothing. Not built here.

## 4. Checked Against Real Alembic

Run on 2026-12-07 with Alembic 1.20.0, Python 3.14 and PostgreSQL 17, through
`migrations.docker.test.ts` (`OPSCREW_DOCKER_TESTS=1`): each case deploys version 1 and version 2
with `alembic upgrade heads` and the start script's record, then runs the generated down step as
the rollback from version 2 to 1 does. Version 1 is the `alembic-heads` fixture: `visits1` then
`visits2` (branch `visits`), and `audit1` (branch `audit`, a base of its own); its record is
`version=audit1`, `version=visits2`.

| Case | Version 2 adds | Version 2's record | What the down step ran | Result |
|---|---|---|---|---|
| `alembic-bases` | `audit2` after `audit1` | `audit2`, `visits2` | `downgrade audit1` | Back to version 1's record and columns |
| `alembic-new-base` | `visits3` after `visits2`; `tags1`, a new base | `audit1`, `tags1`, `visits3` | `downgrade visits2`; the status showed `tags1` still there, so `downgrade tags1@base` | Back to version 1's record and columns |
| `alembic-fork` | `notes1` after `visits1` (which `visits2` follows) | `audit1`, `notes1`, `visits2` | `downgrade notes1@base` | Overshoots: undoes `notes1`, `visits2` and `visits1`, dropping the `visits` table; the step fails on the exact check |

The single-head `alembic` and `flask-migrate` cases passed in the same run, as before.

Checked by hand on SQLite with the same revisions and Alembic 1.20.0 (`alembic current` after
each command): `notes1@base` left only `audit1`, as above; `notes1@-1` left `audit1` and `visits2`
(the new branch only); `tags1@base` and `tags1@-1` both left `audit1` and `visits2`. After
`downgrade visits2` with `visits3` in the scripts, `alembic current` printed `visits2` without
`(head)`.
