# Tasks: Down Migrations for Alembic Projects with Several Heads (Feature 073)

- [x] **T7301** Write research, spec, plan, and tasks under `specs/073-alembic-multi-head/` and promote item `073` in `specs/roadmap.md`.
- [x] **T7302** Support multi-head recording and two-phase down migrations (`<rev>`, then `<head>@-1` steps for added branches) for `alembic` and `flask-migrate` in `@opscrew/iac-templates` (`migrations.ts`) with POSIX `sh` unit tests in `migrations.test.ts`.
- [x] **T7303** Emit `app.migrations` for multi-head Alembic and Flask-Migrate projects in `@opscrew/detect` (`release/python.ts`) and update unit tests.
- [x] **T7304** Update `docs/guide/rollback.md`, run full format/lint/typecheck/Vitest/CLI build verification, and open PR closing `#241`.
