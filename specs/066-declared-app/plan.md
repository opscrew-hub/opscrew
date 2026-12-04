# Implementation Plan: A declared app as input to the setup (feature 066)

**Branch**: `066-declared-app` | **Spec**: [spec.md](spec.md) | **Research**: [research.md](research.md)

## Summary

A new artefact, `opscrew/declared.yaml`, validated by a strict `DeclaredAppSchema` and published as
`declared.schema.json`. One merge function lays it over the facts the interview reads, and design
applies it after its keep rules, reporting each override. Nothing new is stored in the plan.

## Constitution check

- **II (the user owns plain files):** the fragment is a committed file the user can read and edit.
- **IV (secrets):** variable names only; a declaration can mark a variable secret, never unmark one.
- **Approvals:** unchanged; the fragment only shapes the plan that is then approved as today.

## Design

1. **The schema** (plan-schema, `src/declared.ts`): `DeclaredAppSchema`, a `z.strictObject` built
   from the plan's exported field schemas (`PortSchema`, `UrlPathSchema`, `EnvVarNameSchema`,
   `CommandLineSchema`, `MemoryMbSchema`, `ImageBuilderSchema`, `ProcessesSchema`'s entries,
   `StorageSchema`) and a looser service entry (kind, `name?`, `options?`, `enabled?`, `memoryMb?`,
   `server?`). A field only design sets gets the message "is set by design, not declared; remove
   it". Artefact kind `declared` in `ARTIFACT_KINDS`, with its `ARTIFACT_HINTS` entry; `gen:schemas`
   writes `schemas/declared.schema.json` (title "OpsCrew declared app (opscrew/declared.yaml)").
2. **The path** (core, `paths.ts`): `ProjectFiles.declared` and the further app's.
3. **The merge** (agents, `src/declared/`):
   - `readDeclared(files)` returns the parsed fragment or `undefined`;
   - `withDeclaredFacts(facts, declared)` lays the fragment over the facts (port, health route,
     variables with the secret OR, services, workers, cron, storage), used by the interview and
     design;
   - `applyDeclared(plan, declared, facts)` runs after design's keep rules and returns the plan and
     the override lines ("Used <field> <value> from opscrew/declared.yaml; analyze found <value>.").
     Lists merge by name; `enabled: false` turns a detected entry off; a declared builder sets
     `app.build.chosen: user` before `chooseBuilder`, so its refusal path applies.
   - A declared health route stops the `health-endpoint` code change; a declared port stops the
     port-config code change.
4. **The phases:**
   - analyse validates the fragment when it exists (an early, plain error) and changes nothing
     else;
   - interview builds its questions from `withDeclaredFacts`;
   - design (`design/`) uses `withDeclaredFacts` and `applyDeclared`, and prints the override
     lines;
   - the AWS, Azure and Google Cloud designs apply `app.port`, `app.healthPath` and `app.env`, and
     print "not used on <target>" for the rest; the server-less targets and hosting accounts do the
     same for the parts they can't use.
5. **Decisions recorded in T6604:**
   - **Declared `storage.sqlite.dir` vs. Laravel/Prisma `sqliteMove`:** when the fragment declares
     `storage.sqlite.dir`, the declared folder wins for the persistent volume mount (FR-6604), while
     `sqliteMove` still keeps `DB_DATABASE` (Laravel) or `DATABASE_URL` (Prisma) derived so
     `sqliteVariableValue` points the framework into the declared folder on the volume rather than
     leaving it writing inside the image. `checkSqliteFolder` still validates the declared folder
     against the repository, refusing a folder that holds application files (such as Laravel's
     `database/`).
   - **`app.migrations` with a declared `app.releaseCommand`:** `applyDeclared` takes the `app` of
     the plan whose settings design keeps (the previous plan on prod, or the prod/source plan on
     another environment). When the fragment declares `app.releaseCommand`, it keeps
     `previousApp.migrations` if `previousApp.releaseCommand` equals the declared command and
     `previousApp.migrations` is set (preserving hand-written migrations even when they match what
     detection would propose); else if the declared command matches detection, it uses
     `migrationsInImage(...)`; else `app.migrations` is omitted so rollbacks never run a mismatched
     down-migration command.
6. **Docs:** `docs/guide/declared-app.md`, linked from the guide index.

## Waves

1. T6601 the schema, the artefact kind and the path (the contract a tool builds against).
2. T6602 the merge functions; T6603 the interview.
3. T6604 design and the managed clouds.
4. T6605 docs; T6606 review, `/simplify`, the gate.
