# ADR 0037: Two PostgreSQL logins, and the app never runs as the superuser

**Status**: Accepted (2026-11-25, feature 047). The founder put it in 0.2.12 the same day, at the
dashboard's lead's request. The core's lead decided its design after reviewing an outside
contribution. Details: `specs/047-postgres-logins/` (research R1–R13, plan).

## Context

The catalog's PostgreSQL starts the official image with `POSTGRES_USER=app`, which makes `app` its
bootstrap superuser. The app, its workers, cron and its release command all log in as `app`. A bug
or an injection in the app therefore has every right on the database server:

- creating roles;
- reading password hashes;
- changing the schema;
- running programs in the container through `COPY … FROM PROGRAM`.

Row-level security, which the dashboard's own app needs, doesn't apply to a superuser even when a
table forces it.

An outside contribution (reviewed at `69b2c105` on 2026-11-25) built separate logins behind a plan
object. Its PostgreSQL design reviewed as sound, but:

- its health check made every password rotation restart the database (the review's finding 12);
- it put a password in `env`'s arguments (finding 14);
- it refused moves;
- it came bundled with MySQL, Redis, recipients and private ingress.

## Decision

- **D1. Two fixed logins per app database:**
  - **Their names:** `app_owner` and `app_runtime`.
  - **Their attributes:** both `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION
    NOBYPASSRLS`, with no role memberships.
  - **`app_owner`:** owns the database, its schemas and everything the migrations create. Only
    the release command uses it, through its own env file `release.db.env`.
  - **`app_runtime`:** the web, the workers, cron and a preview's seed use it through `app.env`.
    It gets `SELECT, INSERT, UPDATE, DELETE` on tables and `USAGE, SELECT` on sequences, now and,
    through `ALTER DEFAULT PRIVILEGES FOR ROLE app_owner`, for everything the owner creates
    later.
  - **`PUBLIC`:** loses its rights on the schemas and `TEMPORARY` on the database. `CONNECT`
    stays, since without schema rights a login reads nothing, and the devices' and monitoring
    logins need it.
  - **The superuser:** keeps its name `app` and stays with OpsCrew's administration: setup,
    snapshots, restores, moves' loads and rotation. No app container gets its password, and only
    the release gets the owner's.
- **D2. The default for PostgreSQL 15 and later.**
  - **How:** design writes `options.logins: separate` on every new PostgreSQL 15 or later.
  - **Older versions:** they keep today's single login, with a plain note that separate logins
    come with an upgrade. The setup binds passwords with psql's `\getenv`, which needs 15, and
    refusing would break apps that pin an older version.
  - **Upgrades:** without the field, every generated file stays byte for byte as before, so
    upgrading OpsCrew alone never recreates a database or changes its data.
  - **No switch-off:** removing the field is refused.
- **D3. The logins are made in the catalog's one-time setup step,** which the deploy runs in the
  database's container (on Portainer, in the stack's init container) before the release. It is
  one transaction, and a failure stops the deploy with the running version on its current login.
  The passwords reach it in the container's env, read only when a role is created.
- **D4. A guided switch for an existing database:**
  - **How it starts:** the user adds `logins: separate`, and provision shows the switch in its
    plan, approved by hash: a snapshot first, one database restart (the env gains the two
    passwords), then the deploy's setup step.
  - **The setup step:** it makes the logins and moves ownership from `app` to `app_owner` object
    by object, since `REASSIGN OWNED` can't take objects from a bootstrap superuser. Extensions'
    objects, their own schemas too, stay the superuser's.
  - **Event triggers:** the setup and every load refuse a database that has them, before anything
    changes. Their functions run as whoever changes the database, so the superuser's setup would
    run code the owner may change.
  - **A failure:** it changes nothing.
- **D5. Loads restore the app's objects as `app_owner`, never as the superuser.**
  - **Which loads:** every restore, rollback, drill and move.
  - **Why:** a CHECK, a domain or a trigger can call a function `app_owner` owns while the rows are
    restored, and run as the superuser it could make `app_owner` a superuser (the outside review
    of 2026-11-25 showed it). So `pg_restore` logs in as `app_owner` itself. `--role=app_owner`
    under the superuser's login isn't enough: the function can `RESET ROLE` back to the superuser.
  - **How:**
    - create `app`, the superuser's until its extensions are made;
    - as the superuser, the dump's schemas and extensions (extensions need a superuser), then the
      database and the schemas moved to `app_owner`;
    - as `app_owner`, everything else but what the dump lists as `app_runtime`'s. All of that is
      made by a login the load makes and drops again, `app_runtime_load`, a member of `app_runtime`
      and nothing else, which takes `app_runtime`'s role: PostgreSQL calls a login's functions while
      it restores its rows, checks, references, an aggregate's first value or a partition's bound,
      and they have `app_runtime`'s own rights then too. For that, the superuser lends the two logins
      rights for the load only: `app_runtime` may create in the schemas where it has objects, and
      `app_owner` is a member of it, for what a dump gives no owner (a cast, a large object's bytes).
      Everything else is `app_owner`'s (`--no-owner`), also from a dump made before the switch, and so
      is a table the superuser made by hand (#620);
    - as the superuser, the rows of the extensions' own tables (`pg_extension_config_dump`, such as
      PostGIS's `spatial_ref_sys`), matched whole with their owner so no table of `app_owner`'s
      passes for one, whose constraints are the extension's, and the dump's rights, which run no
      code;
    - then the setup's grants part, and of a dump with objects of `app_runtime`'s, its references
      (one to a table of `app_owner`'s needs the rights `app_owner` gave it) and the materialized
      views' rows;
    - last, what the dump holds of the database itself: its rights, its settings (`ALTER DATABASE
      … SET`, `ALTER ROLE … IN DATABASE … SET`) and its connection limit, but for a limit of 0,
      which would keep the app out.
  - **The settings run as the login that may make them, never as the superuser:** the database's and
    `app_owner`'s own as `app_owner`, `app_runtime`'s as `app_runtime`. PostgreSQL then refuses what
    only a superuser may set, so OpsCrew keeps no list of its own. What it refuses, and what belongs
    to a login the load can't log in as, is left out, and the user is told the setting's name, never
    its value. The load goes on.
  - **The rights of other logins on the database** are given one by one, so a login that isn't there
    costs only its own.
  - **A load that was cut off** (its container stopped, or a step failed) leaves the database with a
    connection limit only a load sets, and perhaps `app_owner` a member of `app_runtime`. The next
    deploy's check doesn't pass then, and its setup says to run the restore again. It puts nothing
    right itself: the data may be half loaded.
  - **What `app_runtime_load` made elsewhere** goes before the login does, in `postgres` and
    `template1`, where every login may connect: a function of `app_runtime`'s that a load runs can make
    a large object there, and PostgreSQL drops no login that owns something. Other databases in the
    same PostgreSQL aren't looked at: one the user made, and the PostGIS image's `template_postgis`. If
    such a function left something there, PostgreSQL's own error ends that load once the rows are in,
    and a later one once the app's database is made anew, until the user runs
    `DROP OWNED BY app_runtime_load` in that database as the superuser and then the restore again.
  - **OpsCrew's sessions as the superuser** start with fixed settings (`POSTGRES_SESSION`): no role,
    and only PostgreSQL's own names, whatever `ALTER DATABASE app SET` gives the database's sessions.
  - **An extension added or updated later** has its script run as the superuser in `public`, which is
    `app_owner`'s then; so does a trusted one that `app_owner` creates itself. The setup, the update
    and the enablement in place refuse while `public` holds a function or an operator, other than the
    superuser's, named like one of PostgreSQL's own, since the script could use it instead. The
    message says to rename it or move it.

    Before that look, the transaction locks `pg_namespace`, `pg_proc` and `pg_operator`, until it
    ends, so nobody starts to make such a name, or gives another schema the name `public`,
    meanwhile. Then it waits up to 30 seconds for every transaction that was open in the database
    and had written something when it took the lock: any login's, `app_runtime`'s included and
    whatever its rights, and each prepared one. If one is still open after that, it refuses and
    names it. Transactions that write later don't count, since they can make no function or operator
    while the lock is held, so an app that keeps writing doesn't prolong the wait. A superuser's
    sessions don't count either. The transaction is `READ COMMITTED` whatever the database's default
    is, so the look sees everything committed before it.

    The lock and the wait come only when an extension is installed, updated or enabled: a deploy skips
    the script when its check finds every extension there and up to date. Then a write the app keeps open
    for longer than 30 seconds stops the deploy, which OpsCrew accepts.
  - **What still runs with `app_owner`'s rights in a load:** objects of its own that depend on
    `app_runtime`'s, which only `app_owner`'s own code can have made:
    - a table or a constraint of its own that uses a domain or a function of `app_runtime`'s;
    - a reference of its own to a table of `app_runtime`'s, or a materialized view of its own over
      one. PostgreSQL plans a query on that table as `app_owner`, and works out a constant call in
      the condition of a partial index on it (`CREATE INDEX … WHERE f()`) while it does.
      `app_runtime` chooses that index and that function.

    OpsCrew accepts this and doesn't look for such objects: `app_runtime` would have to refer to the
    owner's table instead, and only the app's migrations can turn that round. A migration shouldn't
    let an object of `app_owner`'s depend on what the app makes while it runs.
  - **The drill** uses placeholder passwords.
  - **Moves** work with both logins.
  - **What can't load:** a dump with objects only a superuser may create (operator classes and
    families) fails with PostgreSQL's own error. The switch still moves such objects to
    `app_owner`. So does a dump in which `app_runtime` no longer has the rights that something of its
    own needs while it is restored: a check or a domain of its own that reads a table of
    `app_owner`'s (its rights there come back after the rows), a reference to a table it may no longer
    refer to, or a partition of a table that isn't its own.
  - **AWS's data jobs** (`ec2-ebs-postgres` and Aurora, a copy or a load) do the same into the new
    database they fill:
    - the administrator loads the schemas, the extensions, the rows of the extensions' own tables
      and the rights; `app_owner`, signed in as itself, everything else; what is `app_runtime`'s,
      the same short-lived member of it;
    - on a server of OpsCrew's, `app_owner` comes in over the container's socket, which the image
      trusts. Aurora's task gets its password as the second line of the secret it already has,
      after the administrator's;
    - Aurora's administrator is no superuser, so the load's short-lived login gets its password
      through psql's `\password`, which sends only the verifier;
    - the administrator counts the rows of a table whose indexes or statistics call the app's
      functions by copying them out: planning a query would run those functions.
  - **A database with one login** (the other clouds' and every MySQL) has no administrator apart
    from the app's login, so its data jobs load as that login, as before.
- **D6. Rotation restarts nothing.**
  - **Each password** rotates as a `swap` over the container's socket (`ALTER ROLE … PASSWORD`
    bound with `\getenv`, with statement logging off). `app`'s own is written into the statement on
    psql's standard input instead, since PostgreSQL 14's psql has no `\getenv`.
  - **Why no restart:** the health check stays `pg_isready`, so no script in the container reads
    a password, and the container is never recreated for a rotation.
  - **Arguments:** no command puts a password in an argument.

## Alternatives

- **A plan setting for names, a third login or a switch-off:** rejected. Fixed names are enough,
  default privileges remove the need for a grants file, and a switch-off would only hand the
  superuser back to the app.
- **The contribution's `access` object** (names, `operator`, `connection: split | url`, a grants
  file pinned by hash, a marker in `PGDATA`, a staged restore with a rename swap): rejected for
  the same reasons. Its staged restore needed PostgreSQL 17, and its health check logged in with
  each role's password from the env, so every rotation restarted the database.
- **A password file the rotation rewrites**, which the lead first asked for: unneeded, since
  nothing in the container reads a password after D6.
- **Calling the superuser `postgres` on new databases:** rejected. Two names would need the plan to
  record which one a database has, and an existing database can't rename its bootstrap superuser
  from its own session.
- **MySQL and Redis in the same change:** left out. No app that needs 047 uses them. They are
  their own features if users ask, with their own ADR.

## Consequences

- A compromised app can read and write the app's data, but can't change the schema, create roles,
  bypass row-level security, or reach the server through the database.
- **Runtime DDL now fails:** a library that changes the schema at runtime (pg-boss) needs its
  schema created by a migration and `CREATE` on it granted to `app_runtime`, which the guide
  shows. Anything beyond data rights is granted by the app's own migrations, which run as the
  owner.
- An existing database pays one restart of a few seconds when it switches, and keeps working
  unchanged until then.
- Every load of a dump depends on the roles existing, and on `app_owner`'s password in the
  container's env. The setup step makes the roles wherever the database's container runs. A move's
  one-off containers refuse with a plain message without them.
- The superuser never runs the app's code: the setup only reads the catalogs and changes owners
  and rights, and loads restore the app's objects and rows as `app_owner`.
