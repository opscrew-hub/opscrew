# Data model: An app's PostgreSQL never runs as the superuser

## The plan's field

```yaml
services:
  - name: db
    kind: postgres
    version: "17"
    options:
      logins: separate   # written by design; absent only on databases made before 047
```

- **`options.logins`:** optional, and `"separate"` is its only value. Any other value is refused
  with `must be "separate"`. Without it, PostgreSQL's options stay `{}` and parse exactly as before.
- **Provision's refusals:**
  - removed from a plan whose service this environment's generated values (which only provision
    writes) keep an `owner-password` for: "The database db already has separate logins for the
    app and its migrations, and OpsCrew can't give the app the superuser again. Put
    `logins: separate` back under its options in opscrew/plan.yaml.";
  - a hand-written `logins: separate` below version 15: "PostgreSQL 14 can't use separate logins
    (OpsCrew's setup needs psql 15 or later). Upgrade db to 17 first, then add
    `logins: separate`." An older version without the field is never refused.

## The logins

| Login | Made by | Used by | Attributes | Owns |
|---|---|---|---|---|
| `app` | the image (`POSTGRES_USER`) | setup, snapshots, restores, moves' loads, rotation, devices' grants | superuser | extensions, the system |
| `app_owner` | the setup step | the release command only | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`, no memberships | the database `app`, its schemas and every object the app's migrations create |
| `app_runtime` | the setup step | web, workers, cron, a preview's seed | the same | nothing |

## The setup step's grants (one transaction, as `app` over the socket)

First, a database with event triggers stops the transaction with: "PostgreSQL db has event
triggers, and separate logins cannot run safely with them: OpsCrew changes the database as the
superuser, which would run their code. Remove them with DROP EVENT TRIGGER, then try again."

1. **The roles:** each is created if missing, with `\getenv` and its env password. An existing role
   with another attribute or a membership stops the transaction with: "The role app_runtime
   already exists in db with other rights than OpsCrew gives it. Drop or rename it, then deploy
   again."
2. **The owners:** the database, then every schema and object the superuser owns move to
   `app_owner` (research R4). An extension's objects, its own schema too, stay the superuser's.
3. **What `PUBLIC` loses:** `REVOKE TEMPORARY ON DATABASE app FROM PUBLIC` and
   `REVOKE ALL ON SCHEMA public FROM PUBLIC`. `CONNECT` stays with `PUBLIC`: with no schema or
   object rights a login connects but reads nothing, and the devices' and monitoring logins need
   it (research R6).
4. **The runtime login, now:** every schema and object `app_owner` owns gets its rights `TO
   app_runtime`: `USAGE` on a schema, `SELECT, INSERT, UPDATE, DELETE` on a table or view,
   `USAGE, SELECT` on a sequence (a column's too), and `SELECT, UPDATE` on a large object. Only
   while `app_owner` has no default privileges yet, so they are given once: on a new database, at
   the switch of an existing one, or at the load of a dump from before it. A later setup or load
   leaves the objects' rights as they are, so a migration that narrows them (`REVOKE DELETE ON t
   FROM app_runtime`) stays narrowed. A load keeps the dump's own ACLs.
5. **The runtime login, later:** `ALTER DEFAULT PRIVILEGES FOR ROLE app_owner GRANT SELECT,
   INSERT, UPDATE, DELETE ON TABLES TO app_runtime`, the same for `USAGE, SELECT ON SEQUENCES` and
   for `USAGE ON SCHEMAS`. They cover whatever the owner creates later.

Steps 2 to 5 are **the grants part**, which needs no password: the loads run it after a restore.
The step's **check** is one query that returns `t` only when steps 1, 2, 3 and 5 hold. It doesn't
look at step 4's rights, which the app's migrations may narrow.

## The secrets and env

| Secret (service `db`) | Format | Container env | App env (`app.env`) | Release env (`release.db.env`) |
|---|---|---|---|---|
| `password` | hex32 | `POSTGRES_PASSWORD` | not with `logins` | no |
| `owner-password` (new) | hex32 | `OPSCREW_OWNER_PASSWORD` | no | yes |
| `runtime-password` (new) | hex32 | `OPSCREW_RUNTIME_PASSWORD` | yes | no |

- **The variables** are those OpsCrew already derives for the service. In `app.env` they name
  `app_runtime`; in `release.db.env` the same names name `app_owner`:
  - `DATABASE_URL=postgresql://app_runtime:<runtime-password>@db:5432/app`;
  - the app's own detected variable;
  - the split settings (`DB_USERNAME` or `DB_USER`, `DB_PASSWORD` or `DB_PASS`).
- **The deploy secret** `OPSCREW_RELEASE_DB_ENV` holds `release.db.env`. The workflow writes it
  owner-only next to `app.env`, and only the `release` service reads it:
  `env_file: [app.env, release.db.env]`.
- **Without `logins`,** there is no new secret, file or env value.

## Rotation

| Secret | Mode | `recreate` | `seconds` | Env files rewritten |
|---|---|---|---|---|
| `password` | swap | false | 1 | `db.env` (and `app.env` without `logins`) |
| `owner-password` | swap | false | 1 | `db.env`, `release.db.env` |
| `runtime-password` | swap | false | 1 | `db.env`, `app.env` |

Each `begin` runs this as `app` over the socket, with `OPSCREW_NEW` in the exec's env:
`BEGIN; SET LOCAL log_statement = 'none'; \getenv pw OPSCREW_NEW; ALTER ROLE <login> PASSWORD
:'pw'; COMMIT;`. It is skipped when the new value already logs in.

## The load of a dump, with `logins`

No step runs the app's code as the superuser: a CHECK, a domain or a trigger can call a function
`app_owner` owns while the rows are restored, so `app_owner` restores them, logged in itself
(research R10).

1. a dump whose `pg_restore -l` lists event triggers is refused, with the setup's message;
2. the setup's step 1, where the load is in the database's container; elsewhere, the check that
   both roles exist;
3. `DROP DATABASE IF EXISTS app WITH (FORCE)`, then `CREATE DATABASE app CONNECTION LIMIT 0`, the
   superuser's until step 4 has made the extensions, so `app_owner` can't add anything before them;
4. as `app`, `pg_restore` of `app_runtime`'s own schemas with their owner, then `pg_restore
   --no-owner` of the dump's other `SCHEMA` and its `EXTENSION` entries (and their comments), then
   step 2 (the owners), and the connections let in by a limit only a load sets (2147483646, which
   keeps nobody out). A limit of 0 or that one after a load means it was cut off: the check doesn't
   pass, and the setup refuses with a message that says to run the restore again;
5. as `app_owner`, with `$OPSCREW_OWNER_PASSWORD`: `pg_restore --no-owner --single-transaction`
   of every other entry but the rights (`ACL`, `DEFAULT ACL`) and the rows of the extensions' own
   tables (`pg_extension_config_dump`), each entry matched whole with its owner (`TABLE DATA
   <schema> <table> app`), so no table of `app_owner`'s passes for one;
6. as `app`, those rows and the rights;
7. the grants part;
8. what the dump holds of the database itself, which `pg_restore` gives only with `--create`: it
   writes it as text, and only the statements of these three kinds that start and end outside quotes
   run, with nobody else connected:
   - **its rights:** `GRANT` and `REVOKE … ON DATABASE app`, as `app`, those of other logins one by one;
   - **its settings,** each alone, on the `postgres` database: `ALTER DATABASE app SET` and `ALTER
     ROLE app_owner IN DATABASE app SET` as `app_owner`, `ALTER ROLE app_runtime IN DATABASE app
     SET` by `app_owner` after `SET ROLE app_runtime` (a member of it for that time only). Never as
     the superuser, so PostgreSQL refuses what only a superuser may set. Each session first gets the
     dump's own `client_encoding` and `standard_conforming_strings`;
   - **its connection limit,** last, which lets the app in: the dump's, but no limit for one of 0.

**When the dump has objects of `app_runtime`'s** (#620), step 5 makes each as the login it belongs
to:

- **Lent before step 5, by `app`:** `PUBLIC` loses `CONNECT` first. Then `app_owner` becomes a member
  of `app_runtime` with `INHERIT`, and `app_runtime` gets `CREATE` on the database, `USAGE` on the
  app's other schemas and `CREATE` on those where the dump lists objects of its own. The rights are
  taken back after step 5, and the membership at the end or when the load fails. One that a killed
  load left is taken back by the next load that makes the logins. The setup refuses it with a message that says to run the restore again.
- **Everything of `app_runtime`'s** is restored by `app_runtime_load` with `--role=app_runtime`:
  `LOGIN INHERIT`, a member of `app_runtime` and nothing else, with a random password only this load
  knows. The load makes it with what it lends, gives it `CONNECT`, and drops it after the references
  below or when the load fails. One that a killed load left is dropped by the next load, after it
  made the database again.
- **An object of any other login's** (a table the superuser made by hand), or one a dump gives no
  owner (a cast), is `app_owner`'s to restore. Step 5 is then several transactions, cut where the
  owners change, in the dump's order.
- **The references of `app_runtime`'s tables** (`FK CONSTRAINT`), and the comments on its
  constraints, follow after step 7, with the rights the dump gives it on the tables they name.
- **The materialized views** are filled after those, once their owner has its rights again.

**What can't be given back** (step 8) is left out with one line on stderr that starts `OpsCrew left
out of the database in PostgreSQL <service>:`, and the load still ends well: a right or a setting of
another login that isn't there, a setting PostgreSQL refuses, a limit of 0. The line names the
setting, never its value. A restore, a move, a rollback and a rebuild show it.

## Provision's texts

- **The notice,** for an environment whose generated values keep the database's superuser
  password, without `logins`: "Your app logs in to PostgreSQL
  (db) as its superuser. To give it a login that can only read and write data, add
  `logins: separate` under db's options in opscrew/plan.yaml and run `npx opscrew provision`: it
  shows the switch before anything changes."
- **The notice below 15:** "db runs PostgreSQL 14, so your app logs in as its superuser. Separate
  logins for the app and its migrations come with an upgrade to PostgreSQL 15 or later." Design's
  summary says the same.
- **No data to snapshot:** "db has no data yet, so there's nothing to snapshot.", when the
  database never ran (no container and no data volume, or a server never created).
- **The switch's plan lines:**
  - "Take a snapshot of db now.";
  - "db restarts once (a few seconds) with two new passwords.";
  - "The next deploy creates app_owner and app_runtime and gives app_owner the app's tables, in
    one transaction. If it fails, nothing changes and the app keeps its current login.";
  - "A database with event triggers is refused: remove them with DROP EVENT TRIGGER first.";
  - "From that deploy, the release command logs in as app_owner, and the app, workers and cron as
    app_runtime."
